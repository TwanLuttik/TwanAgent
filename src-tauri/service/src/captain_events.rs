//! A lasting record of what captains and their members did, for analytics.
//!
//! The live tables forget a run once it ends. These rows stay until their captain
//! is deleted. Writes go through one background thread, in order, and a failed
//! write is dropped: recording never fails or holds up a turn.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::OnceLock;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::captain_db as db;
use crate::captain_plan::{self as plan, Outcome};
use crate::error::Result;

pub(crate) const JOB: &str = "job";
pub(crate) const TURN: &str = "turn";
pub(crate) const RUN: &str = "run";
pub(crate) const ROUTINE: &str = "routine";
pub(crate) const MACRO: &str = "macro";
pub(crate) const APPROVAL: &str = "approval";
pub(crate) const NEEDS: &str = "needs_you";
pub(crate) const FINAL: &str = "final";

pub(crate) const RUNNING: &str = "running";
pub(crate) const DONE: &str = "done";
pub(crate) const FAILED: &str = "failed";
pub(crate) const STOPPED: &str = "stopped";

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS captain_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL DEFAULT '',
    captain_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL DEFAULT 0,
    job TEXT NOT NULL DEFAULT '',
    member_id TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '',
    verify TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT '',
    plan TEXT NOT NULL DEFAULT '',
    plan_open INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS captain_events_at ON captain_events(at);
CREATE INDEX IF NOT EXISTS captain_events_owner ON captain_events(captain_id, kind, id);
CREATE INDEX IF NOT EXISTS captain_events_key ON captain_events(key);
CREATE TABLE IF NOT EXISTS captain_events_since (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    at INTEGER NOT NULL
);
INSERT OR IGNORE INTO captain_events_since (id, at) VALUES (1, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
CREATE TABLE IF NOT EXISTS captain_history (
    captain_id TEXT PRIMARY KEY,
    stamp TEXT NOT NULL,
    body TEXT NOT NULL
);
";

/// One thing that happened.
///
/// - `job`: a request that began work. `source` is who asked, `label` its opening.
/// - `turn`: one captain turn. `source` is the author kind of its prompt.
/// - `run`: one member pass, with the role and check level it ran at.
/// - `routine`: one routine run. `source` is the routine id, `label` its title.
/// - `macro`: one macro run. `source` is the macro id, `member_id` the run id, `label` its name.
/// - `approval`: a request for permission.
/// - `needs_you`: `source` says why the captain needed the user.
/// - `final`: work marked final that ended. `member_id` names the work. `done` when
///   it settled without the captain, `failed` when it needed the captain after all.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Event {
    pub key: String,
    pub captain_id: String,
    pub kind: String,
    pub at: i64,
    pub ended_at: i64,
    pub job: String,
    pub member_id: String,
    pub source: String,
    pub label: String,
    pub role: String,
    pub verify: String,
    pub outcome: String,
    /// On a job: the plan it worked on, and whether that plan was left open.
    pub plan: String,
    pub plan_open: bool,
}

impl Event {
    pub(crate) fn new(captain: &str, kind: &str, at: i64) -> Event {
        Event { captain_id: captain.into(), kind: kind.into(), at, ..Event::default() }
    }

    pub(crate) fn duration(&self) -> Option<i64> {
        (self.ended_at > self.at && self.at > 0).then(|| self.ended_at - self.at)
    }
}

pub(crate) fn outcome_name(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::Done => DONE,
        Outcome::Failed => FAILED,
        Outcome::Stopped => STOPPED,
    }
}

/// The check level a pass ran at. Empty for roles that run no checks.
pub(crate) fn check_level(role: &str, verify: &str) -> &'static str {
    if !crate::captain::runs_shell(role) {
        return "";
    }
    match verify {
        "none" => "none",
        "light" => "light",
        "full" => "full",
        _ if role == "tester" => "full",
        _ => "unset",
    }
}

/// The stored outcome of a routine status line. None for lines that say nothing about a run.
pub(crate) fn routine_outcome(status: &str) -> Option<&'static str> {
    Some(match status {
        "Running" => RUNNING,
        "Reported" => "reported",
        "Nothing to report" => "quiet",
        "Failed" => FAILED,
        "Stopped" | "Closed" => STOPPED,
        "Paused" => "paused",
        "Needs you" => "needs_you",
        "Taken over by you" => "taken_over",
        _ if status.starts_with("Could not start") => FAILED,
        _ => return None,
    })
}

pub(crate) fn title(text: &str) -> String {
    plan::lead(text, 100)
}

fn new_key() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

type Write = Box<dyn FnOnce(&Connection) -> Result<()> + Send>;

fn writer() -> Option<&'static SyncSender<(PathBuf, Write)>> {
    static WRITER: OnceLock<Option<SyncSender<(PathBuf, Write)>>> = OnceLock::new();
    WRITER
        .get_or_init(|| {
            let (tx, rx) = sync_channel::<(PathBuf, Write)>(4096);
            std::thread::Builder::new()
                .name("twanagent-captain-events".into())
                .spawn(move || {
                    for (dir, write) in rx {
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| db::with(&dir, write)));
                    }
                })
                .ok()
                .map(|_| tx)
        })
        .as_ref()
}

fn later(dir: &Path, write: impl FnOnce(&Connection) -> Result<()> + Send + 'static) {
    if cfg!(test) {
        let _ = db::with(dir, write);
    } else if let Some(tx) = writer() {
        // A full queue means the disk is stuck. Losing a row beats waiting.
        let _ = tx.try_send((dir.to_path_buf(), Box::new(write)));
    }
}

/// Wait until earlier writes are stored, so a report includes them.
pub(crate) fn flush(dir: &Path) {
    if cfg!(test) {
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    later(dir, move |_| {
        let _ = tx.send(());
        Ok(())
    });
    let _ = rx.recv_timeout(std::time::Duration::from_secs(2));
}

fn latest_job(conn: &Connection, captain: &str) -> Result<String> {
    Ok(conn
        .query_row(
            "SELECT job FROM captain_events WHERE captain_id = ?1 AND kind = 'job' ORDER BY id DESC LIMIT 1",
            [captain],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_default())
}

fn insert(conn: &Connection, mut event: Event) -> Result<()> {
    if event.job.is_empty() {
        event.job = latest_job(conn, &event.captain_id)?;
    }
    conn.execute(
        "INSERT INTO captain_events (key, captain_id, kind, at, ended_at, job, member_id, source, label, role, verify, outcome)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            event.key, event.captain_id, event.kind, event.at, event.ended_at, event.job,
            event.member_id, event.source, event.label, event.role, event.verify, event.outcome
        ],
    )?;
    Ok(())
}

fn close(conn: &Connection, key: &str, outcome: &str, at: i64) -> Result<()> {
    conn.execute(
        "UPDATE captain_events SET outcome = ?2, ended_at = ?3 WHERE key = ?1 AND key != ''",
        params![key, outcome, at],
    )?;
    Ok(())
}

fn open(dir: &Path, mut event: Event) -> String {
    event.key = new_key();
    event.outcome = RUNNING.into();
    let key = event.key.clone();
    later(dir, move |conn| insert(conn, event));
    key
}

pub(crate) fn end(dir: &Path, key: &str, outcome: &'static str) {
    let (key, at) = (key.to_string(), db::now_ms());
    later(dir, move |conn| close(conn, &key, outcome, at));
}

/// A captain turn begins. `fresh` is the origin and text of a request that starts a new job.
pub(crate) fn begin_turn(dir: &Path, captain: &str, author: &str, fresh: Option<(&str, &str)>) -> String {
    let now = db::now_ms();
    if let Some((origin, text)) = fresh {
        let key = new_key();
        let job = Event { key: key.clone(), job: key, source: origin.into(), label: title(text), ..Event::new(captain, JOB, now) };
        later(dir, move |conn| insert(conn, job));
    }
    open(dir, Event { source: author.into(), ..Event::new(captain, TURN, now) })
}

pub(crate) fn begin_run(dir: &Path, captain: &str, member: &str, name: &str, role: &str, verify: &str) -> String {
    open(
        dir,
        Event {
            member_id: member.into(),
            label: title(name),
            role: role.into(),
            verify: check_level(role, verify).into(),
            ..Event::new(captain, RUN, db::now_ms())
        },
    )
}

pub(crate) fn begin_macro(dir: &Path, captain: &str, id: &str, run: &str, name: &str) -> String {
    open(dir, Event { source: id.into(), member_id: run.into(), label: title(name), ..Event::new(captain, MACRO, db::now_ms()) })
}

/// The captain changed the check level of a pass under way.
pub(crate) fn relevel(dir: &Path, member: &str, role: &str, verify: &str) {
    let (member, level) = (member.to_string(), check_level(role, verify));
    later(dir, move |conn| {
        conn.execute(
            "UPDATE captain_events SET verify = ?2 WHERE id =
             (SELECT id FROM captain_events WHERE kind = 'run' AND member_id = ?1 AND outcome = 'running' ORDER BY id DESC LIMIT 1)",
            params![member, level],
        )?;
        Ok(())
    })
}

fn routine_row(conn: &Connection, routine: &str, outcome: &str, at: i64) -> Result<()> {
    let found: Option<(String, String)> = conn
        .query_row("SELECT captain_id, title FROM captain_routines WHERE id = ?1", [routine], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    let Some((captain, name)) = found else { return Ok(()) };
    let ended_at = if outcome == RUNNING { 0 } else { at };
    insert(conn, Event { source: routine.into(), label: name, outcome: outcome.into(), ended_at, ..Event::new(&captain, ROUTINE, at) })
}

/// A routine run starts, or could not start.
pub(crate) fn routine_started(dir: &Path, routine: &str, outcome: &'static str) {
    let (routine, at) = (routine.to_string(), db::now_ms());
    later(dir, move |conn| routine_row(conn, &routine, outcome, at));
}

/// Where the latest run of a routine stands.
pub(crate) fn routine_moved(dir: &Path, routine: &str, status: &str) {
    let Some(outcome) = routine_outcome(status) else { return };
    let only_open = status == "Closed";
    let (routine, at) = (routine.to_string(), db::now_ms());
    later(dir, move |conn| {
        let ended = if matches!(outcome, RUNNING | "needs_you") { 0 } else { at };
        conn.execute(
            "UPDATE captain_events SET outcome = ?2, ended_at = ?3
             WHERE id = (SELECT id FROM captain_events WHERE kind = 'routine' AND source = ?1 ORDER BY id DESC LIMIT 1)
             AND (?4 = 0 OR outcome IN ('running', 'needs_you'))",
            params![routine, outcome, ended, only_open],
        )?;
        Ok(())
    })
}

pub(crate) fn approval_asked(dir: &Path, row: &db::Approval) {
    let event = Event {
        key: row.id.clone(),
        member_id: row.member_id.clone(),
        label: title(&row.who),
        outcome: RUNNING.into(),
        ..Event::new(&row.captain_id, APPROVAL, row.created_at)
    };
    later(dir, move |conn| insert(conn, event));
}

/// Note the plan the current job worked on. The first plan names the job.
pub(crate) fn planned(dir: &Path, captain: &str, messages: &[serde_json::Value]) {
    let from = plan::origin(messages).unwrap_or(0);
    let Some(found) = plan::plans(&messages[from..]).pop() else { return };
    let (captain, name, open) = (captain.to_string(), title(&found.title), found.open());
    later(dir, move |conn| {
        conn.execute(
            "UPDATE captain_events SET
               label = CASE WHEN plan = '' AND source != 'routine' THEN ?2 ELSE label END,
               plan = CASE WHEN plan = '' THEN ?2 ELSE plan END,
               plan_open = ?3
             WHERE id = (SELECT id FROM captain_events WHERE captain_id = ?1 AND kind = 'job' ORDER BY id DESC LIMIT 1)",
            params![captain, name, open],
        )?;
        Ok(())
    });
}

/// `question`, `limit`, `stalled`, or `input`.
pub(crate) fn needed(dir: &Path, captain: &str, why: &'static str) {
    let event = Event { source: why.into(), ..Event::new(captain, NEEDS, db::now_ms()) };
    later(dir, move |conn| insert(conn, event));
}

/// Work marked final ended. `waiting` leaves the outcome to `final_settled`.
pub(crate) fn final_ended(dir: &Path, captain: &str, work: &str, waiting: bool) {
    let now = db::now_ms();
    let (outcome, ended_at) = if waiting { (RUNNING, 0) } else { (FAILED, now) };
    let event = Event { member_id: work.into(), outcome: outcome.into(), ended_at, ..Event::new(captain, FINAL, now) };
    later(dir, move |conn| {
        // An earlier one the user overtook.
        conn.execute(
            "UPDATE captain_events SET outcome = 'dropped' WHERE captain_id = ?1 AND kind = 'final' AND member_id = ?2 AND outcome = 'running'",
            params![event.captain_id, event.member_id],
        )?;
        insert(conn, event)
    });
}

pub(crate) fn final_settled(dir: &Path, captain: &str, work: &str, hit: bool) {
    let (captain, work, now) = (captain.to_string(), work.to_string(), db::now_ms());
    later(dir, move |conn| {
        conn.execute(
            "UPDATE captain_events SET outcome = ?3, ended_at = ?4 WHERE captain_id = ?1 AND kind = 'final' AND member_id = ?2 AND outcome = 'running'",
            params![captain, work, if hit { DONE } else { FAILED }, now],
        )?;
        Ok(())
    });
}

/// The process restarted, so nothing recorded as running still is.
pub(crate) fn interrupted(dir: &Path) {
    later(dir, |conn| {
        conn.execute("UPDATE captain_events SET outcome = 'interrupted' WHERE outcome = 'running'", [])?;
        Ok(())
    });
}

/// When recording began on this machine.
pub(crate) fn since(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT at FROM captain_events_since WHERE id = 1", [], |row| row.get(0))?)
}

/// Every event from `from` on, oldest first, with the jobs they belong to.
pub(crate) fn load(conn: &Connection, from: i64) -> Result<Vec<Event>> {
    let mut stmt = conn.prepare(
        "SELECT key, captain_id, kind, at, ended_at, job, member_id, source, label, role, verify, outcome, plan, plan_open
         FROM captain_events
         WHERE at >= ?1 OR (kind = 'job' AND key IN (SELECT job FROM captain_events WHERE at >= ?1 AND job != ''))
         ORDER BY at, id",
    )?;
    let rows = stmt.query_map([from], |row| {
        Ok(Event {
            key: row.get(0)?,
            captain_id: row.get(1)?,
            kind: row.get(2)?,
            at: row.get(3)?,
            ended_at: row.get(4)?,
            job: row.get(5)?,
            member_id: row.get(6)?,
            source: row.get(7)?,
            label: row.get(8)?,
            role: row.get(9)?,
            verify: row.get(10)?,
            outcome: row.get(11)?,
            plan: row.get(12)?,
            plan_open: row.get(13)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(dir: &Path) -> Vec<Event> {
        db::with(dir, |conn| load(conn, 0)).unwrap()
    }

    #[test]
    fn runs_keep_their_own_level_and_job() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        db::ensure(dir, "c", "C", "").unwrap();
        let turn = begin_turn(dir, "c", "user", Some(("user", "Build it\n\nDetails")));
        let first = begin_run(dir, "c", "m", "Bo", "tester", "");
        end(dir, &turn, DONE);
        end(dir, &first, DONE);
        begin_turn(dir, "c", "wake", None);
        let second = begin_run(dir, "c", "m", "Bo", "tester", "light");
        relevel(dir, "m", "tester", "none");
        end(dir, &second, FAILED);
        begin_turn(dir, "c", "user", Some(("user", "Next")));
        let rows = all(dir);
        let jobs: Vec<_> = rows.iter().filter(|e| e.kind == JOB).collect();
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].label, "Build it");
        let runs: Vec<_> = rows.iter().filter(|e| e.kind == RUN).map(|e| (e.verify.as_str(), e.outcome.as_str(), e.job.as_str())).collect();
        assert_eq!(runs, [("full", DONE, jobs[0].key.as_str()), ("none", FAILED, jobs[0].key.as_str())]);
        db::remove(dir, "c").unwrap();
        assert!(all(dir).is_empty());
    }

    #[test]
    fn routine_runs_keep_separate_outcomes() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        db::ensure(dir, "c", "C", "").unwrap();
        let mut row = db::Routine { captain_id: "c".into(), title: "CI".into(), ..Default::default() };
        db::put_routine(dir, &mut row).unwrap();
        db::routine_status(dir, &row.id, "Queued", Some(1)).unwrap();
        routine_started(dir, &row.id, RUNNING);
        db::routine_status(dir, &row.id, "Failed", None).unwrap();
        routine_started(dir, &row.id, RUNNING);
        db::routine_status(dir, &row.id, "Reported", None).unwrap();
        db::routine_status(dir, &row.id, "Can't check: offline", None).unwrap();
        db::routine_status(dir, &row.id, "Closed", None).unwrap();
        routine_started(dir, &row.id, FAILED);
        let got: Vec<_> = all(dir).into_iter().map(|e| e.outcome).collect();
        assert_eq!(got, ["failed", "reported", "failed"]);
    }

    #[test]
    fn a_restart_closes_open_rows_and_errors_stay_quiet() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        begin_run(dir, "c", "m", "Bo", "scout", "full");
        interrupted(dir);
        let rows = all(dir);
        assert_eq!((rows[0].outcome.as_str(), rows[0].verify.as_str()), ("interrupted", ""));
        let blocked = dir.join("file");
        std::fs::write(&blocked, "not a folder").unwrap();
        let key = begin_turn(&blocked, "c", "user", Some(("user", "x")));
        end(&blocked, &key, DONE);
        needed(&blocked, "c", "question");
    }
}
