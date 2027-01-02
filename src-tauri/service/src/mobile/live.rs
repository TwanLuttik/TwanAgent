//! In-memory progress of running turns, fed by the server and the desktop alike.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

use super::gateway::lock;
use crate::TurnEvent;

const MAX_TEXT: usize = 256 * 1024;

#[derive(Debug, Clone, Default)]
pub struct Progress {
    pub status: String,
    pub text: String,
    /// (call id, name, arguments)
    pub tools: Vec<(String, String, String)>,
}

static REVISION: AtomicU64 = AtomicU64::new(1);

fn turns() -> std::sync::MutexGuard<'static, HashMap<String, Progress>> {
    static TURNS: OnceLock<Mutex<HashMap<String, Progress>>> = OnceLock::new();
    lock(TURNS.get_or_init(Default::default))
}

/// Something stored may have changed.
pub fn touch() {
    REVISION.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn revision() -> u64 {
    REVISION.load(Ordering::Relaxed)
}

pub fn begin(id: &str) {
    turns().insert(id.into(), Progress { status: "Starting".into(), ..Default::default() });
    touch();
}

pub fn end(id: &str) {
    turns().remove(id);
    touch();
}

pub(crate) fn get(id: &str) -> Option<Progress> {
    turns().get(id).cloned()
}

pub fn status(id: &str, text: &str) {
    if let Some(p) = turns().get_mut(id) {
        if text == "Waiting for the model" {
            p.text.clear();
            p.tools.clear();
        }
        p.status = text.into();
    }
}

pub fn delta(id: &str, text: &str) {
    if let Some(p) = turns().get_mut(id) {
        p.text.push_str(text);
        if p.text.len() > MAX_TEXT {
            let mut cut = p.text.len() - MAX_TEXT / 2;
            while !p.text.is_char_boundary(cut) {
                cut += 1;
            }
            p.text.drain(..cut);
        }
    }
}

pub fn tool(id: &str, call: &str, name: &str, arguments: &str) {
    if let Some(p) = turns().get_mut(id) {
        if p.tools.len() < 40 && !p.tools.iter().any(|t| t.0 == call) {
            p.tools.push((call.into(), name.into(), arguments.into()));
        }
    }
}

pub fn saved(id: &str, rows: &[Value]) {
    if let Some(p) = turns().get_mut(id) {
        let f = super::map::field;
        if rows.iter().any(|r| f(r, "role") == "assistant" && f(r, "author_kind") != "teammate") {
            p.text.clear();
        }
        p.tools.retain(|t| !rows.iter().any(|r| f(r, "role") == "tool" && f(r, "tool_call_id") == t.0));
    }
    touch();
}

pub fn record(id: &str, event: &TurnEvent) {
    match event {
        TurnEvent::Status(s) => status(id, s),
        TurnEvent::Delta(d) => delta(id, d),
        TurnEvent::Tool { id: call, name, arguments } => tool(id, call, name, arguments),
        TurnEvent::Saved { messages, .. } => saved(id, messages),
        TurnEvent::Done(_) | TurnEvent::Error(_) | TurnEvent::NeedsUser { .. } | TurnEvent::ShellApproval { .. } => touch(),
        _ => {}
    }
}
