//! Decide when a turn must shrink its prompt, and build the provider copy.
//! The desktop loop calls these. The stored transcript is not rewritten here.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Compaction {
    pub summary: String,
    pub through: u64,
}

pub const AUTO_COMPACT_PERCENT: u64 = 80;
/// Prompt size at which a captain channel folds, whatever the window. Captains
/// live for weeks and every turn pays for their history.
pub const CAPTAIN_COMPACT_AT: u64 = 70_000;
/// Recent history a captain keeps word for word after an early fold.
const CAPTAIN_KEEP: u64 = 12_000;
/// An early fold must free at least this much. A prompt that is large because of
/// its tools, or one huge message, would otherwise fold on every turn.
const CAPTAIN_MIN_GAIN: u64 = 20_000;
/// The same for a member whose captain turned early folding on. A member in the
/// middle of its work keeps more of it word for word.
pub const MEMBER_COMPACT_AT: u64 = 120_000;
const MEMBER_KEEP: u64 = 25_000;
const MEMBER_MIN_GAIN: u64 = 40_000;
const IMAGE_TOKENS: u64 = 1_500;
pub const COMPACTION_EVENT_TEXT: &str = "Conversation compacted";
const SUMMARY_TAG: &str = "compaction_summary";
const FAILURE_PREFIX: &str = "Couldn't continue: ";
const TRANSCRIPT_CAP: usize = 80_000;

const SUMMARY_INSTRUCTIONS: &str = "Summarize this coding conversation so work can continue in a fresh context window.\n\
Write a compact brief the assistant will read instead of the earlier messages. Include:\n\
- What the user asked for and the decisions already made\n\
- Files created or changed, and what changed in each\n\
- Commands run and whether they passed or failed\n\
- Errors still open, and the exact next step\n\
Keep file paths, function names, and error text that the next turn needs. Drop greetings, repeated tool output, and anything already superseded.\n\
Reply with the summary only. Do not mention that you are summarizing.";

const CHANNEL_INSTRUCTIONS: &str = "This is a team channel. Keep what each team member reported, including failures, and name the member who reported it.";

const CAPTAIN_INSTRUCTIONS: &str = "The assistant is a captain that directs team members. Keep the summary under 800 words: open work, decisions, the user's preferences, and one line per finished piece of work naming its members. The full history stays searchable, so leave out detail nobody needs to carry on.";

const PLAN_INSTRUCTIONS: &str = "This work follows a plan. For each step, keep what is finished, what is partly done, and what is left. Never describe unfinished work as done.";
/// Room for the requests that would otherwise fall off the front of a long transcript.
const REQUESTS_CAP: usize = 16_000;

const COMPACT_NOTICE: &str = "Your conversation was summarized due to context constraints. Here is the summary of the conversation so far:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetAction {
    Send,
    /// Summarize this many times before the next model call.
    Fold {
        times: u8,
    },
    Stop,
}

#[derive(Debug, Clone)]
pub struct FoldPlan {
    pub older: Vec<Value>,
    pub through: usize,
    pub previous_summary: String,
}

pub fn should_auto_compact(prompt_tokens: u64, window: u64) -> bool {
    prompt_tokens > 0
        && window > 0
        && prompt_tokens >= window.saturating_mul(AUTO_COMPACT_PERCENT) / 100
}

pub fn prompt_exceeds_window(prompt_tokens: u64, window: u64) -> bool {
    window > 0 && prompt_tokens > 0 && prompt_tokens >= window
}

pub fn is_context_length_error(error: &str) -> bool {
    let text = error.to_lowercase();
    if text.is_empty() || text.contains("stopped") {
        return false;
    }
    text.contains("context length")
        || text.contains("context_length")
        || text.contains("context window")
        || text.contains("maximum context")
        || text.contains("too many tokens")
        || text.contains("token limit")
        || text.contains("prompt is too long")
        || text.contains("prompt too long")
        || text.contains("input is too long")
        || text.contains("input too long")
        || text.contains("model_context_window_exceeded")
        || (text.contains("context")
            && (text.contains("exceed") || text.contains("too long") || text.contains("too large")))
}

/// Tokens the next request will occupy. A measured prompt plus the output the provider
/// reserves. Zero means this turn has not measured a prompt yet, so the reserve alone
/// must not fold an empty chat.
pub fn prompt_with_reserve(prompt_tokens: u64, reserve: u64) -> u64 {
    if prompt_tokens == 0 || reserve == 0 {
        prompt_tokens
    } else {
        prompt_tokens.saturating_add(reserve)
    }
}

/// `prompt_tokens` is the previous request. Zero means this turn has not measured a prompt yet.
/// `fold_at` folds one step early (the long-context price). Zero leaves only the 80% window rule.
/// Crossing the hard window still folds harder, or stops when folding is not possible.
pub fn budget_action(
    prompt_tokens: u64,
    window: u64,
    fold_at: u64,
    can_fold: bool,
) -> BudgetAction {
    if prompt_tokens == 0 {
        return BudgetAction::Send;
    }
    let over_window = prompt_exceeds_window(prompt_tokens, window);
    let over_fold =
        (fold_at > 0 && prompt_tokens >= fold_at) || should_auto_compact(prompt_tokens, window);
    if !over_window && !over_fold {
        return BudgetAction::Send;
    }
    if !can_fold {
        return if over_window {
            BudgetAction::Stop
        } else {
            BudgetAction::Send
        };
    }
    if over_window {
        BudgetAction::Fold { times: 4 }
    } else {
        BudgetAction::Fold { times: 1 }
    }
}

pub fn plan_fold(stored: &[Value], current: Option<&Compaction>) -> Option<FoldPlan> {
    let source = messages_for_context(stored, current);
    let cut = shrink_cut(&source);
    if cut == 0 || cut >= source.len() {
        return None;
    }
    let older = source[..cut].to_vec();
    if !foldable(&older) {
        return None;
    }
    let recent_len = source.len() - cut;
    if recent_len == 0 || recent_len > stored.len() {
        return None;
    }
    let through = stored.len() - recent_len;
    if through == 0 || through >= stored.len() {
        return None;
    }
    if current.is_some_and(|state| state.through as usize == through) {
        return None;
    }
    let previous_summary = summary_body(
        source
            .first()
            .and_then(|msg| msg.get("content"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    )
    .or_else(|| {
        current
            .map(|state| state.summary.trim().to_string())
            .filter(|text| !text.is_empty())
    })
    .unwrap_or_default();
    Some(FoldPlan {
        older,
        through,
        previous_summary,
    })
}

/// Roughly what these rows cost in a prompt. Code and tool output run near
/// three characters a token.
pub(crate) fn estimate_tokens(rows: &[Value]) -> u64 {
    let len = |value: Option<&Value>| match value {
        Some(Value::String(text)) => text.len() as u64,
        Some(Value::Null) | None => 0,
        Some(other) => other.to_string().len() as u64,
    };
    rows.iter()
        .filter(|row| role(row) != "system" || is_summary_message(row))
        .map(|row| {
            let chars = len(row.get("content")) + len(row.get("tool_calls")) + len(row.get("reasoning_items")) + len(row.get("thinking"));
            let images = row.get("images").and_then(Value::as_array).map_or(0, |list| list.len() as u64);
            chars / 3 + images * IMAGE_TOKENS
        })
        .sum()
}

/// The early fold for a captain channel whose last prompt measured `prompt_tokens`.
pub fn captain_fold(stored: &[Value], current: Option<&Compaction>, prompt_tokens: u64) -> Option<FoldPlan> {
    if prompt_tokens < CAPTAIN_COMPACT_AT {
        return None;
    }
    let source = messages_for_context(stored, current);
    let skip = usize::from(source.first().is_some_and(is_summary_message));
    // The latest row from which the rest still fits.
    let mut fits = source.len();
    let mut kept = 0;
    while fits > skip {
        kept += estimate_tokens(&source[fits - 1..fits]);
        if kept > CAPTAIN_KEEP {
            break;
        }
        fits -= 1;
    }
    let turns: Vec<usize> = user_turns(&source).into_iter().filter(|&at| at > skip).collect();
    let latest = turns.last().copied();
    // A follow-up is about the reports before it. Keep them in place when that
    // is affordable; `team_copy` carries over any that are folded away.
    let roomy = |at: &usize| estimate_tokens(&source[*at..]) <= CAPTAIN_KEEP * 2;
    let floor = latest.map(|at| {
        let base = stored.len() - (source.len() - skip);
        crate::captain_context::concerned(stored, base + at - skip)
            .first()
            .filter(|&&i| i >= base)
            .map(|&i| i - base + skip)
            .filter(|i| *i > skip && roomy(i))
            .unwrap_or(at)
    });
    let cut = turns
        .iter()
        .copied()
        .find(|&at| at >= fits)
        .map(|at| floor.map_or(at, |floor| at.min(floor)))
        .or_else(|| floor.filter(roomy))
        .or_else(|| latest.filter(roomy))
        .or_else(|| (fits.max(skip + 1)..source.len()).find(|&at| role(&source[at]) == "assistant" && has_tool_calls(&source[at]) && !crate::captain_context::by_app(&source[at])))
        .or_else(|| {
            let cut = shrink_cut(&source);
            (cut > skip && cut < source.len()).then_some(cut)
        })?;
    let older = source[..cut].to_vec();
    if !foldable(&older) || estimate_tokens(&older[skip..]) < CAPTAIN_MIN_GAIN {
        return None;
    }
    let through = stored.len() - (source.len() - cut);
    Some(FoldPlan {
        older,
        through,
        previous_summary: if skip == 1 { current.map(|state| state.summary.trim().to_string()).unwrap_or_default() } else { String::new() },
    })
}

/// The early fold for a member whose last prompt measured `prompt_tokens`.
/// The task and progress stay beside the summary through `team_copy`.
pub fn member_fold(stored: &[Value], current: Option<&Compaction>, prompt_tokens: u64) -> Option<FoldPlan> {
    if prompt_tokens < MEMBER_COMPACT_AT {
        return None;
    }
    let source = messages_for_context(stored, current);
    let skip = usize::from(source.first().is_some_and(is_summary_message));
    let mut fits = source.len();
    let mut kept = 0;
    while fits > skip {
        kept += estimate_tokens(&source[fits - 1..fits]);
        if kept > MEMBER_KEEP {
            break;
        }
        fits -= 1;
    }
    let starts = |at: &usize| {
        let row = &source[*at];
        role(row) == "user" || (role(row) == "assistant" && has_tool_calls(row) && !crate::captain_context::by_app(row))
    };
    // The latest round always stays.
    let cut = (fits.max(skip + 1)..source.len()).find(starts).or_else(|| (skip + 1..fits.min(source.len())).rev().find(starts))?;
    if !foldable(&source[..cut]) || estimate_tokens(&source[skip..cut]) < MEMBER_MIN_GAIN {
        return None;
    }
    Some(FoldPlan {
        older: source[..cut].to_vec(),
        through: stored.len() - (source.len() - cut),
        previous_summary: if skip == 1 { current.map(|state| state.summary.trim().to_string()).unwrap_or_default() } else { String::new() },
    })
}

pub fn commit_fold(stored: &mut Vec<Value>, summary: &str, through: usize) -> Option<Compaction> {
    let summary = summary.trim();
    if summary.is_empty() || through == 0 || through >= stored.len() {
        return None;
    }
    insert_compaction_event(stored, through);
    Some(Compaction {
        summary: summary.to_string(),
        through: through as u64,
    })
}

pub fn messages_for_context(stored: &[Value], current: Option<&Compaction>) -> Vec<Value> {
    let Some(current) = current else {
        return stored.to_vec();
    };
    let summary = current.summary.trim();
    let through = current.through as usize;
    if summary.is_empty() || through == 0 || through >= stored.len() {
        return stored.to_vec();
    }
    let mut out = Vec::with_capacity(1 + stored.len() - through);
    out.push(summary_message(summary));
    out.extend(stored[through..].iter().cloned());
    out
}

/// Messages the provider should see.
///
/// Stored rows stay intact. Old tool bodies and images are sent again unchanged:
/// xAI's prompt cache is a prefix, and editing an earlier message drops the hit
/// back to the system prompt. Old `write_file` / `edit_file` arguments keep only
/// the path. A body or an `omitted` flag would be copied into the next call.
pub fn api_messages(context: &[Value]) -> Vec<Value> {
    api_messages_with(context, true)
}

/// The provider copy of the transcript.
///
/// `elide` drops the bodies of earlier `write_file` and `edit_file` calls. Claude must
/// not get that: a call is shortened once a newer reply exists, so an earlier turn
/// changes between requests. That restarts the prompt cache, and Claude rejects or
/// drops every thinking block after the edit. Use `history_is_append_only` to choose.
pub fn api_messages_with(context: &[Value], elide: bool) -> Vec<Value> {
    let lean = crate::tool_output::for_model(context);
    let context = lean.as_deref().unwrap_or(context);
    if crate::captain_context::is_channel(context) {
        return channel_messages(context, elide);
    }
    let latest_assistant = context.iter().rposition(|msg| role(msg) == "assistant");
    context
        .iter()
        .enumerate()
        .filter_map(|(index, msg)| {
            if crate::captain_context::is_steer(msg) {
                return Some(crate::captain_context::steer_for_model(msg));
            }
            // A notice from the runtime to a member carries on with the same task.
            if crate::captain_context::is_followup(msg) {
                return api_message(msg, false);
            }
            let mut out = api_message(msg, !elide || latest_assistant == Some(index))?;
            if role(msg) == "user" && !is_summary_message(msg) {
                remind_request(&mut out);
            }
            Some(out)
        })
        .collect()
}

/// The provider copy of a captain channel, also when the visible window holds
/// no row that marks it as one.
pub fn channel_messages(context: &[Value], elide: bool) -> Vec<Value> {
    channel_copy(context, elide, &Default::default())
}

/// The provider copy for a captain or member. After a fold, the summary carries
/// an exact record of the request and progress, so neither depends on the summary.
pub fn team_messages(stored: &[Value], current: Option<&Compaction>, captain: bool, elide: bool) -> Vec<Value> {
    team_copy(stored, current, captain, elide, false)
}

/// `team_messages` for a live turn, which can look up what was folded away.
pub(crate) fn live_team_messages(stored: &[Value], current: Option<&Compaction>, captain: bool, elide: bool) -> Vec<Value> {
    team_copy(stored, current, captain, elide, true)
}

fn team_copy(stored: &[Value], current: Option<&Compaction>, captain: bool, elide: bool, recall: bool) -> Vec<Value> {
    let mut context = messages_for_context(stored, current);
    let through = current
        .map(|state| state.through as usize)
        .filter(|_| context.first().is_some_and(is_summary_message))
        .unwrap_or(0);
    if through > 0 {
        let mut record = crate::captain_plan::kept(&stored[..through], captain);
        if recall {
            let more = crate::captain_runtime::recall_hint(&stored[..through], captain);
            record = if record.is_empty() { more } else { format!("{record}\n\n{more}") };
        }
        if !record.is_empty() {
            context[0]["content"] = json!(format!("{}\n\n{record}", content_str(&context[0])));
        }
    }
    if !captain {
        return api_messages_with(&context, elide);
    }
    let shift = usize::from(through > 0);
    let carried = if through > 0 { crate::captain_context::carried(stored, through) } else { Vec::new() };
    let place = |at: usize| at - through + shift + carried.iter().filter(|(from, _)| *from <= at).map(|(_, rows)| rows.len()).sum::<usize>();
    let busy = crate::captain_plan::busy_rows(stored, through)
        .into_iter()
        .map(|(at, plan)| (place(at), plan))
        .collect();
    for (at, rows) in carried.into_iter().rev() {
        let at = at - through + shift;
        context.splice(at..at, rows);
    }
    channel_copy(&context, elide, &busy)
}

fn channel_copy(context: &[Value], elide: bool, busy: &std::collections::HashMap<usize, String>) -> Vec<Value> {
    use crate::captain_context as channel;
    let lean = crate::tool_output::for_model(context);
    let context = lean.as_deref().unwrap_or(context);
    let shaped = channel::shape(context);
    let latest_assistant = shaped
        .iter()
        .rposition(|item| role(&item.row) == "assistant" && !channel::is_report(&item.row));
    shaped
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let msg = &item.row;
            // A member's failure is a report too.
            if channel::is_report(msg) {
                return channel::report_for_model(msg);
            }
            let mut out = api_message(msg, !elide || latest_assistant == Some(index))?;
            // Follow-ups and answers carry on with the same task.
            if role(msg) == "user" && !item.answers && !channel::is_followup(msg) {
                match busy.get(&item.at) {
                    Some(plan) => remind_under_way(&mut out, plan),
                    None => remind_request(&mut out),
                }
            }
            Some(out)
        })
        .collect()
}

/// Claude checks that earlier turns come back byte for byte, so its history is never shortened.
/// Grok's is not shortened either. It copied every shortened form: the placeholder, the
/// `omitted` flag, and calls with only a path. Path-only calls were followed by malformed
/// writes and rounds that ran to the output cap without a reply. Whole calls also keep
/// the cached prefix stable. Compaction still bounds the prompt.
pub fn history_is_append_only(model: &str) -> bool {
    crate::providers::anthropic::is_claude_model(model)
        || crate::providers::find(model) == crate::providers::ProviderId::Xai
}

const LATEST_REQUEST: &str = "This is a new request. Answer it. Do not continue an earlier task, and do not call tools for an earlier task, unless this message asks you to.";

/// A user message ends the previous task. The reminder is only on the provider copy.
/// It stays on every request, not only the latest: adding it and then taking it away
/// on the next round would change an earlier turn, which restarts the prompt cache
/// and makes Claude drop the thinking that came after it.
fn remind_request(last: &mut Value) {
    let Some(text) = last.get("content").and_then(Value::as_str) else {
        return;
    };
    if text.contains("This is a new request.") {
        return;
    }
    let joined = if text.trim().is_empty() {
        LATEST_REQUEST.to_string()
    } else {
        format!("{text}\n\n{LATEST_REQUEST}")
    };
    last["content"] = Value::String(joined);
}

/// A message sent while work is under way usually concerns that work.
fn remind_under_way(last: &mut Value, plan: &str) {
    let Some(text) = last.get("content").and_then(Value::as_str) else {
        return;
    };
    let work = if plan.is_empty() { "your members' work".to_string() } else { format!("your plan \"{plan}\"") };
    last["content"] = json!(format!(
        "{text}\n\nThis message arrived while {work} was still under way. Answer it first. Unless it drops or replaces that work, the work stays yours to see through."
    ));
}

/// `compaction_prompt` for a captain or member, told the request and plan it serves.
pub fn team_compaction_prompt(older: &[Value], previous: &str, folded: &[Value], captain: bool) -> Vec<Value> {
    let mut prompt = compaction_prompt(older, previous);
    if captain {
        let body = content_str(&prompt[1]);
        prompt[1]["content"] = json!(format!("{CAPTAIN_INSTRUCTIONS}\n\n{body}"));
    }
    let record = crate::captain_plan::kept(folded, captain);
    if !record.is_empty() {
        let body = content_str(&prompt[1]);
        prompt[1]["content"] = json!(format!(
            "{PLAN_INSTRUCTIONS} The assistant gets the record below word for word, so don't repeat it. Spend the summary on findings, decisions, and partial progress.\n\n{record}\n\n{body}"
        ));
    }
    prompt
}

pub fn compaction_prompt(older: &[Value], previous: &str) -> Vec<Value> {
    let transcript = render_transcript(older);
    let previous = previous.trim();
    let instructions = if older.iter().any(crate::captain_context::is_report) {
        format!("{SUMMARY_INSTRUCTIONS}\n{CHANNEL_INSTRUCTIONS}")
    } else {
        SUMMARY_INSTRUCTIONS.to_string()
    };
    let content = if previous.is_empty() {
        format!("{instructions}\n\nConversation:\n{transcript}")
    } else {
        format!("{instructions}\n\nPrevious summary:\n{previous}\n\nConversation since that summary:\n{transcript}")
    };
    vec![
        json!({ "role": "system", "content": "Reply with the summary only. Do not call tools." }),
        json!({ "role": "user", "content": content }),
    ]
}

fn shrink_cut(messages: &[Value]) -> usize {
    let at_turns = user_turn_cut(messages, 2);
    if at_turns > 0 && at_turns < messages.len() {
        return at_turns;
    }
    let keep_two = tool_round_cut(messages, 2);
    if keep_two > 0 && keep_two < messages.len() {
        return keep_two;
    }
    let keep_one = tool_round_cut(messages, 1);
    if keep_one > 0 && keep_one < messages.len() {
        keep_one
    } else {
        messages.len()
    }
}

fn user_turn_cut(messages: &[Value], keep: usize) -> usize {
    let starts = user_turns(messages);
    let retain = keep.max(1);
    if starts.len() <= retain {
        return messages.len();
    }
    starts[starts.len() - retain]
}

fn user_turns(messages: &[Value]) -> Vec<usize> {
    messages
        .iter()
        .enumerate()
        .filter_map(|(index, msg)| (role(msg) == "user").then_some(index))
        .collect()
}

fn tool_round_cut(messages: &[Value], keep: usize) -> usize {
    let starts: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter_map(|(index, msg)| {
            (role(msg) == "assistant" && has_tool_calls(msg)).then_some(index)
        })
        .collect();
    let retain = keep.max(1);
    if starts.len() <= retain {
        return messages.len();
    }
    starts[starts.len() - retain]
}

fn foldable(older: &[Value]) -> bool {
    older
        .iter()
        .any(|msg| !is_compaction_event(msg) && !is_summary_message(msg) && role(msg) != "system")
}

fn insert_compaction_event(stored: &mut Vec<Value>, at: usize) {
    if at == 0 || at > stored.len() {
        return;
    }
    if is_compaction_event(stored.get(at).unwrap_or(&Value::Null))
        || is_compaction_event(stored.get(at - 1).unwrap_or(&Value::Null))
    {
        return;
    }
    stored.insert(
        at,
        json!({ "role": "system", "content": COMPACTION_EVENT_TEXT }),
    );
}

fn summary_message(summary: &str) -> Value {
    json!({ "role": "system", "content": format_summary(summary) })
}

fn format_summary(summary: &str) -> String {
    format!(
        "{COMPACT_NOTICE}\n<summary_content>\n<{SUMMARY_TAG}>\n{summary}\n</{SUMMARY_TAG}>\n</summary_content>\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary and do not recap what was happening."
    )
}

fn is_compaction_event(msg: &Value) -> bool {
    role(msg) == "system" && content_str(msg).trim() == COMPACTION_EVENT_TEXT
}

fn is_summary_message(msg: &Value) -> bool {
    role(msg) == "system" && content_str(msg).contains(&format!("<{SUMMARY_TAG}>"))
}

fn is_failure(msg: &Value) -> bool {
    msg.get("error").and_then(Value::as_bool) == Some(true)
        || content_str(msg).starts_with(FAILURE_PREFIX)
}

fn elide_write_args(name: &str, arguments: &str) -> String {
    if name != "write_file" && name != "edit_file" {
        return arguments.to_string();
    }
    let Ok(mut value) = serde_json::from_str::<Value>(arguments) else {
        return arguments.to_string();
    };
    let Some(obj) = value.as_object_mut() else {
        return arguments.to_string();
    };
    // A placeholder in the body, or an `omitted` flag next to the path, is copied
    // into the next call. Drop both. The path stays so the file is still named.
    // A copied path-only call has no contents and is refused.
    let mut changed = false;
    for key in ["contents", "old_string", "new_string", "replace_all", "edits", "omitted"] {
        if obj.remove(key).is_some() {
            changed = true;
        }
    }
    if !changed {
        return arguments.to_string();
    }
    serde_json::to_string(&value).unwrap_or_else(|_| arguments.to_string())
}

fn elide_tool_calls(calls: Value) -> Value {
    let Some(rows) = calls.as_array() else {
        return calls;
    };
    Value::Array(
        rows.iter()
            .map(|call| {
                let mut next = call.clone();
                let name = call.get("name").and_then(Value::as_str).unwrap_or("");
                if let Some(arguments) = call.get("arguments").and_then(Value::as_str) {
                    if let Some(obj) = next.as_object_mut() {
                        obj.insert(
                            "arguments".into(),
                            Value::String(elide_write_args(name, arguments)),
                        );
                    }
                }
                next
            })
            .collect(),
    )
}

fn api_message(msg: &Value, latest_assistant: bool) -> Option<Value> {
    if is_compaction_event(msg) || is_failure(msg) {
        return None;
    }
    if is_summary_message(msg) {
        return Some(json!({ "role": "user", "content": content_str(msg) }));
    }
    match role(msg) {
        "system" => None,
        "tool" => {
            let id = msg
                .get("tool_call_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut out = json!({
                "role": "tool",
                "tool_call_id": id,
                "content": content_str(msg),
            });
            if let Some(images) = msg
                .get("images")
                .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()))
            {
                out["images"] = images.clone();
            }
            Some(out)
        }
        "user" => {
            let mut out = json!({
                "role": "user",
                "content": msg
                    .get("content")
                    .cloned()
                    .unwrap_or_else(|| Value::String(String::new())),
            });
            if let Some(images) = msg
                .get("images")
                .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()))
            {
                out["images"] = images.clone();
            }
            Some(out)
        }
        "assistant" => {
            let calls = msg
                .get("tool_calls")
                .cloned()
                .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()));
            let thinking = msg
                .get("thinking")
                .cloned()
                .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()));
            let reasoning_items = msg
                .get("reasoning_items")
                .cloned()
                .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()));
            let text = content_str(msg);
            let mut out = serde_json::Map::new();
            out.insert("role".into(), Value::String("assistant".into()));
            if (calls.is_some() || thinking.is_some() || reasoning_items.is_some())
                && text.trim().is_empty()
            {
                out.insert("content".into(), Value::Null);
            } else {
                out.insert("content".into(), Value::String(text));
            }
            if let Some(calls) = calls {
                let calls = if latest_assistant {
                    calls
                } else {
                    elide_tool_calls(calls)
                };
                out.insert("tool_calls".into(), calls);
            }
            if let Some(thinking) = thinking {
                out.insert("thinking".into(), thinking);
            }
            if let Some(reasoning_items) = reasoning_items {
                out.insert("reasoning_items".into(), reasoning_items);
            }
            if let Some(blocks) = msg
                .get("content_blocks")
                .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()))
            {
                out.insert("content_blocks".into(), blocks.clone());
            }
            Some(Value::Object(out))
        }
        _ => None,
    }
}

fn render_transcript(messages: &[Value]) -> String {
    let mut lines = Vec::new();
    let mut requests = Vec::new();
    for msg in messages {
        if is_summary_message(msg) {
            if let Some(body) = summary_body(&content_str(msg)) {
                lines.push(format!("Previous summary:\n{body}"));
            }
            continue;
        }
        if role(msg) == "system" {
            continue;
        }
        if crate::captain_context::is_report(msg) {
            let owned = content_str(msg);
            let text = owned.trim();
            if !text.is_empty() && !crate::captain_context::is_start(text) {
                let who = crate::captain_context::author(msg);
                lines.push(format!("Team member {who}: {}", clip(text, 4000)));
            }
            continue;
        }
        if crate::captain_context::is_followup(msg) {
            let body = content_str(msg);
            let body = body.split_once("]\n\n").map_or(body.as_str(), |(_, rest)| rest);
            lines.push(format!("Automatic follow-up: {}", clip(body.trim(), 4000)));
            continue;
        }
        match role(msg) {
            "user" => {
                let text = content_str(msg).trim().to_string();
                let images = image_names(msg);
                let attached = if images.is_empty() {
                    String::new()
                } else {
                    format!("\n[images: {}]", images.join(", "))
                };
                requests.push(lines.len());
                lines.push(format!("User: {text}{attached}").trim().to_string());
            }
            "assistant" => {
                let thought = msg
                    .get("reasoning")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if !thought.is_empty() {
                    lines.push(format!("Thinking: {}", clip(thought, 800)));
                }
                let owned = content_str(msg);
                let text = owned.trim();
                if !text.is_empty() {
                    lines.push(format!("Assistant: {}", clip(text, 2000)));
                }
                if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        lines.push(format!("Tool call: {}", tool_line(call)));
                    }
                }
            }
            "tool" => lines.push(format!(
                "Tool result: {}",
                clip(content_str(msg).trim(), 500)
            )),
            _ => {}
        }
    }
    let whole = lines.join("\n\n");
    let count = whole.chars().count();
    if count <= TRANSCRIPT_CAP {
        return whole;
    }
    // The front falls off. What was asked for there must survive.
    let dropped = count - TRANSCRIPT_CAP;
    let mut lost = Vec::new();
    let mut offset = 0;
    for (i, line) in lines.iter().enumerate() {
        if offset >= dropped {
            break;
        }
        if requests.contains(&i) {
            lost.push(line.as_str());
        }
        offset += line.chars().count() + 2;
    }
    let mut head: Vec<String> = Vec::new();
    let mut used = 0;
    for line in lost.iter().rev() {
        let line = clip(line, REQUESTS_CAP);
        used += line.chars().count();
        if used > REQUESTS_CAP && !head.is_empty() {
            break;
        }
        head.push(line);
    }
    if head.is_empty() {
        return cap_tail(&whole);
    }
    head.reverse();
    format!("Earlier requests (the work between them was left out):\n{}\n\n…\n\n{}", head.join("\n\n"), cap_tail(&whole))
}

fn tool_line(call: &Value) -> String {
    let name = call
        .get("name")
        .and_then(Value::as_str)
        .or_else(|| call.pointer("/function/name").and_then(Value::as_str))
        .unwrap_or("");
    let args = call
        .get("arguments")
        .and_then(Value::as_str)
        .or_else(|| call.pointer("/function/arguments").and_then(Value::as_str))
        .unwrap_or("");
    let args = args.trim();
    if let Some(line) = crate::captain_plan::call_for_summary(name, args) {
        return line;
    }
    if args.is_empty() {
        name.to_string()
    } else {
        format!("{name} {}", clip(args, 300))
    }
}

fn image_names(msg: &Value) -> Vec<String> {
    msg.get("images")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|image| image.get("name").and_then(Value::as_str))
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn summary_body(content: &str) -> Option<String> {
    let start = content.find(&format!("<{SUMMARY_TAG}>"))?;
    let rest = &content[start + SUMMARY_TAG.len() + 2..];
    let end = rest.find(&format!("</{SUMMARY_TAG}>"))?;
    let body = rest[..end].trim();
    if body.is_empty() {
        None
    } else {
        Some(body.to_string())
    }
}

fn cap_tail(text: &str) -> String {
    let count = text.chars().count();
    if count <= TRANSCRIPT_CAP {
        return text.to_string();
    }
    text.chars().skip(count - TRANSCRIPT_CAP).collect()
}

fn clip(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

fn role(msg: &Value) -> &str {
    msg.get("role").and_then(Value::as_str).unwrap_or("")
}

fn content_str(msg: &Value) -> String {
    match msg.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn has_tool_calls(msg: &Value) -> bool {
    msg.get("tool_calls")
        .and_then(Value::as_array)
        .is_some_and(|rows| !rows.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(content: &str) -> Value {
        json!({ "role": "user", "content": content })
    }

    fn assistant_tool(id: &str) -> Value {
        json!({
            "role": "assistant",
            "content": "",
            "reasoning": "private thought",
            "tool_calls": [{ "id": id, "name": "read_file", "arguments": "{}" }]
        })
    }

    fn tool_result(id: &str, content: &str) -> Value {
        json!({ "role": "tool", "tool_call_id": id, "content": content })
    }

    fn tool_loop() -> Vec<Value> {
        vec![
            user("find the crash"),
            assistant_tool("1"),
            tool_result("1", "a"),
            assistant_tool("2"),
            tool_result("2", "b"),
            assistant_tool("3"),
            tool_result("3", "c"),
            assistant_tool("4"),
            tool_result("4", "d"),
        ]
    }

    #[test]
    fn the_proxy_overflow_is_a_context_length_error() {
        let err = r#"xAI error 400: {"code":"invalid-argument","error":"Failed to start sampling: [input_too_large] The prompt is too long for this model's context window (500333 tokens > 500000 tokens)"}"#;
        assert!(is_context_length_error(err));
        assert!(is_context_length_error(
            "prompt is too long: 213462 tokens > 200000 maximum"
        ));
        assert!(is_context_length_error(
            "MiniMax error 400: invalid params, context window exceeds limit (2013)"
        ));
        assert!(is_context_length_error(
            "This model's maximum context length is 128000 tokens."
        ));
        assert!(is_context_length_error("model_context_window_exceeded"));
        assert!(is_context_length_error("context_length_exceeded"));
        assert!(!is_context_length_error("Stopped."));
        assert!(!is_context_length_error("xAI rejected the API key."));
        assert!(!is_context_length_error(
            "invalid params, thinking is disabled (2013)"
        ));
    }

    #[test]
    fn output_reserve_counts_toward_the_chosen_window() {
        assert_eq!(prompt_with_reserve(0, 128_000), 0);
        assert_eq!(prompt_with_reserve(300_000, 0), 300_000);
        assert_eq!(prompt_with_reserve(300_000, 128_000), 428_000);
        let window = 512_000;
        assert!(should_auto_compact(
            prompt_with_reserve(300_000, 128_000),
            window
        ));
        assert!(!should_auto_compact(
            prompt_with_reserve(280_000, 128_000),
            window
        ));
        assert_eq!(
            budget_action(prompt_with_reserve(400_000, 128_000), window, 0, true),
            BudgetAction::Fold { times: 4 }
        );
    }

    #[test]
    fn eighty_percent_folds_once_and_a_full_window_stops_when_nothing_can_fold() {
        assert!(should_auto_compact(400_000, 500_000));
        assert!(!should_auto_compact(399_999, 500_000));
        assert_eq!(
            budget_action(400_000, 500_000, 0, true),
            BudgetAction::Fold { times: 1 }
        );
        assert_eq!(budget_action(399_999, 500_000, 0, true), BudgetAction::Send);
        assert_eq!(
            budget_action(500_333, 500_000, 0, true),
            BudgetAction::Fold { times: 4 }
        );
        assert_eq!(
            budget_action(500_333, 500_000, 0, false),
            BudgetAction::Stop
        );
        assert_eq!(budget_action(0, 500_000, 0, true), BudgetAction::Send);
        // Grok's long-context price starts at 200k, below 80% of the 500k window.
        assert_eq!(
            budget_action(200_000, 500_000, 200_000, true),
            BudgetAction::Fold { times: 1 }
        );
        assert_eq!(
            budget_action(199_999, 500_000, 200_000, true),
            BudgetAction::Send
        );
        assert_eq!(
            budget_action(200_000, 500_000, 200_000, false),
            BudgetAction::Send
        );
        assert_eq!(
            budget_action(500_000, 500_000, 200_000, false),
            BudgetAction::Stop
        );
    }

    #[test]
    fn one_user_turn_of_tool_rounds_folds_the_older_rounds() {
        let mut stored = tool_loop();
        let plan = plan_fold(&stored, None).expect("fold");
        assert_eq!(plan.through, 5);
        assert_eq!(stored[plan.through]["tool_calls"][0]["id"], "3");
        let state = commit_fold(&mut stored, "Read the first files.", plan.through).unwrap();
        assert_eq!(state.through, 5);
        assert_eq!(stored[5]["content"], COMPACTION_EVENT_TEXT);
        let again = plan_fold(&stored, Some(&state)).expect("second fold");
        assert!(again.through > state.through as usize);
        assert_eq!(stored[again.through]["tool_calls"][0]["id"], "4");
    }

    #[test]
    fn user_turns_stay_ahead_of_tool_rounds() {
        let stored = vec![
            user("fix the login bug"),
            assistant_tool("1"),
            tool_result("1", "export function login() {}"),
            json!({ "role": "assistant", "content": "Found it in src/login.ts." }),
            user("also add a test"),
            json!({ "role": "assistant", "content": "Added the test." }),
            user("now compact the list"),
            json!({ "role": "assistant", "content": "Working on the list." }),
        ];
        let plan = plan_fold(&stored, None).unwrap();
        assert_eq!(plan.through, 4);
        assert_eq!(stored[4]["content"], "also add a test");
    }

    #[test]
    fn the_prompt_keeps_the_tail_and_drops_reasoning() {
        let mut stored = tool_loop();
        let state = commit_fold(&mut stored, "Read the first files.", 5).unwrap();
        let api = api_messages(&messages_for_context(&stored, Some(&state)));
        assert_eq!(api[0]["role"], "user");
        assert!(api[0]["content"]
            .as_str()
            .unwrap()
            .contains("Read the first files."));
        assert!(api.iter().all(|msg| msg.get("reasoning").is_none()));
        assert!(api
            .iter()
            .all(|msg| msg["content"].as_str() != Some(COMPACTION_EVENT_TEXT)));
        assert!(api.iter().all(|msg| msg["content"].as_str() != Some("a")));
        assert!(api.iter().any(|msg| msg["content"].as_str() == Some("d")));
        let calls = api
            .iter()
            .any(|msg| msg["tool_calls"][0]["id"].as_str() == Some("4"));
        assert!(calls);
    }

    #[test]
    fn a_short_thread_and_one_tool_round_do_not_fold() {
        let short = vec![
            user("find the crash"),
            assistant_tool("1"),
            tool_result("1", "a"),
        ];
        assert!(plan_fold(&short, None).is_none());
    }

    #[test]
    fn the_summary_prompt_clips_a_huge_tool_result() {
        let long = "x".repeat(800);
        let older = vec![tool_result("1", &long)];
        let prompt = compaction_prompt(&older, "");
        let text = prompt[1]["content"].as_str().unwrap();
        assert!(text.contains('…'));
        assert!(!text.contains(&long));
        assert!(text.contains("Reply with the summary only"));
    }

    #[test]
    fn provider_copy_keeps_the_latest_tool_round_and_drops_old_bulk() {
        let long = "x".repeat(900);
        let old_args = serde_json::json!({
            "path": "src/old.rs",
            "contents": "a".repeat(50),
            "old_string": "before",
            "new_string": "after"
        })
        .to_string();
        let new_args = serde_json::json!({
            "path": "src/new.rs",
            "contents": "fresh file"
        })
        .to_string();
        let messages = vec![
            json!({
                "role": "user",
                "content": "look",
                "images": [{ "name": "old.png", "dataUrl": "data:image/png;base64,aaaa" }]
            }),
            json!({
                "role": "assistant",
                "content": "",
                "thinking": [{ "text": "looked at the old file" }],
                "reasoning_items": [{ "type": "reasoning", "text": "keep this" }],
                "tool_calls": [{ "id": "w1", "name": "write_file", "arguments": old_args }]
            }),
            json!({ "role": "tool", "tool_call_id": "w1", "content": format!("wrote src/old.rs\n{long}") }),
            json!({
                "role": "user",
                "content": "again",
                "images": [{ "name": "new.png", "dataUrl": "data:image/png;base64,bbbb" }]
            }),
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [{ "id": "w2", "name": "write_file", "arguments": new_args }]
            }),
            json!({ "role": "tool", "tool_call_id": "w2", "content": format!("wrote src/new.rs\n{long}") }),
        ];
        let api = api_messages(&messages);
        let old_tool = api.iter().find(|msg| msg["tool_call_id"] == "w1").unwrap();
        let new_tool = api.iter().find(|msg| msg["tool_call_id"] == "w2").unwrap();
        let old_body = old_tool["content"].as_str().unwrap();
        let new_body = new_tool["content"].as_str().unwrap();
        assert!(
            old_body.contains(&long),
            "old tool text stays so the cache prefix matches"
        );
        assert!(new_body.contains(&long));
        let old_call = api
            .iter()
            .find(|msg| msg["tool_calls"][0]["id"].as_str() == Some("w1"))
            .unwrap();
        let new_call = api
            .iter()
            .find(|msg| msg["tool_calls"][0]["id"].as_str() == Some("w2"))
            .unwrap();
        let old_arguments = old_call["tool_calls"][0]["arguments"].as_str().unwrap();
        let new_arguments = new_call["tool_calls"][0]["arguments"].as_str().unwrap();
        assert!(!old_arguments.contains(&"a".repeat(50)));
        assert!(old_arguments.contains("src/old.rs"));
        assert!(!old_arguments.contains("omitted"), "{old_arguments}");
        assert!(!old_arguments.contains("characters]"));
        assert!(new_arguments.contains("fresh file"));
        let rendered = serde_json::to_string(&api).unwrap();
        assert!(rendered.contains("data:image/png;base64,aaaa"));
        assert!(rendered.contains("old.png"));
        assert!(rendered.contains("data:image/png;base64,bbbb"));
        assert_eq!(old_call["thinking"][0]["text"], "looked at the old file");
        assert_eq!(old_call["reasoning_items"][0]["text"], "keep this");
    }

    #[test]
    fn history_does_not_give_a_model_a_copyable_edit() {
        let edit_args = serde_json::json!({
            "path": "src/admin.rs",
            "old_string": "fn checked_in() {}\n",
            "new_string": "fn checked_in() { let _ = 1; }\n",
        })
        .to_string();
        let write_args = serde_json::json!({
            "path": "src/note.rs",
            "contents": "real file body\n",
        })
        .to_string();
        let shell_args = serde_json::json!({
            "command": "echo hello",
            "description": "Say hello",
        })
        .to_string();
        let messages = vec![
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    { "id": "e1", "name": "edit_file", "arguments": edit_args },
                    { "id": "w1", "name": "write_file", "arguments": write_args },
                    { "id": "s1", "name": "run_command", "arguments": shell_args },
                ]
            }),
            json!({ "role": "tool", "tool_call_id": "e1", "content": "edited" }),
            json!({ "role": "tool", "tool_call_id": "w1", "content": "wrote" }),
            json!({ "role": "tool", "tool_call_id": "s1", "content": "hello" }),
            json!({ "role": "assistant", "content": "done" }),
        ];
        let api = api_messages(&messages);
        let calls = api[0]["tool_calls"].as_array().unwrap();
        for call in calls {
            let name = call["name"].as_str().unwrap();
            let arguments = call["arguments"].as_str().unwrap();
            if name == "run_command" {
                assert!(arguments.contains("echo hello"), "{arguments}");
                continue;
            }
            let parsed: Value = serde_json::from_str(arguments).unwrap();
            assert!(parsed.get("old_string").is_none(), "{name} {arguments}");
            assert!(parsed.get("new_string").is_none(), "{name} {arguments}");
            assert!(parsed.get("contents").is_none(), "{name} {arguments}");
            assert!(parsed.get("path").is_some(), "{name} {arguments}");
            assert!(parsed.get("omitted").is_none(), "{name} {arguments}");
            assert!(!arguments.contains("fn checked_in"), "{arguments}");
            assert!(!arguments.contains("real file body"), "{arguments}");
            assert!(!arguments.contains("characters]"), "{arguments}");
        }
    }

    #[test]
    fn history_strips_an_omitted_flag_the_model_already_copied() {
        let messages = vec![
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    { "id": "e1", "name": "edit_file", "arguments": r#"{"omitted":true,"path":"src/main.ts"}"# },
                    { "id": "w1", "name": "write_file", "arguments": r#"{"omitted":"true","path":"src/note.rs"}"# },
                ]
            }),
            json!({ "role": "tool", "tool_call_id": "e1", "content": "Error" }),
            json!({ "role": "tool", "tool_call_id": "w1", "content": "Error" }),
            json!({ "role": "assistant", "content": "next" }),
        ];
        let api = api_messages(&messages);
        for call in api[0]["tool_calls"].as_array().unwrap() {
            let arguments = call["arguments"].as_str().unwrap();
            let parsed: Value = serde_json::from_str(arguments).unwrap();
            assert!(parsed.get("omitted").is_none(), "{arguments}");
            assert!(parsed.get("path").is_some(), "{arguments}");
            assert!(!arguments.contains("true"), "{arguments}");
        }
    }

    #[test]
    fn a_new_user_message_does_not_read_as_continue_the_old_task() {
        let messages = vec![
            json!({
                "role": "assistant",
                "content": "Let me rewrite the generator.",
                "tool_calls": [{ "id": "w", "name": "write_file", "arguments": "{}" }]
            }),
            json!({ "role": "tool", "tool_call_id": "w", "content": "Wrote tools/gen-map.mjs" }),
            json!({ "role": "user", "content": "ping" }),
        ];
        let api = api_messages(&messages);
        let text = api.last().unwrap()["content"].as_str().unwrap();
        assert!(text.starts_with("ping\n"), "{text}");
        assert!(text.contains("Do not continue an earlier task"), "{text}");

        let follow_up = vec![
            json!({ "role": "user", "content": "ping" }),
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [{ "id": "c", "name": "run_command", "arguments": "{}" }]
            }),
            json!({ "role": "tool", "tool_call_id": "c", "content": "ok" }),
        ];
        // The reminder stays on that message for the rest of the turn. Taking it off
        // would change an earlier turn, and Claude would drop the thinking after it.
        let api = api_messages(&follow_up);
        assert!(api[0]["content"]
            .as_str()
            .unwrap()
            .contains("Do not continue an earlier task"));
        assert!(!api
            .last()
            .unwrap()
            .to_string()
            .contains("Do not continue an earlier task"));
    }

    #[test]
    fn claude_history_is_sent_the_same_way_on_the_next_round() {
        let first = vec![
            json!({ "role": "user", "content": "fix it" }),
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [{ "id": "t1", "name": "write_file", "arguments": "{\"path\":\"a.rs\",\"contents\":\"fn a() {}\"}" }],
                "content_blocks": [{ "type": "tool_use", "id": "t1" }]
            }),
            json!({ "role": "tool", "tool_call_id": "t1", "content": "Wrote a.rs" }),
        ];
        let mut second = first.clone();
        second.push(json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{ "id": "t2", "name": "read_file", "arguments": "{\"path\":\"a.rs\"}" }]
        }));
        second.push(json!({ "role": "tool", "tool_call_id": "t2", "content": "fn a() {}" }));
        let before = api_messages_with(&first, false);
        let after = api_messages_with(&second, false);
        assert_eq!(after[..before.len()], before[..]);
        assert!(before[0]["content"]
            .as_str()
            .unwrap()
            .contains("This is a new request."));
        assert_eq!(before[1]["content_blocks"][0]["id"], "t1");
        assert!(after[1]["tool_calls"][0]["arguments"]
            .as_str()
            .unwrap()
            .contains("contents"));
        // Other providers still shorten earlier writes, without a copyable flag.
        let elided = api_messages_with(&second, true);
        let shortened = elided[1]["tool_calls"][0]["arguments"].as_str().unwrap();
        assert!(shortened.contains("a.rs"), "{shortened}");
        assert!(!shortened.contains("fn a()"), "{shortened}");
        assert!(!shortened.contains("omitted"), "{shortened}");
        assert!(history_is_append_only("claude-opus-5-5"));
        assert!(history_is_append_only("grok-4.6"));
        assert!(history_is_append_only("grok-4.8"));
        assert!(!history_is_append_only("gpt-6.1-sol"));
    }

    fn report(name: &str, content: &str) -> Value {
        json!({ "role": "assistant", "content": content, "author_kind": "teammate", "author_name": name, "author_id": "m1" })
    }

    fn wake(content: &str) -> Value {
        json!({ "role": "user", "content": content, "author_kind": "wake", "author_name": "Scout" })
    }

    fn ask(id: &str, question: &str) -> Value {
        json!({ "role": "assistant", "content": "", "tool_calls": [
            { "id": id, "name": "ask_user", "arguments": json!({ "question": question }).to_string() }
        ] })
    }

    fn roles(rows: &[Value]) -> Vec<&str> {
        rows.iter().map(role).collect()
    }

    #[test]
    fn member_reports_carry_their_author_and_survive_failure() {
        let rows = vec![
            user("build it"),
            assistant_tool("1"),
            report("Scout", "Working."),
            report("Scout", "Needs approval: ls"),
            tool_result("1", "started"),
            json!({ "role": "assistant", "content": "On it." }),
            report("Scout", "Couldn't continue: the key was rejected"),
            wake("[Automatic follow-up.]\n\nScout has finished."),
        ];
        let out = api_messages_with(&rows, false);
        assert_eq!(roles(&out), ["user", "assistant", "tool", "user", "assistant", "user", "user"]);
        assert_eq!(out[2]["tool_call_id"], "1");
        assert!(!out.iter().any(|row| content_str(row).contains("Working.")));
        let failed = content_str(&out[5]);
        assert!(failed.contains("Scout") && failed.contains("the key was rejected"), "{failed}");
        assert!(!failed.contains("This is a new request."));
        assert_eq!(out[6]["content"], "[Automatic follow-up.]\n\nScout has finished.");
        assert!(content_str(&out[0]).contains("This is a new request."));
        let mut later = rows.clone();
        later.push(json!({ "role": "assistant", "content": "It failed." }));
        assert_eq!(api_messages_with(&later, false)[..out.len()], out[..]);
    }

    #[test]
    fn an_answer_follows_its_question_in_the_model_copy() {
        let mut rows = vec![
            user("save it"),
            ask("a1", "Local or project?"),
            crate::captain::question_message("Local or project?"),
        ];
        assert!(crate::captain::settle_ask(&mut rows, "Project"));
        let out = api_messages_with(&rows, false);
        assert_eq!(roles(&out), ["user", "assistant", "tool", "user"]);
        assert_eq!(out[2]["tool_call_id"], "a1");
        assert_eq!(out[2]["content"], "Project");
        assert_eq!(out[3]["content"], "Project");
        // The stored order is untouched.
        assert_eq!(rows.last().unwrap()["role"], "tool");
    }

    #[test]
    fn a_channel_never_sends_half_a_tool_round() {
        let rows = vec![user("go"), tool_result("gone", "x"), assistant_tool("1"), user("again")];
        let out = channel_messages(&rows, false);
        assert_eq!(roles(&out), ["user", "assistant", "tool", "user"]);
        assert_eq!(out[2]["tool_call_id"], "1");
    }

    #[test]
    fn compaction_names_the_member_behind_a_report() {
        let rows = vec![user("go"), report("Scout", "Couldn't continue: boom"), wake("[Automatic]\n\nScout has finished.")];
        let prompt = content_str(&compaction_prompt(&rows, "")[1]);
        assert!(prompt.contains("Team member Scout: Couldn't continue: boom"), "{prompt}");
        assert!(prompt.contains("Automatic follow-up: Scout has finished."), "{prompt}");
        assert!(prompt.contains(CHANNEL_INSTRUCTIONS));
    }

    #[test]
    fn a_long_transcript_keeps_its_request() {
        let mut older = vec![user("Rewrite the docs")];
        older.extend((0..300).map(|i| tool_result(&i.to_string(), &"x".repeat(500))));
        let prompt = content_str(&compaction_prompt(&older, "")[1]);
        assert!(prompt.contains("User: Rewrite the docs"));
    }

    #[test]
    fn folded_team_work_keeps_its_plan() {
        use crate::captain_plan::tests::plan;
        let mut stored = vec![json!({ "role": "user", "content": "Ship the docs", "author_kind": "user" })];
        stored.extend(plan("1", &[("Build", "done", ""), ("Review", "todo", "")]));
        stored.push(json!({ "role": "user", "content": "status?", "author_kind": "user" }));
        let live = team_messages(&stored, None, true, false);
        assert!(content_str(&live[0]).contains("This is a new request."));
        assert!(content_str(&live[3]).contains("your plan \"Ship\" was still under way"));
        let state = commit_fold(&mut stored, "Built it.", 3).unwrap();
        let out = team_messages(&stored, Some(&state), true, false);
        let first = content_str(&out[0]);
        assert!(first.contains("Built it.") && first.contains("Ship the docs") && first.contains("- [todo] Review"), "{first}");
        assert_eq!(out[1], live[3]);
        assert!(content_str(&team_compaction_prompt(&stored[..3], "", &stored[..3], true)[1]).contains("- [todo] Review"));
    }

    #[test]
    fn captains_fold_early_without_thrashing() {
        let big = "x".repeat(9_000);
        let mut stored = Vec::new();
        for i in 0..20 {
            let id = i.to_string();
            stored.extend([user("go"), assistant_tool(&id), tool_result(&id, &big), json!({ "role": "assistant", "content": "ok" })]);
        }
        stored.extend([report("Scout", "Found it."), wake("[Automatic]\n\nScout has finished.")]);
        assert!(captain_fold(&stored, None, CAPTAIN_COMPACT_AT - 1).is_none());
        let plan = captain_fold(&stored, None, CAPTAIN_COMPACT_AT).unwrap();
        assert_eq!(role(&stored[plan.through]), "user");
        assert!(estimate_tokens(&stored[plan.through..]) <= CAPTAIN_KEEP);
        let state = commit_fold(&mut stored, "Earlier work.", plan.through).unwrap();
        // Still over the line because of fixed costs: nothing worth folding is left.
        assert!(captain_fold(&stored, Some(&state), CAPTAIN_COMPACT_AT * 2).is_none());
        let out = live_team_messages(&stored, Some(&state), true, false);
        assert!(content_str(&out[0]).contains("recall_work"));
        assert!(content_str(&out[out.len() - 2]).contains("Found it."));

        // One long turn folds between tool rounds.
        let mut long = vec![user("go")];
        for i in 0..20 {
            let id = i.to_string();
            long.extend([assistant_tool(&id), tool_result(&id, &big)]);
        }
        let plan = captain_fold(&long, None, CAPTAIN_COMPACT_AT).unwrap();
        assert!(has_tool_calls(&long[plan.through]));
    }

    #[test]
    fn a_fold_keeps_every_report_a_follow_up_is_about() {
        let big = "x".repeat(9_000);
        let long = |tag: &str| format!("{tag} {} {tag}-end", "r".repeat(2_000));
        let app = || {
            let mut rows = crate::captain_plan::tests::plan("app_1", &[("Build", "done", "Scout")]).to_vec();
            rows[0]["tool_calls"][0]["id"] = json!("app_1");
            rows[1]["tool_call_id"] = json!("app_1");
            rows
        };
        let said = |stored: &[Value], through: usize| {
            let mut stored = stored.to_vec();
            let state = commit_fold(&mut stored, "Earlier work.", through).unwrap();
            let out = live_team_messages(&stored, Some(&state), true, false);
            stored.push(json!({ "role": "assistant", "content": "Noted." }));
            stored.push(user("next"));
            assert_eq!(live_team_messages(&stored, Some(&state), true, false)[..out.len()], out[..]);
            out.iter().map(content_str).collect::<Vec<_>>().join("\n")
        };
        let once = |text: &str, tag: &str| assert_eq!(text.matches(&format!("{tag}-end")).count(), 1, "{tag}");
        let history = || {
            let mut stored = Vec::new();
            for i in 0..20 {
                let id = i.to_string();
                stored.extend([user("go"), assistant_tool(&id), tool_result(&id, &big), json!({ "role": "assistant", "content": "ok" })]);
            }
            stored
        };
        let follow = || wake("[Automatic]\n\nScout has finished.\n\nBo has finished.");

        // Plan rows the app added sit between the reports and the follow-up.
        let mut stored = history();
        stored.extend([user("build"), assistant_tool("a"), tool_result("a", &big.repeat(5)), json!({ "role": "assistant", "content": "ok" })]);
        stored.extend([report("Scout", &long("one")), report("Bo", &long("two"))]);
        stored.extend(app());
        stored.push(follow());
        let plan = captain_fold(&stored, None, CAPTAIN_COMPACT_AT).unwrap();
        assert_eq!(content_str(&stored[plan.through]), long("one"));
        let text = said(&stored, stored.len() - 1);
        once(&text, "one");
        once(&text, "two");

        // A report that landed mid-turn, with much work after it.
        let mut stored = history();
        stored.extend([user("build"), assistant_tool("a"), report("Scout", &long("one")), tool_result("a", "started")]);
        stored.extend([assistant_tool("b"), tool_result("b", &big.repeat(10)), json!({ "role": "assistant", "content": "ok" }), report("Bo", &long("two"))]);
        stored.extend(app());
        stored.push(follow());
        let plan = captain_fold(&stored, None, CAPTAIN_COMPACT_AT).unwrap();
        assert_eq!(plan.through, stored.len() - 1);
        let text = said(&stored, plan.through);
        once(&text, "one");
        once(&text, "two");
        assert!(text.find("two-end") < text.find("[Automatic]"));

        // The user wrote in between, a retry repeats the turn, or the cut falls inside it.
        let at = stored.len() - 1;
        stored.insert(at, user("status?"));
        stored.insert(at + 1, json!({ "role": "assistant", "content": "Waiting." }));
        once(&said(&stored, at + 2), "one");
        stored.extend([assistant_tool("c"), tool_result("c", "x")]);
        once(&said(&stored, at + 3), "two");
        stored.push(json!({ "role": "assistant", "content": "Couldn't continue: boom" }));
        stored.push(wake(&format!("{} Again.]\n\nScout has finished.\n\nBo has finished.", crate::captain_runtime::RETRY_HEAD)));
        let text = said(&stored, stored.len() - 1);
        once(&text, "one");
        once(&text, "two");
    }

    #[test]
    fn normal_chats_are_left_as_they_were() {
        let rows = vec![
            json!({ "role": "user", "content": "go", "author_kind": "", "author_name": "", "author_id": "" }),
            assistant_tool("1"),
            json!({ "role": "assistant", "content": "Couldn't continue: boom" }),
        ];
        let out = api_messages_with(&rows, false);
        assert_eq!(roles(&out), ["user", "assistant"]);
        let member = vec![json!({ "role": "user", "content": "look", "author_kind": "captain" }), assistant_tool("1")];
        assert_eq!(roles(&api_messages_with(&member, false)), ["user", "assistant"]);
        assert!(!content_str(&compaction_prompt(&rows, "")[1]).contains(CHANNEL_INSTRUCTIONS));
    }
}
