//! Running a failed automatic turn again, as the same routine, follow-up, or handoff.

use super::*;

/// Wake that replays the failed automatic turn. Its prompt is the one the user saw fail.
pub(super) const RETRY: &str = "retry";
/// Opens the header of a replayed turn. The feed reads it.
pub(crate) const HEAD: &str = "[Retry requested by the user.";

/// Queue a retry. May run outside the process that runs captains.
pub(super) fn request(dir: &Path, owner: &Captain, prompt: &str) -> Result<Value> {
    if prompt.is_empty() {
        return Err(err("nothing to retry"));
    }
    let _guard = chain_lock();
    if owner.busy {
        return Err(err("this captain is busy"));
    }
    if db::wakes(dir)?.iter().any(|wake| wake.captain_id == owner.id && wake.kind == RETRY) {
        return Ok(json!({ "ok": true }));
    }
    db::enqueue(dir, &Wake { captain_id: owner.id.clone(), kind: RETRY.into(), prompt: prompt.into(), ..Wake::default() })?;
    nudge();
    Ok(json!({ "ok": true }))
}

/// The chain to store when a turn closes it.
pub(super) fn closed(chain: &Chain, failed: bool) -> Chain {
    if !failed {
        return Chain::default();
    }
    Chain { failed: Some(Box::new(Chain { failed: None, ..chain.clone() })), ..Chain::default() }
}

fn failed(row: &Value) -> bool {
    row["error"].as_bool() == Some(true) || field(row, "content").starts_with(crate::turn::FAILURE_PREFIX)
}

fn auto(row: &Value) -> bool {
    is_auto_author(field(row, "author_kind"))
}

/// What started the work a follow-up continues, for failures from before chains were kept.
fn origin(messages: &[Value]) -> Chain {
    let start = messages.iter().rev().find(|row| field(row, "role") == "user" && field(row, "author_kind") != "wake");
    match start {
        Some(row) if field(row, "author_kind") == children::START => children::chain(field(row, "author_id"), ""),
        Some(row) if auto(row) => Chain { origin: field(row, "author_kind").into(), source: field(row, "author_id").into(), ..Chain::default() },
        _ => Chain { origin: "user".into(), ..Chain::default() },
    }
}

pub(super) struct Replay {
    pub wake: Wake,
    pub text: String,
    pub chain: Chain,
}

/// The turn to run again. None when the conversation moved on since `asked`.
pub(super) fn replay(service: &ProjectService, id: &str, messages: &[Value], asked: &Wake) -> Option<Replay> {
    let dir = service.data_dir.as_path();
    let at = messages.iter().rposition(|row| field(row, "role") == "user")?;
    let row = &messages[at];
    let prompt = field(row, "content");
    if !auto(row) || prompt != asked.prompt.trim() {
        return None;
    }
    // A failure outside the turn loop is shown but not always stored.
    let last = messages[at + 1..].iter().rev().find(|m| field(m, "role") == "assistant" && field(m, "author_kind") != "teammate");
    let answered = last.is_some_and(|m| {
        !failed(m) && !field(m, "content").is_empty() && m["tool_calls"].as_array().is_none_or(Vec::is_empty)
    });
    if answered {
        return None;
    }
    let kind = field(row, "author_kind");
    let body = match prompt.strip_prefix('[').and_then(|rest| rest.split_once("]\n\n")) {
        Some((_, body)) => body.trim(),
        None => prompt,
    };
    let label = field(row, "author_name");
    let source = field(row, "author_id");
    let now = db::chain(dir, id);
    let mut chain = if !now.origin.is_empty() || now.wakeups > 0 {
        now
    } else if let Some(kept) = now.failed {
        *kept
    } else {
        origin(&messages[..=at])
    };
    if kind == children::START || (chain.origin == "user" && !chain.source.is_empty()) {
        let parent = if kind == children::START { source.to_string() } else { chain.source.clone() };
        chain = children::again(dir, id, &parent, chain);
    } else if kind != "wake" && (chain.origin != kind || chain.source != source) {
        chain = Chain { origin: kind.into(), source: source.into(), ..Chain::default() };
    }
    chain.failed = None;
    // The user asked, so the captain gets a fresh budget to follow up.
    chain.wakeups = u32::from(kind == "wake");
    let again = "The previous attempt failed. Keep what was already done and finish it.";
    let head = match kind {
        "wake" => {
            let next = if review::waiting(service, messages).is_empty() { GO_ON } else { review::HEAD };
            format!("{HEAD} {again} This continues an automatic follow-up. Reports are in the conversation. {next}]")
        }
        children::START => format!("{HEAD} {again} {}]", children::retry_head(label)),
        "handoff" => format!("{HEAD} {again} Handoff from {label}, another captain. Your final reply is sent back to them.]"),
        _ => format!("{HEAD} {again} This reruns a scheduled routine or follow-up. Always report the outcome.]"),
    };
    Some(Replay {
        wake: Wake { id: asked.id, captain_id: id.into(), kind: kind.into(), label: label.into(), source: source.into(), prompt: body.into(), ..Wake::default() },
        text: format!("{head}\n\n{body}"),
        chain,
    })
}
