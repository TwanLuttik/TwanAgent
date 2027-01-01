//! Events from before recording began, read back from a captain's channel.
//!
//! The channel holds each request, the calls that gave members work, and a
//! stamped post when each pass began and ended. Member transcripts are not read.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::captain;
use crate::captain_context as channel;
use crate::captain_db as db;
use crate::captain_events::{self as ev, Event};
use crate::captain_plan as plan;
use crate::error::Result;

/// Bump when `derive` reads channels differently.
const VERSION: u32 = 2;

/// What is stored about a member.
#[derive(Debug, Clone, Default)]
pub(crate) struct Stored {
    pub role: String,
    pub verify: String,
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn calls(row: &Value) -> &[Value] {
    row.get("tool_calls").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

pub(crate) fn millis(stamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(stamp.trim()).ok().map(|at| at.timestamp_millis())
}

/// Only the parts of a channel `derive` reads.
fn slim(conn: &Connection, id: &str) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT role,
            CASE WHEN role = 'tool' AND (content LIKE '%Member id:%' OR content LIKE 'Plan shown%') OR content LIKE '% started.%' OR content LIKE '% is queued%' THEN substr(content, 1, 1200)
                 WHEN role = 'tool' THEN substr(content, 1, 16)
                 ELSE substr(COALESCE(content, ''), 1, 600) END,
            tool_calls, COALESCE(tool_call_id, ''), COALESCE(finished_at, ''),
            COALESCE(author_kind, ''), COALESCE(author_name, ''), COALESCE(author_id, ''), COALESCE(error, 0)
         FROM messages WHERE conversation_id = ?1 AND role IN ('user', 'assistant', 'tool')
         ORDER BY sort_order, id",
    )?;
    let rows = stmt.query_map([id], |row| {
        let mut out = json!({
            "role": row.get::<_, String>(0)?,
            "content": row.get::<_, String>(1)?,
            "tool_call_id": row.get::<_, String>(3)?,
            "finishedAt": row.get::<_, String>(4)?,
            "author_kind": row.get::<_, String>(5)?,
            "author_name": row.get::<_, String>(6)?,
            "author_id": row.get::<_, String>(7)?,
            "error": row.get::<_, i64>(8)? != 0,
        });
        if let Some(raw) = row.get::<_, Option<String>>(2)? {
            if let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&raw) {
                if !list.is_empty() {
                    // Other calls only mark the row as unfinished.
                    let kept: Vec<Value> = list
                        .into_iter()
                        .map(|call| match text(&call, "name") {
                            "assign" | "message_member" | "ask_user" | "set_plan" => call,
                            _ => json!({ "id": "", "name": "" }),
                        })
                        .collect();
                    out["tool_calls"] = Value::Array(kept);
                }
            }
        }
        Ok(out)
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// A day after recording began, passes from before it have ended and history is settled.
const SETTLE_MS: i64 = 24 * 60 * 60 * 1000;

fn kept(dir: &std::path::Path, id: &str, stamp: &str) -> Result<Option<Vec<Event>>> {
    let body: Option<String> = db::with(dir, |app| {
        Ok(app
            .query_row("SELECT body FROM captain_history WHERE captain_id = ?1 AND stamp = ?2", params![id, stamp], |row| row.get(0))
            .optional()?)
    })?;
    Ok(body.and_then(|body| serde_json::from_str(&body).ok()))
}

/// Derived events of one captain from before `since`. Once settled the channel is never read again.
pub(crate) fn cached(dir: &std::path::Path, store: &std::path::Path, id: &str, roles: &HashMap<String, Stored>, since: i64) -> Result<Vec<Event>> {
    let settled = format!("{VERSION}:settled:{since}");
    if let Some(events) = kept(dir, id, &settled)? {
        return Ok(events);
    }
    let conn = crate::store::open(store)?;
    let stamp: Option<String> = conn
        .query_row(
            "SELECT updated_at || ':' || COALESCE((SELECT MAX(id) FROM messages WHERE conversation_id = ?1), 0)
             FROM conversations WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(stamp) = stamp else { return Ok(Vec::new()) };
    let stamp = if db::now_ms() - since > SETTLE_MS { settled } else { format!("{VERSION}:{}:{stamp}", roles.len()) };
    if let Some(events) = kept(dir, id, &stamp)? {
        return Ok(events);
    }
    let rows = slim(&conn, id)?;
    drop(conn);
    let mut events = derive(id, &rows, roles);
    events.retain(|e| e.at < since);
    let body = serde_json::to_string(&events)?;
    let _ = db::with(dir, |app| {
        app.execute("INSERT OR REPLACE INTO captain_history (captain_id, stamp, body) VALUES (?1, ?2, ?3)", params![id, stamp, body])?;
        Ok(())
    });
    Ok(events)
}

#[derive(Default)]
struct Hand {
    role: String,
    /// None when the call that assigned this member is missing.
    verify: Option<String>,
    finished: bool,
    open: Option<usize>,
    /// Work handed out that has not started yet: (job, level asked for, whether it continues).
    next: Option<(String, String, bool)>,
}

/// What a routine run came to, judged by the captain's last reply in it.
fn routine_end(reply: Option<&(String, bool)>) -> &'static str {
    match reply {
        None => "unknown",
        Some((said, error)) if *error || said.starts_with(crate::turn::FAILURE_PREFIX) => ev::FAILED,
        Some((said, _)) if crate::captain_runtime::is_quiet(said) => "quiet",
        Some(_) => "reported",
    }
}

/// Older results name the member without its id. The id is the one that member next posted under.
fn named_id<'a>(rows: &'a [Value], at: usize, result: &str) -> &'a str {
    let head = result.lines().next().unwrap_or("");
    let Some((who, _)) = head.split_once(" started.").or_else(|| head.split_once(" is queued")) else { return "" };
    rows[at..]
        .iter()
        .find(|row| channel::is_report(row) && plan::same(channel::author(row), who) && !text(row, "author_id").is_empty())
        .map_or("", |row| text(row, "author_id"))
}

pub(crate) fn derive(captain_id: &str, rows: &[Value], roles: &HashMap<String, Stored>) -> Vec<Event> {
    // Calls are matched ahead, because a member's first post can land before its call's result.
    let mut given: HashMap<usize, Vec<(String, String, Value, bool)>> = HashMap::new();
    let mut titles: HashMap<usize, plan::Plan> = HashMap::new();
    for (at, name, args, result) in plan::answered(rows) {
        match name {
            "assign" | "message_member" => {
                let mut id = plan::started_id(result);
                if id.is_empty() {
                    id = named_id(rows, at, result);
                }
                if id.is_empty() {
                    continue;
                }
                let args: Value = serde_json::from_str(args).unwrap_or_default();
                let steer = result.contains(" will read this before their next step.");
                given.entry(at).or_default().push((id.into(), name.into(), args, steer));
            }
            "set_plan" if result.starts_with("Plan shown") => {
                if let Some(p) = plan::Plan::parse(args) {
                    titles.insert(at, p);
                }
            }
            _ => {}
        }
    }

    let mut out: Vec<Event> = Vec::new();
    let mut hands: HashMap<String, Hand> = HashMap::new();
    let mut job: Option<usize> = None;
    // Runs no call accounts for. Their post can sit ahead of the request behind it.
    let mut loose: Vec<usize> = Vec::new();
    let mut routine: Option<usize> = None;
    let mut reply: Option<(String, bool)> = None;
    let mut asking: Option<String> = None;
    let mut clock = rows.iter().find_map(|row| millis(text(row, "finishedAt"))).unwrap_or(0);
    if clock == 0 {
        return out;
    }

    let settle = |out: &mut Vec<Event>, routine: Option<usize>, reply: &Option<(String, bool)>, waiting: bool| {
        if let Some(i) = routine {
            out[i].outcome = if waiting { "needs_you" } else { routine_end(reply.as_ref()) }.into();
        }
    };

    for (at, row) in rows.iter().enumerate() {
        let stamp = millis(text(row, "finishedAt"));
        if let Some(stamp) = stamp {
            clock = clock.max(stamp);
        }
        let when = stamp.unwrap_or(clock);
        let job_key = job.map(|i| out[i].key.clone()).unwrap_or_default();
        let event = |kind: &str| Event { job: job_key.clone(), ..Event::new(captain_id, kind, when) };
        let said = text(row, "content");
        let author = text(row, "author_kind");

        match text(row, "role") {
            "user" => {
                let auto = crate::captain_runtime::is_auto_author(author);
                let again = auto && said.starts_with(crate::captain_runtime::RETRY_HEAD);
                let answers = !auto && asking.is_some();
                if answers {
                    asking = None;
                }
                if author == "wake" || again || answers {
                    reply = None;
                    continue;
                }
                settle(&mut out, routine.take(), &reply, false);
                reply = None;
                let origin = if auto { author } else { "user" };
                let label = text(row, "author_name");
                let key = format!("h:{captain_id}:{at}");
                let opening = if origin == "routine" && !label.is_empty() { label } else { plan::body(row) };
                job = Some(out.len());
                out.push(Event { key: key.clone(), job: key.clone(), source: origin.into(), label: ev::title(opening), ..Event::new(captain_id, ev::JOB, when) });
                if origin == "routine" {
                    routine = Some(out.len());
                    out.push(Event { job: key, source: text(row, "author_id").into(), label: label.into(), ..Event::new(captain_id, ev::ROUTINE, when) });
                }
            }
            "assistant" if channel::is_report(row) => {
                let id = text(row, "author_id");
                if id.is_empty() || said.is_empty() {
                    continue;
                }
                if said.starts_with(plan::LIMIT_NOTE) {
                    out.push(Event { source: "limit".into(), ..event(ev::NEEDS) });
                    continue;
                }
                let lower = said.to_lowercase();
                let hand = hands.entry(id.into()).or_default();
                if hand.role.is_empty() {
                    hand.role = roles.get(id).map(|s| s.role.clone()).unwrap_or_default();
                }
                if lower == "working." || lower == "working" {
                    if let Some(lost) = hand.open.take() {
                        out[lost].outcome = "interrupted".into();
                        hand.finished = false;
                    }
                    let mut owner = job_key.clone();
                    if let Some((from, asked, continues)) = hand.next.take() {
                        owner = from;
                        if !continues {
                            hand.verify = Some(asked);
                        } else if !asked.is_empty() {
                            hand.verify = Some(asked);
                        } else if hand.role == "tester" && hand.finished {
                            hand.verify = Some("light".into());
                        }
                    } else {
                        loose.push(out.len());
                        if hand.role == "tester" && hand.finished {
                            hand.verify = Some("light".into());
                        }
                    }
                    // A level once set is never cleared, so a member without one never had one.
                    if hand.verify.is_none() && roles.get(id).is_some_and(|s| s.verify.is_empty()) {
                        hand.verify = Some(String::new());
                    }
                    let verify = match &hand.verify {
                        Some(level) => ev::check_level(&hand.role, level),
                        None if captain::runs_shell(&hand.role) => "unknown",
                        None => "",
                    };
                    hand.open = Some(out.len());
                    out.push(Event {
                        job: owner,
                        member_id: id.into(),
                        label: ev::title(channel::author(row)),
                        role: hand.role.clone(),
                        verify: verify.into(),
                        outcome: "interrupted".into(),
                        ..Event::new(captain_id, ev::RUN, when)
                    });
                } else if !plan::lifecycle(said) {
                    let outcome = plan::outcome(said);
                    hand.finished = outcome == plan::Outcome::Done;
                    match hand.open.take() {
                        Some(i) => {
                            out[i].outcome = ev::outcome_name(outcome).into();
                            out[i].ended_at = when;
                        }
                        // Stopped while queued: it never ran.
                        None => hand.next = None,
                    }
                }
            }
            "assistant" => {
                for (id, name, args, steer) in given.remove(&at).unwrap_or_default() {
                    let hand = hands.entry(id).or_default();
                    let asked = captain::parse_verify(&args).unwrap_or_default();
                    if steer {
                        if !asked.is_empty() {
                            hand.verify = Some(asked.clone());
                            if let Some(i) = hand.open {
                                out[i].verify = ev::check_level(&hand.role, &asked).into();
                            } else if let Some(next) = hand.next.as_mut() {
                                next.1 = asked;
                            }
                        }
                        continue;
                    }
                    if name == "assign" {
                        hand.role = text(&args, "role").into();
                    }
                    hand.next = Some((job_key.clone(), asked, name != "assign"));
                }
                if let (Some(i), Some(found)) = (job, titles.get(&at)) {
                    let head = &mut out[i];
                    if head.plan.is_empty() {
                        head.plan = ev::title(&found.title);
                        if head.source != "routine" {
                            head.label = head.plan.clone();
                        }
                    }
                    head.plan_open = found.open();
                }
                let list = calls(row);
                if let Some(call) = list.iter().find(|c| text(c, "name") == "ask_user" && captain::parse_ask_user(text(c, "arguments")).is_ok()) {
                    asking = Some(text(call, "id").into());
                    out.push(Event { source: "question".into(), ..event(ev::NEEDS) });
                } else if list.is_empty() && !said.is_empty() && author.is_empty() {
                    reply = Some((said.into(), row["error"].as_bool() == Some(true)));
                }
            }
            "tool" if asking.as_deref() == Some(text(row, "tool_call_id")) && !asking.as_deref().unwrap_or("").is_empty() => {
                asking = None;
            }
            _ => {}
        }
    }
    settle(&mut out, routine, &reply, asking.is_some());
    for i in loose {
        let at = out[i].at;
        if let Some(key) = out.iter().filter(|e| e.kind == ev::JOB && e.at <= at).max_by_key(|e| e.at).map(|e| e.key.clone()) {
            out[i].job = key;
        }
    }
    out
}
