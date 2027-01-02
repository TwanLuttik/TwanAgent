//! Messages a person sends from a paired phone. They start the same turn a
//! message typed on the desktop does, with the captain's own settings.
//!
//! Accepted messages wait in `captain_wakes` under their own kind, so they
//! survive a restart. Before a batch is written to the conversation its rows
//! get a mark in `source`, and the written row carries that mark as its
//! `author_id`. After a crash the mark shows whether the batch already landed.

use super::*;
use rusqlite::{params, OptionalExtension};

const MAX_QUEUED: usize = 10;
const RECEIPTS: i64 = 1000;
/// Wake kind of a phone message. `deliver_all` leaves these alone.
pub(super) const KIND: &str = "phone";

pub(crate) fn host() -> Option<Arc<dyn Host>> {
    HOST.get().cloned()
}

/// Keeps a direct send and the delivery of queued ones apart.
fn sending() -> MutexGuard<'static, ()> {
    static ONE: Mutex<()> = Mutex::new(());
    lock(&ONE)
}

/// Batches started by this process whose rows could not be removed yet.
fn started() -> MutexGuard<'static, Vec<String>> {
    static STARTED: Mutex<Vec<String>> = Mutex::new(Vec::new());
    lock(&STARTED)
}

fn waiting(dir: &Path) -> Result<Vec<Wake>> {
    let mut all = db::wakes(dir)?;
    all.retain(|w| w.kind == KIND);
    Ok(all)
}

pub(crate) fn queued(dir: &Path, id: &str) -> usize {
    waiting(dir).map_or(0, |all| all.iter().filter(|w| w.captain_id == id).count())
}

fn receipt(dir: &Path, id: &str, key: &str) -> Result<Option<bool>> {
    if key.is_empty() {
        return Ok(None);
    }
    db::with(dir, |conn| {
        Ok(conn
            .query_row("SELECT queued FROM captain_phone_sent WHERE captain_id = ?1 AND key = ?2", params![id, key], |r| r.get(0))
            .optional()?)
    })
}

fn accept(dir: &Path, id: &str, key: &str, text: &str, queued: bool) -> Result<()> {
    db::with(dir, |conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute("INSERT INTO captain_wakes (captain_id, kind, prompt) VALUES (?1, ?2, ?3)", params![id, KIND, text])?;
        if !key.is_empty() {
            tx.execute("INSERT OR REPLACE INTO captain_phone_sent (captain_id, key, queued) VALUES (?1, ?2, ?3)", params![id, key, queued])?;
            tx.execute("DELETE FROM captain_phone_sent WHERE seq <= (SELECT MAX(seq) FROM captain_phone_sent) - ?1", [RECEIPTS])?;
        }
        tx.commit()?;
        Ok(())
    })
}

fn mark(dir: &Path, batch: &[Wake], mark: &str) -> Result<()> {
    db::with(dir, |conn| {
        let tx = conn.unchecked_transaction()?;
        for w in batch {
            tx.execute("UPDATE captain_wakes SET source = ?2 WHERE id = ?1", params![w.id, mark])?;
        }
        tx.commit()?;
        Ok(())
    })
}

fn forget(dir: &Path, batch: &[Wake]) -> Result<()> {
    db::with(dir, |conn| {
        let tx = conn.unchecked_transaction()?;
        for w in batch {
            tx.execute("DELETE FROM captain_wakes WHERE id = ?1", [w.id])?;
        }
        tx.commit()?;
        Ok(())
    })
}

fn marked(row: &Value, mark: &str) -> bool {
    !mark.is_empty() && field(row, "role") == "user" && field(row, "author_id") == mark
}

fn begin_turn(host: &dyn Host, owner: &Captain, row: &Conversation, text: &str) -> Result<()> {
    let dir = host.data_dir();
    let permission = permission_for(owner, row, "");
    let _ = db::set_busy(&dir, &owner.id, true);
    if let Err(error) = host.start(owner, row, text, &permission) {
        let _ = db::set_busy(&dir, &owner.id, false);
        return Err(error);
    }
    host.changed(&owner.id);
    Ok(())
}

fn conversation(service: &ProjectService, id: &str) -> Result<Conversation> {
    let row = service.get_conversation(id)?;
    if row.kind != "captain" {
        return Err(Error::NotFound("captain not found".into()));
    }
    Ok(row)
}

/// Why a batch did not go out.
enum Failed {
    /// Nothing was decided; try again on a later tick.
    Later(Error),
    /// The turn can't start.
    Refused(Error),
}

impl From<Error> for Failed {
    fn from(error: Error) -> Self {
        match error {
            Error::NotFound(_) => Failed::Refused(error),
            other => Failed::Later(other),
        }
    }
}

fn refused(host: &dyn Host, id: &str, error: Error) -> Failed {
    if host.busy(id) || error.to_string().contains("is busy") {
        Failed::Later(error)
    } else {
        Failed::Refused(error)
    }
}

fn launch(host: &dyn Host, service: &ProjectService, owner: &Captain, mut row: Conversation, text: &str, mark: &str) -> std::result::Result<(), Failed> {
    row.messages.push(json!({ "role": "user", "content": text, "author_kind": "user", "author_name": "", "author_id": mark, "finishedAt": stamp() }));
    let at = row.messages.len() - 1;
    crate::store::with_conn(&service.store_dir, |conn| crate::store::save_conversation(conn, &row))?;
    if let Err(error) = begin_turn(host, owner, &row, text) {
        let _ = crate::store::with_conn(&service.store_dir, |conn| {
            let mut now = crate::store::get_conversation(conn, &owner.id)?;
            if now.messages.get(at).is_some_and(|m| field(m, "content") == text.trim()) {
                now.messages.remove(at);
            }
            crate::store::save_conversation(conn, &now)
        });
        return Err(refused(host, &owner.id, error));
    }
    Ok(())
}

fn joined(batch: &[Wake]) -> String {
    batch.iter().map(|w| w.prompt.as_str()).collect::<Vec<_>>().join("\n\n")
}

/// The rows to deliver next: an interrupted batch alone, or everything waiting.
fn next_batch(mine: Vec<Wake>) -> Vec<Wake> {
    let first = mine.first().map(|w| w.source.clone()).unwrap_or_default();
    mine.into_iter().take_while(|w| w.source == first).collect()
}

fn run(host: &dyn Host, dir: &Path, service: &ProjectService, owner: &Captain, batch: &[Wake]) -> std::result::Result<(), Failed> {
    let text = joined(batch);
    let mut tag = batch[0].source.clone();
    if !started().contains(&tag) {
        let row = conversation(service, &owner.id)?;
        if let Some(at) = row.messages.iter().rposition(|m| marked(m, &tag)) {
            // The process died between writing the row and forgetting the batch.
            let moved_on = row.messages[at + 1..].iter().any(|m| field(m, "author_kind") != "teammate");
            if !moved_on {
                begin_turn(host, owner, &row, &text).map_err(|e| refused(host, &owner.id, e))?;
            }
        } else {
            if tag.is_empty() {
                tag = format!("phone-{}", uuid::Uuid::new_v4().simple());
                mark(dir, batch, &tag)?;
            }
            launch(host, service, owner, row, &text, &tag)?;
        }
    }
    let mut kept = started();
    kept.retain(|t| *t != tag);
    if forget(dir, batch).is_err() {
        kept.push(tag);
    }
    Ok(())
}

/// True when the message waits for the running turn. A `key` seen before
/// returns the first answer and sends nothing.
pub(crate) fn send(host: &dyn Host, service: &ProjectService, owner: &Captain, text: &str, key: &str) -> Result<bool> {
    let _one = sending();
    let dir = host.data_dir();
    if let Some(queued) = receipt(&dir, &owner.id, key)? {
        return Ok(queued);
    }
    let count = queued(&dir, &owner.id);
    if host.busy(&owner.id) || count > 0 {
        if count >= MAX_QUEUED {
            return Err(err("too many messages are waiting"));
        }
        accept(&dir, &owner.id, key, text, true)?;
        nudge();
        return Ok(true);
    }
    accept(&dir, &owner.id, key, text, false)?;
    let batch: Vec<Wake> = waiting(&dir)?.into_iter().filter(|w| w.captain_id == owner.id).collect();
    if batch.is_empty() {
        return Ok(false);
    }
    match run(host, &dir, service, owner, &batch) {
        Ok(()) => Ok(false),
        Err(Failed::Later(error) | Failed::Refused(error)) => {
            // The caller hears that it failed, so it must not go out later.
            db::with(&dir, |conn| {
                let tx = conn.unchecked_transaction()?;
                tx.execute("DELETE FROM captain_wakes WHERE id = ?1", [batch[0].id])?;
                tx.execute("DELETE FROM captain_phone_sent WHERE captain_id = ?1 AND key = ?2", params![owner.id, key])?;
                tx.commit()?;
                Ok(())
            })?;
            Err(error)
        }
    }
}

/// Answer the open question `choice`. False when it is no longer open.
pub(crate) fn answer(host: &dyn Host, service: &ProjectService, owner: &Captain, choice: &str, text: &str) -> Result<bool> {
    let _one = sending();
    if host.busy(&owner.id) || queued(&host.data_dir(), &owner.id) > 0 {
        return Ok(false);
    }
    let row = conversation(service, &owner.id)?;
    if captain::pending_ask_id(&row.messages).as_deref() != Some(choice) {
        return Ok(false);
    }
    launch(host, service, owner, row, text, "").map(|_| true).map_err(|(Failed::Later(e) | Failed::Refused(e))| e)
}

pub(crate) fn deliver(host: &dyn Host, dir: &Path) {
    if waiting(dir).map_or(true, |all| all.is_empty()) {
        return;
    }
    let _one = sending();
    let Ok(all) = waiting(dir) else { return };
    let mut ids: Vec<&str> = Vec::new();
    for w in &all {
        if !ids.contains(&w.captain_id.as_str()) {
            ids.push(&w.captain_id);
        }
    }
    for id in ids {
        if host.busy(id) {
            continue;
        }
        let batch = next_batch(all.iter().filter(|w| w.captain_id == id).cloned().collect());
        let owner = match db::get(dir, id) {
            Ok(Some(owner)) if !owner.remote => owner,
            Ok(_) => {
                let _ = forget(dir, &batch);
                continue;
            }
            Err(_) => continue,
        };
        // The folder may be on a drive that isn't mounted yet.
        let Some(service) = host.open(&owner) else { continue };
        match run(host, dir, &service, &owner, &batch) {
            Ok(()) => {}
            Err(Failed::Later(error)) => eprintln!("captain {id}: phone message waits: {error}"),
            Err(Failed::Refused(error)) => {
                let text = clip(&joined(&batch), 300);
                let _ = db::log(dir, id, "error", &format!("A message from your phone could not be sent ({error}): {text}"), true);
                let _ = forget(dir, &batch);
                host.changed(id);
            }
        }
    }
}

pub(crate) fn stop(host: &dyn Host, id: &str, member: Option<&str>) {
    match member {
        Some(m) if !m.is_empty() => stop_one(id, m),
        Some(_) => {}
        None => {
            let dir = host.data_dir();
            {
                let _one = sending();
                let _ = db::with(&dir, |conn| Ok(conn.execute("DELETE FROM captain_wakes WHERE captain_id = ?1 AND kind = ?2", params![id, KIND])?));
            }
            halt(host, &dir, id);
        }
    }
}

/// Findings that wait for the user to pick from.
pub(crate) fn findings(service: &ProjectService, rows: &[Value]) -> Vec<String> {
    review::open_titles(service, rows)
}

/// Whether queued work will carry this captain on by itself.
pub(crate) fn carries_on(wake: &Wake) -> bool {
    matches!(wake.kind.as_str(), "wake" | KIND | children::START) || wake.kind == retry::RETRY || wake.kind == team::RESUME
}

/// The latest thing the desktop would announce for each captain: (seq, kind, text, at).
/// Questions and approvals are left out; the list shows those as status.
pub(crate) fn announced(dir: &Path) -> std::collections::HashMap<String, (i64, String, String, i64)> {
    db::with(dir, |conn| {
        let mut stmt = conn.prepare(
            "SELECT captain_id, MAX(id), kind, text, at FROM captain_activity
             WHERE notify != 0 AND kind != 'needs_you' GROUP BY captain_id",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
    .unwrap_or_default()
}

pub(crate) fn notify(id: &str) {
    changed(id);
}

/// The captain an earlier request with `key` made, and its warning.
pub(crate) fn made(dir: &Path, key: &str) -> Result<Option<(String, String)>> {
    if key.is_empty() {
        return Ok(None);
    }
    db::with(dir, |conn| {
        Ok(conn.query_row("SELECT captain_id, warning FROM captain_phone_made WHERE key = ?1", [key], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
    })
}

pub(crate) fn note_made(dir: &Path, key: &str, id: &str, warning: &str) -> Result<()> {
    if key.is_empty() {
        return Ok(());
    }
    db::with(dir, |conn| {
        conn.execute(
            "INSERT INTO captain_phone_made (key, captain_id, warning) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET captain_id = ?2, warning = ?3",
            params![key, id, warning],
        )?;
        conn.execute("DELETE FROM captain_phone_made WHERE seq <= (SELECT MAX(seq) FROM captain_phone_made) - ?1", [RECEIPTS])?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Bench {
        service: ProjectService,
        owner: Captain,
        busy: AtomicBool,
        fail: Mutex<Option<String>>,
        gone: AtomicBool,
        turns: Mutex<Vec<String>>,
    }

    impl Host for Bench {
        fn data_dir(&self) -> PathBuf { self.service.data_dir.clone() }
        fn open(&self, _: &Captain) -> Option<ProjectService> { (!self.gone.load(Ordering::SeqCst)).then(|| self.service.clone()) }
        fn busy(&self, _: &str) -> bool { self.busy.load(Ordering::SeqCst) }
        fn cancel(&self, _: &str) {}
        fn start(&self, _: &Captain, c: &Conversation, prompt: &str, _: &str) -> Result<()> {
            if let Some(why) = lock(&self.fail).clone() {
                return Err(err(why));
            }
            assert_eq!(last_prompt(&c.messages)["author_kind"], "user");
            lock(&self.turns).push(prompt.into());
            Ok(())
        }
    }

    fn bench(root: &Path, id: &str) -> Bench {
        let service = crate::open_server(&root.join("proj"), &root.join("data")).unwrap();
        let c: Conversation = serde_json::from_value(json!({"id":id,"title":"T","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z","kind":"captain","messages":[]})).unwrap();
        service.save_conversation(&c).unwrap();
        let owner = db::ensure(&service.data_dir, id, id, &service.project.to_string_lossy()).unwrap();
        Bench { service, owner, busy: AtomicBool::new(true), fail: Mutex::default(), gone: AtomicBool::new(false), turns: Mutex::default() }
    }

    impl Bench {
        fn send(&self, text: &str, key: &str) -> Result<bool> { send(self, &self.service, &self.owner, text, key) }
        fn tick(&self) { tick(self, &self.service.data_dir) }
        fn idle(&self) { self.busy.store(false, Ordering::SeqCst) }
        fn said(&self) -> Vec<String> {
            self.service.get_conversation(&self.owner.id).unwrap().messages.iter().filter(|m| field(m, "role") == "user").map(|m| field(m, "content").to_string()).collect()
        }
        fn left(&self) -> usize { queued(&self.service.data_dir, &self.owner.id) }
        /// The state a crash leaves after the row was written.
        fn crash_after_write(&self, then: Option<Value>) {
            let dir = &self.service.data_dir;
            mark(dir, &waiting(dir).unwrap(), "phone-x").unwrap();
            let mut c = self.service.get_conversation(&self.owner.id).unwrap();
            c.messages.push(json!({"role":"user","content":"one","author_kind":"user","author_name":"","author_id":"phone-x"}));
            c.messages.extend(then);
            self.service.save_conversation(&c).unwrap();
        }
    }

    #[test]
    fn queued_messages_survive_a_restart_and_go_once() {
        let root = tempfile::tempdir().unwrap();
        let b = bench(root.path(), "ph-a");
        assert!(b.send("one", "k1").unwrap());
        assert!(b.send("two", "k2").unwrap());
        assert!(b.send("one", "k1").unwrap());
        assert_eq!(b.left(), 2);
        db::reset_live(&b.service.data_dir).unwrap();
        b.tick();
        assert_eq!(b.left(), 2);
        b.idle();
        b.gone.store(true, Ordering::SeqCst);
        b.tick();
        assert_eq!(b.left(), 2);
        b.gone.store(false, Ordering::SeqCst);
        b.tick();
        b.tick();
        assert_eq!(*lock(&b.turns), ["one\n\ntwo"]);
        assert_eq!(b.said(), ["one\n\ntwo"]);
        assert_eq!(b.left(), 0);
        assert!(b.send("one", "k1").unwrap());
        assert!(!b.send("three", "k3").unwrap());
        assert!(!b.send("three", "k3").unwrap());
        assert_eq!(lock(&b.turns).len(), 2);
    }

    #[test]
    fn a_crash_mid_delivery_never_writes_twice() {
        let root = tempfile::tempdir().unwrap();
        let b = bench(root.path(), "ph-b");
        b.send("one", "").unwrap();
        b.crash_after_write(None);
        b.send("two", "").unwrap();
        b.idle();
        b.tick();
        assert_eq!(b.said(), ["one"]);
        b.tick();
        assert_eq!(b.said(), ["one", "two"]);
        assert_eq!(*lock(&b.turns), ["one", "two"]);

        let root = tempfile::tempdir().unwrap();
        let b = bench(root.path(), "ph-c");
        b.send("one", "").unwrap();
        b.crash_after_write(Some(json!({"role":"assistant","content":"ok"})));
        b.idle();
        b.tick();
        assert_eq!(b.said(), ["one"]);
        assert!(lock(&b.turns).is_empty());
        assert_eq!(b.left(), 0);
    }

    #[test]
    fn failed_starts_and_stops_leave_nothing_behind() {
        let root = tempfile::tempdir().unwrap();
        let b = bench(root.path(), "ph-d");
        b.send("one", "k1").unwrap();
        b.idle();
        *lock(&b.fail) = Some("the captain is busy".into());
        b.tick();
        assert_eq!((b.left(), b.said().len()), (1, 0));
        stop(&b, "ph-d", None);
        assert_eq!(b.left(), 0);
        *lock(&b.fail) = Some("no provider keys".into());
        assert!(b.send("two", "k2").is_err());
        assert_eq!((b.left(), b.said().len()), (0, 0));
        *lock(&b.fail) = None;
        assert!(!b.send("two", "k2").unwrap());
        assert_eq!(b.said(), ["two"]);
    }
}
