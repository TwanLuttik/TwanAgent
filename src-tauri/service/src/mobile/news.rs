//! The latest thing about a captain worth a notification.
//!
//! Background work is announced through the same log the desktop's notices read.
//! Replies to the user's own messages are never logged there, so those come from
//! the transcript. Nothing the user wrote is ever news.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::Value;

use super::clean::Cleaner;
use super::map::{self, content, field, rows};
use super::proto::News;
use crate::captain_plan as plan;
use crate::captain_runtime::{self as runtime, mobile as bridge};
use crate::turn::FAILURE_PREFIX;

const CHARS: usize = 200;
/// Rows are stamped to the second, and a log entry follows its reply.
const SLACK: i64 = 2000;

pub(crate) type Logged = (i64, String, String, i64);

/// What every captain's news is read against, loaded once per list.
#[derive(Default)]
pub(crate) struct Around {
    pub logged: HashMap<String, Logged>,
    pub queued: HashSet<String>,
}

impl Around {
    pub(crate) fn load(dir: &Path) -> Self {
        let wakes = crate::captain_db::wakes(dir).unwrap_or_default();
        Around { logged: bridge::announced(dir), queued: wakes.into_iter().filter(bridge::carries_on).map(|w| w.captain_id).collect() }
    }
}

fn app_call(r: &Value) -> bool {
    if field(r, "role") == "tool" {
        return field(r, "tool_call_id").starts_with(crate::captain_context::APP_CALL);
    }
    crate::captain_context::by_app(r)
}

fn by_person(r: &Value) -> bool {
    field(r, "role") == "user" && !runtime::is_auto_author(field(r, "author_kind"))
}

/// Whether these rows reach back far enough to tell who started the latest work.
pub(crate) fn enough(tail: &[Value]) -> bool {
    plan::origin(tail).is_some()
}

/// A closing reply to a message the user wrote.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Reply {
    pub id: String,
    pub text: String,
    pub at: i64,
    pub failed: bool,
}

/// The newest closing reply to the user, unless automatic work came after it.
pub(crate) fn reply(all: &[Value]) -> Option<Reply> {
    let from = all.iter().rposition(|r| field(r, "role") == "user")?;
    let prompt = &all[from];
    if !by_person(prompt) {
        return None;
    }
    let turn = &all[from + 1..];
    let last = turn.iter().rposition(|r| matches!(field(r, "role"), "assistant" | "tool") && field(r, "author_kind") != "teammate" && !app_call(r))?;
    let row = &turn[last];
    // A turn that ends on a tool call was stopped or waits for an answer.
    if field(row, "role") != "assistant" || !rows(row, "tool_calls").is_empty() || !matches!(field(row, "author_kind"), "" | "captain") {
        return None;
    }
    let text = content(row);
    if text.is_empty() || runtime::is_quiet(&text) || matches!(text.to_lowercase().as_str(), "stopped" | "stopped.") {
        return None;
    }
    let failed = row["error"] == true || text.starts_with(FAILURE_PREFIX);
    let asked = content(prompt);
    let mark = super::crypto::sha256(&[field(prompt, "finishedAt").as_bytes(), &[0], asked.as_bytes(), &[0], field(row, "finishedAt").as_bytes(), &[0], text.as_bytes()]);
    Some(Reply { id: format!("r{}", super::crypto::hex(&mark[..8])), text, at: map::row_time(row).or_else(|| map::row_time(prompt)).unwrap_or(0), failed })
}

/// When the user last wrote.
pub(crate) fn last_asked(all: &[Value]) -> i64 {
    all.iter().rev().find(|r| by_person(r)).and_then(map::row_time).unwrap_or(0)
}

fn flat(c: &Cleaner, raw: &str) -> String {
    let head: String = raw.chars().take(900).collect();
    c.line(&head.replace(['*', '`', '#'], ""), CHARS)
}

fn unfailed(text: &str) -> &str {
    text.strip_prefix(FAILURE_PREFIX).unwrap_or(text).trim()
}

/// `Name: Couldn't continue: …`, a member's failure passed on as an update.
fn member_failed(text: &str) -> Option<String> {
    let (who, rest) = text.split_once(": ")?;
    let rest = rest.strip_prefix(FAILURE_PREFIX)?;
    (!who.is_empty() && who.chars().count() <= 60 && !who.contains('\n')).then(|| format!("{who}: {rest}"))
}

/// Picks the newer of the logged news and the direct reply. `findings` is asked
/// only when the winner is good news about the work still standing.
pub(crate) fn pick(c: &Cleaner, all: &[Value], logged: Option<&Logged>, seen: i64, findings: impl FnOnce() -> Vec<String>) -> News {
    let direct = reply(all);
    let asked = last_asked(all);
    let mut out = match (direct, logged) {
        (Some(r), l) if l.is_none_or(|l| r.at == 0 || r.at + SLACK > l.3) => News {
            id: r.id,
            kind: if r.failed { "error" } else { "reply" }.into(),
            text: flat(c, unfailed(&r.text)),
            at: r.at,
            ..Default::default()
        },
        (_, Some((seq, kind, text, at))) => {
            let member = if kind == "error" { None } else { member_failed(text) };
            let failed = kind == "error" || member.is_some();
            News {
                id: format!("a{seq}"),
                kind: if failed { "error" } else { "finished" }.into(),
                text: flat(c, member.as_deref().unwrap_or(unfailed(text))),
                at: *at,
                // Writing back means it was read.
                seen: *seq <= seen || asked > *at,
                ..Default::default()
            }
        }
        _ => return News::default(),
    };
    let overtaken = out.id.starts_with('a') && asked > out.at;
    if out.kind != "error" && !overtaken {
        let found = findings();
        if let Some(first) = found.first() {
            out.kind = "findings".into();
            if out.text.is_empty() {
                out.text = flat(c, &if found.len() == 1 { first.clone() } else { format!("{first} and {} more", found.len() - 1) });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const T: &str = "2026-01-01T10:00:00Z";
    fn at() -> i64 { map::time(T).unwrap() }
    fn user(t: &str) -> Value { json!({"role":"user","content":t,"author_kind":"user","finishedAt":T}) }
    fn said(t: &str) -> Value { json!({"role":"assistant","content":t,"finishedAt":"2026-01-01T10:00:10Z"}) }
    fn wake() -> Value { json!({"role":"user","content":"[x]\n\nBo finished","author_kind":"wake","finishedAt":"2026-01-01T10:05:00Z"}) }
    fn none() -> Vec<String> { Vec::new() }

    #[test]
    fn only_answers_are_news() {
        let c = Cleaner::new("/p");
        assert_eq!(pick(&c, &[user("hi")], None, 0, none), News::default());
        let n = pick(&c, &[user("hi"), said("**Hello** there")], None, 0, none);
        assert_eq!((n.kind.as_str(), n.text.as_str(), n.seen), ("reply", "Hello there", false));
        // Writing again leaves nothing new behind.
        assert_eq!(pick(&c, &[user("hi"), said("Hello"), user("more")], None, 0, none).id, "");
        let mut stopped = vec![user("hi")];
        stopped.extend(plan::tests::call("1", "run_command", json!({}), "ok"));
        assert_eq!(pick(&c, &stopped, None, 0, none).id, "");
        let n = pick(&c, &[user("hi"), said("Couldn't continue: boom")], None, 0, || vec!["x".into()]);
        assert_eq!((n.kind.as_str(), n.text.as_str()), ("error", "boom"));
        assert_eq!(pick(&c, &[user("hi"), said("Look")], None, 0, || vec!["x".into()]).kind, "findings");
        // Automatic turns speak only through the log.
        assert_eq!(pick(&c, &[user("hi"), said("On it"), wake(), said("Done")], None, 0, none).id, "");
    }

    #[test]
    fn logged_news_wins_when_newer() {
        let c = Cleaner::new("/p");
        let l: Logged = (7, "update".into(), "All shipped".into(), at() + 400_000);
        let n = pick(&c, &[user("hi"), said("On it"), wake(), said("All shipped")], Some(&l), 0, none);
        assert_eq!((n.id.as_str(), n.kind.as_str(), n.seen), ("a7", "finished", false));
        assert!(pick(&c, &[wake()], Some(&l), 7, none).seen);
        let old: Logged = (3, "update".into(), "Earlier".into(), at() - 60_000);
        assert_eq!(pick(&c, &[user("hi"), said("Now")], Some(&old), 0, none).text, "Now");
        let n = pick(&c, &[user("hi")], Some(&old), 0, || vec!["x".into()]);
        assert!(n.seen && n.kind == "finished");
        let bad: Logged = (8, "update".into(), "Bo: Couldn't continue: broke".into(), at());
        let n = pick(&c, &[wake()], Some(&bad), 0, none);
        assert_eq!((n.kind.as_str(), n.text.as_str()), ("error", "Bo: broke"));
    }
}
