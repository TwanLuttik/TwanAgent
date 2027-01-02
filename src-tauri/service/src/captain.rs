//! Captain and teammate tool gates.
//!
//! The captain reads, runs shell commands, and assigns. Teammates use the same
//! limits as explore, plan, and general-purpose subagents. Only the captain
//! can assign or ask.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::store::Conversation;
use crate::ProjectService;

/// Members working at once unless the captain's settings say otherwise.
pub const MAX_RUNNING_TEAMMATES: usize = 2;
/// Members that may wait for a free slot.
pub const MAX_QUEUED_TEAMMATES: usize = 6;

struct RunningMember {
    child_id: String,
    name: String,
    cancel: Arc<AtomicBool>,
    /// Waiting for a free slot.
    queued: bool,
    /// Waiting for other work. Holds no slot and no place in line.
    parked: bool,
}

fn running_members() -> &'static Mutex<HashMap<String, Vec<RunningMember>>> {
    static MEMBERS: OnceLock<Mutex<HashMap<String, Vec<RunningMember>>>> = OnceLock::new();
    MEMBERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn slot_limits() -> std::sync::MutexGuard<'static, HashMap<String, usize>> {
    static LIMITS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();
    LIMITS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// Members of this captain that may work at once.
pub(crate) fn slots(parent_id: &str) -> usize {
    slot_limits().get(parent_id).copied().unwrap_or(MAX_RUNNING_TEAMMATES)
}

pub(crate) fn set_slots(parent_id: &str, limit: usize) {
    let mut map = slot_limits();
    if limit == MAX_RUNNING_TEAMMATES {
        map.remove(parent_id);
    } else {
        map.insert(parent_id.into(), limit.max(1));
    }
}

pub(crate) fn remember_member(parent_id: &str, child_id: &str, name: &str, cancel: Arc<AtomicBool>) {
    let Ok(mut map) = running_members().lock() else {
        return;
    };
    let rows = map.entry(parent_id.to_string()).or_default();
    if let Some(row) = rows.iter_mut().find(|row| row.child_id == child_id) {
        row.name = name.to_string();
        row.cancel = cancel;
        return;
    }
    rows.push(RunningMember {
        child_id: child_id.to_string(),
        name: name.to_string(),
        cancel,
        queued: false,
        parked: false,
    });
}

fn working_count(rows: &[RunningMember]) -> usize {
    rows.iter().filter(|row| !row.queued && !row.cancel.load(Ordering::Relaxed)).count()
}

/// Hold a place for a member, in line when every slot is taken. True when it waits.
pub(crate) fn enlist_member(parent_id: &str, child_id: &str, name: &str, cancel: Arc<AtomicBool>) -> bool {
    let Ok(mut map) = running_members().lock() else {
        return false;
    };
    let rows = map.entry(parent_id.to_string()).or_default();
    rows.retain(|row| row.child_id != child_id);
    let queued = working_count(rows) >= slots(parent_id);
    rows.push(RunningMember { child_id: child_id.to_string(), name: name.to_string(), cancel, queued, parked: false });
    queued
}

/// Count a member that waits for other work as live, so it can be stopped.
pub(crate) fn park_member(parent_id: &str, child_id: &str, name: &str) {
    let Ok(mut map) = running_members().lock() else {
        return;
    };
    let rows = map.entry(parent_id.to_string()).or_default();
    rows.retain(|row| row.child_id != child_id);
    rows.push(RunningMember { child_id: child_id.to_string(), name: name.to_string(), cancel: Arc::default(), queued: true, parked: true });
}

/// Some(stopped) while this member is parked.
pub(crate) fn parked(parent_id: &str, child_id: &str) -> Option<bool> {
    let map = running_members().lock().ok()?;
    map.get(parent_id)?.iter().find(|row| row.child_id == child_id && row.parked).map(|row| row.cancel.load(Ordering::Relaxed))
}

pub(crate) fn is_queued(parent_id: &str, child_id: &str) -> bool {
    let Ok(map) = running_members().lock() else {
        return false;
    };
    map.get(parent_id).into_iter().flatten().any(|row| row.child_id == child_id && row.queued)
}

/// Take a free slot when this member is first in line.
pub(crate) fn take_slot(parent_id: &str, child_id: &str) -> bool {
    let Ok(mut map) = running_members().lock() else {
        return true;
    };
    let Some(rows) = map.get_mut(parent_id) else {
        return true;
    };
    if !rows.iter().any(|row| row.child_id == child_id && row.queued) {
        return true;
    }
    if working_count(rows) >= slots(parent_id) {
        return false;
    }
    match rows.iter_mut().find(|row| row.queued && !row.parked && !row.cancel.load(Ordering::Relaxed)) {
        Some(row) if row.child_id == child_id => {
            row.queued = false;
            true
        }
        _ => false,
    }
}

/// True while this member's thread is alive, even after it was told to stop.
pub(crate) fn member_held(parent_id: &str, child_id: &str) -> bool {
    running_members()
        .lock()
        .is_ok_and(|map| map.get(parent_id).into_iter().flatten().any(|row| row.child_id == child_id))
}

pub(crate) fn forget_member(parent_id: &str, child_id: &str) {
    let Ok(mut map) = running_members().lock() else {
        return;
    };
    if let Some(rows) = map.get_mut(parent_id) {
        rows.retain(|row| row.child_id != child_id);
    }
}

/// Members of this captain that are running and have not been told to stop.
pub(crate) fn active_members(parent_id: &str) -> Vec<String> {
    let Ok(map) = running_members().lock() else {
        return Vec::new();
    };
    map.get(parent_id)
        .into_iter()
        .flatten()
        .filter(|row| !row.cancel.load(Ordering::Relaxed))
        .map(|row| row.child_id.clone())
        .collect()
}

/// Stop every member still working for this captain. Safe when none are.
pub fn stop_members(parent_id: &str) {
    let Ok(map) = running_members().lock() else {
        return;
    };
    if let Some(rows) = map.get(parent_id) {
        for row in rows {
            row.cancel.store(true, Ordering::Relaxed);
        }
    }
}

pub fn stop_member_named(parent_id: &str, name_or_id: &str) -> String {
    let wanted = name_or_id.trim();
    if wanted.is_empty() {
        return "Error: name is required".into();
    }
    let Ok(map) = running_members().lock() else {
        return "Error: members are busy".into();
    };
    let Some(rows) = map.get(parent_id) else {
        return "No member is running.".into();
    };
    let mut stopped = Vec::new();
    for row in rows {
        if row.child_id == wanted || row.name.eq_ignore_ascii_case(wanted) {
            row.cancel.store(true, Ordering::Relaxed);
            stopped.push(row.name.clone());
        }
    }
    if stopped.is_empty() {
        format!("No running member named {wanted}.")
    } else {
        format!("Stopping {}.", stopped.join(", "))
    }
}

thread_local! {
    static CHANNEL_HOOK: RefCell<Option<Box<dyn FnMut()>>> = const { RefCell::new(None) };
}

/// Run `body` while member posts call `hook`. The hook is cleared when `body` returns.
struct ClearChannelHook;

impl Drop for ClearChannelHook {
    fn drop(&mut self) {
        CHANNEL_HOOK.with(|slot| *slot.borrow_mut() = None);
    }
}

pub fn with_channel_hook(
    hook: impl FnMut() + 'static,
    body: impl FnOnce() -> Result<String>,
) -> Result<String> {
    CHANNEL_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    let _clear = ClearChannelHook;
    body()
}

fn notify_channel() {
    CHANNEL_HOOK.with(|slot| {
        if let Some(hook) = slot.borrow_mut().as_mut() {
            hook();
        }
    });
}

/// Keep teammate posts that landed on disk while a captain turn still held an older copy.
pub fn keep_member_posts(memory: &mut Vec<Value>, disk: &[Value]) {
    let common = memory
        .iter()
        .zip(disk.iter())
        .take_while(|(left, right)| same_channel_row(left, right))
        .count();
    if common == 0 {
        return;
    }
    let posts: Vec<Value> = disk[common..]
        .iter()
        .filter(|row| row.get("author_kind").and_then(Value::as_str) == Some("teammate"))
        .cloned()
        .collect();
    if posts.is_empty() {
        return;
    }
    let tail = memory[common..].to_vec();
    memory.truncate(common);
    for row in posts {
        if !memory[common..]
            .iter()
            .any(|have| same_channel_row(have, &row))
        {
            memory.push(row);
        }
    }
    for row in tail {
        if !memory[common..]
            .iter()
            .any(|have| same_channel_row(have, &row))
        {
            memory.push(row);
        }
    }
}

/// Stored rows gain empty author fields. A turn's copy often omits them.
pub(crate) fn same_channel_row(left: &Value, right: &Value) -> bool {
    if left == right {
        return true;
    }
    [
        "role",
        "content",
        "tool_call_id",
        "author_kind",
        "author_name",
        "author_id",
    ]
    .into_iter()
    .all(|key| match (left.get(key), right.get(key)) {
        (Some(a), Some(b)) => a == b,
        (None, Some(Value::String(text))) | (Some(Value::String(text)), None) => text.is_empty(),
        (None, None) => true,
        _ => false,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssignArgs {
    pub role: String,
    pub task: String,
    pub name: String,
    /// Check level. Empty when the captain left it out.
    pub verify: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AskUserArgs {
    pub question: String,
    pub options: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Early {
    Text(String),
    Pause {
        question: String,
        options: Vec<String>,
    },
    /// The child exists. The caller runs it and posts into the captain channel.
    Assigned(Conversation),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Started {
    Conversation(Conversation),
    Busy,
}

pub fn captain_tool_allowed(name: &str) -> bool {
    matches!(
        name,
        "read_file"
            | "list_dir"
            | "grep"
            | "glob"
            | "web_search"
            | "load_skill"
            | "run_command"
            | "assign"
            | "ask_user"
            | "stop_member"
    )
}

pub fn teammate_tool_allowed(role: &str, name: &str) -> bool {
    if name == "assign" || name == "ask_user" || name == "stop_member" {
        return false;
    }
    if matches!(
        name,
        "spawn_subagent" | "todo_write" | "enter_plan_mode" | "exit_plan_mode"
    ) {
        return false;
    }
    if role == "builder" {
        return true;
    }
    if role == "tester" {
        return !matches!(name, "write_file" | "edit_file" | "git_commit");
    }
    if role == "scout" || role == "reviewer" {
        return !matches!(
            name,
            "write_file" | "edit_file" | "run_command" | "git_commit" | "request_credential" | "run_interactive"
        );
    }
    false
}

/// Roles that run shell commands.
pub fn runs_shell(role: &str) -> bool {
    matches!(role, "builder" | "tester")
}

pub fn question_message(question: &str) -> Value {
    json!({
        "role": "assistant",
        "content": question,
        "author_kind": "captain",
        "author_name": "Captain",
        "author_id": "",
        "finishedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    })
}

/// Result for calls that came after `ask_user` in the same round.
pub const SKIPPED_FOR_ASK: &str =
    "Skipped: waiting for the user's answer. Call this again afterwards if it is still needed.";

/// The id of an `ask_user` call that has no tool result yet.
/// A turn pauses on the first valid question of a round, so that one counts.
pub fn pending_ask_id(messages: &[Value]) -> Option<String> {
    let mut open: Vec<(usize, String)> = Vec::new();
    for (at, message) in messages.iter().enumerate() {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "assistant" {
            if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    if call.get("name").and_then(Value::as_str) != Some("ask_user") {
                        continue;
                    }
                    let arguments = call.get("arguments").and_then(Value::as_str).unwrap_or("");
                    if parse_ask_user(arguments).is_err() {
                        continue;
                    }
                    if let Some(id) = call.get("id").and_then(Value::as_str) {
                        if !id.is_empty() {
                            open.push((at, id.to_string()));
                        }
                    }
                }
            }
        }
        if role == "tool" {
            if let Some(id) = message.get("tool_call_id").and_then(Value::as_str) {
                open.retain(|(_, item)| item != id);
            }
        }
    }
    let latest = open.last()?.0;
    open.into_iter().find(|(at, _)| *at == latest).map(|(_, id)| id)
}

/// Store the user's answer and fill the paused `ask_user` tool result.
/// Returns false when the captain is not waiting on a question.
pub fn settle_ask(messages: &mut Vec<Value>, prompt: &str) -> bool {
    let Some(call_id) = pending_ask_id(messages) else {
        return false;
    };
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return false;
    }
    // A member may post between the saved answer and the start of this turn.
    let last_is_answer = messages
        .iter()
        .rposition(|message| message.get("author_kind").and_then(Value::as_str) != Some("teammate"))
        .filter(|&at| {
            let last = &messages[at];
            last.get("role").and_then(Value::as_str) == Some("user")
                && last.get("content").and_then(Value::as_str).unwrap_or("").trim() == prompt
        });
    if let Some(at) = last_is_answer {
        if let Some(last) = messages.get_mut(at) {
            if last
                .get("author_kind")
                .and_then(Value::as_str)
                .unwrap_or("")
                .is_empty()
            {
                last["author_kind"] = json!("user");
                last["author_name"] = json!("");
                last["author_id"] = json!("");
            }
        }
    } else {
        messages.push(json!({
            "role": "user",
            "content": prompt,
            "author_kind": "user",
            "author_name": "",
            "author_id": "",
        }));
    }
    messages.push(json!({
        "role": "tool",
        "tool_call_id": call_id,
        "content": prompt,
    }));
    // Older transcripts left later questions of the same round open.
    while let Some(stale) = pending_ask_id(messages) {
        messages.push(json!({ "role": "tool", "tool_call_id": stale, "content": SKIPPED_FOR_ASK }));
    }
    true
}

/// `None` means the normal workspace dispatch should run.
pub fn intercept(
    service: &ProjectService,
    conversation: &Conversation,
    name: &str,
    arguments: &str,
) -> Result<Option<Early>> {
    if conversation.kind == "captain" {
        // A live turn already checked this call against the wider list.
        if name == "message_member" {
            if let Some(scope) = crate::captain_runtime::active(&conversation.id) {
                return Ok(Some(scope.message_member(arguments)));
            }
        }
        if (crate::captain_runtime::scoped(&conversation.id) || captain_tool_allowed(name))
            && name != "assign"
            && name != "ask_user"
            && name != "stop_member"
        {
            return Ok(None);
        }
        return Ok(Some(captain_early(
            service,
            &conversation.id,
            name,
            arguments,
        )?));
    }
    if conversation.kind == "teammate" {
        let role = teammate_role(conversation);
        if teammate_tool_allowed(&role, name) {
            return Ok(None);
        }
        return Ok(Some(Early::Text(format!(
            "Error: {name} is not available to this teammate."
        ))));
    }
    Ok(None)
}

fn captain_early(
    service: &ProjectService,
    parent_id: &str,
    name: &str,
    arguments: &str,
) -> Result<Early> {
    if name == "assign" {
        return match parse_assign(arguments) {
            Ok(args) => {
                match start_checked(service, parent_id, &args.role, &args.task, &args.name, &args.verify)? {
                    Started::Busy => Ok(Early::Text("busy".into())),
                    Started::Conversation(mut child) => {
                        if let Some(scope) = crate::captain_runtime::active(parent_id) {
                            scope.assigned(&mut child, &parse_args(arguments))?;
                        }
                        Ok(Early::Assigned(child))
                    }
                }
            }
            Err(error) => Ok(Early::Text(format!("Error: {error}"))),
        };
    }
    if name == "stop_member" {
        let who = parse_args(arguments)
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        return Ok(Early::Text(stop_member_named(parent_id, &who)));
    }
    if name == "ask_user" {
        return match parse_ask_user(arguments) {
            Ok(args) => Ok(Early::Pause {
                question: args.question,
                options: args.options,
            }),
            Err(error) => Ok(Early::Text(format!("Error: {error}"))),
        };
    }
    Ok(Early::Text(format!(
        "Error: {name} is not available to the captain."
    )))
}

pub fn parse_assign(raw: &str) -> std::result::Result<AssignArgs, String> {
    let args = parse_args(raw);
    let role = args.get("role").and_then(Value::as_str).unwrap_or("");
    if !matches!(role, "scout" | "builder" | "tester" | "reviewer") {
        return Err("role must be scout, builder, tester, or reviewer".into());
    }
    let verify = parse_verify(&args)?;
    let task = args
        .get("task")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if task.is_empty() {
        return Err("task is required".into());
    }
    let custom = args
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let name = if custom.is_empty() {
        role_title(role).to_string()
    } else {
        custom
    };
    Ok(AssignArgs {
        role: role.to_string(),
        task,
        name,
        verify: if runs_shell(role) { verify } else { String::new() },
    })
}

pub(crate) const VERIFY_LEVELS: [&str; 3] = ["none", "light", "full"];

/// The optional `verify` argument. Empty when left out.
pub(crate) fn parse_verify(args: &Value) -> std::result::Result<String, String> {
    let level = match args.get("verify") {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(Value::String(text)) => text.trim().to_lowercase(),
        Some(_) => "?".into(),
    };
    if level.is_empty() || VERIFY_LEVELS.contains(&level.as_str()) {
        Ok(level)
    } else {
        Err("verify must be none, light, or full".into())
    }
}

pub fn parse_ask_user(raw: &str) -> std::result::Result<AskUserArgs, String> {
    let args = parse_args(raw);
    let question = args
        .get("question")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if question.is_empty() {
        return Err("question is required".into());
    }
    let options = match args.get("options") {
        Some(Value::Array(rows)) => rows
            .iter()
            .map(|row| match row {
                Value::String(text) => text.trim().to_string(),
                Value::Object(map) => ["label", "text", "title", "value"]
                    .iter()
                    .find_map(|key| map.get(*key).and_then(Value::as_str))
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                other => other.to_string(),
            })
            .filter(|text| !text.is_empty())
            .collect(),
        _ => Vec::new(),
    };
    Ok(AskUserArgs { question, options })
}

pub fn start_teammate(
    service: &ProjectService,
    parent_id: &str,
    role: &str,
    task: &str,
    name: &str,
) -> Result<Started> {
    start_checked(service, parent_id, role, task, name, "")
}

pub(crate) fn start_teammate_checked(service: &ProjectService, parent_id: &str, args: &AssignArgs) -> Result<Started> {
    start_checked(service, parent_id, &args.role, &args.task, &args.name, &args.verify)
}

fn start_checked(
    service: &ProjectService,
    parent_id: &str,
    role: &str,
    task: &str,
    name: &str,
    verify: &str,
) -> Result<Started> {
    let live_permission = crate::captain_runtime::permission_of(parent_id);
    // Rows left open by a closed app hold no slot in a live turn.
    let full = if live_permission.is_some() {
        let limit = slots(parent_id) + if crate::captain_runtime::queues(&parent_id) { MAX_QUEUED_TEAMMATES } else { 0 };
        active_members(parent_id).len() >= limit
    } else {
        running_teammates(service, parent_id)? >= MAX_RUNNING_TEAMMATES
    };
    if full {
        return Ok(Started::Busy);
    }
    let parent = service.get_conversation(parent_id).ok();
    let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let conversation = Conversation {
        id: uuid::Uuid::new_v4().to_string(),
        title: name.to_string(),
        created_at: stamp.clone(),
        updated_at: stamp,
        kind: "teammate".into(),
        messages: vec![json!({
            "role": "user",
            "content": task,
            "author_kind": "captain",
            "author_name": "Captain",
            "author_id": "",
        })],
        context_usage: None,
        compaction: None,
        journey_id: parent.as_ref().and_then(|row| row.journey_id.clone()),
        sort_order: 0,
        effort: parent.as_ref().and_then(|row| row.effort.clone()),
        model: parent.as_ref().and_then(|row| row.model.clone()),
        models_used: Vec::new(),
        context_window: parent.as_ref().and_then(|row| row.context_window),
        permission: live_permission.or_else(|| parent.as_ref().and_then(|row| row.permission.clone())),
        archived: false,
        instructions: member_instructions(role, verify),
        parent_id: Some(parent_id.to_string()),
        provider_account: parent.as_ref().and_then(|row| row.provider_account.clone()),
    };
    service.save_conversation(&conversation)?;
    Ok(Started::Conversation(conversation))
}

pub fn running_teammates(service: &ProjectService, parent_id: &str) -> Result<usize> {
    let mut count = 0;
    for row in service.list_conversations()? {
        if row.kind != "teammate" || row.parent_id.as_deref() != Some(parent_id) {
            continue;
        }
        let child = service.get_conversation(&row.id)?;
        if teammate_is_running(&child) {
            count += 1;
        }
    }
    Ok(count)
}

pub fn teammate_is_running(conversation: &Conversation) -> bool {
    !current_run(&conversation.messages).iter().any(is_final_assistant)
}

/// The closing reply of the member's latest stretch of work.
pub(crate) fn closing(messages: &[Value]) -> Option<&str> {
    current_run(messages).iter().rev().find(|row| is_final_assistant(row))?.get("content")?.as_str().map(str::trim)
}

/// Rows since the member was last given something to do.
pub(crate) fn current_run(messages: &[Value]) -> &[Value] {
    let from = messages
        .iter()
        .rposition(|row| row.get("role").and_then(Value::as_str) == Some("user"))
        .unwrap_or(0);
    &messages[from..]
}

/// A later message to a member. An empty `author` is the user.
pub(crate) fn steer_message(author: &str, text: &str) -> Value {
    json!({
        "role": "user",
        "content": text,
        "author_kind": if author.is_empty() { STEER_USER } else { STEER },
        "author_name": author,
        "author_id": "",
        "finishedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    })
}

pub(crate) const STEER: &str = "steer";
pub(crate) const STEER_USER: &str = "steer_user";

/// Give a finished member more to do. The caller then runs it again.
pub(crate) fn reopen_teammate(
    service: &ProjectService,
    mut child: Conversation,
    author: &str,
    text: &str,
    permission: &str,
) -> Result<Conversation> {
    // A crash can leave calls without results, which providers refuse.
    let answered: std::collections::HashSet<String> = child
        .messages
        .iter()
        .filter_map(|row| row.get("tool_call_id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut closed = Vec::with_capacity(child.messages.len() + 1);
    for row in child.messages.drain(..) {
        let missing: Vec<String> = row
            .get("tool_calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|call| call.get("id").and_then(Value::as_str))
            .filter(|id| !id.is_empty() && !answered.contains(*id))
            .map(str::to_string)
            .collect();
        closed.push(row);
        for id in missing {
            closed.push(json!({ "role": "tool", "tool_call_id": id, "content": "Error: the command did not finish." }));
        }
    }
    child.messages = closed;
    child.messages.push(steer_message(author, text));
    child.permission = Some(permission.to_string());
    child.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    service.save_conversation(&child)?;
    Ok(child)
}

/// This captain's members, newest first.
pub(crate) fn team(service: &ProjectService, parent_id: &str) -> Vec<crate::store::ConversationSummary> {
    let mut rows: Vec<_> = service
        .list_conversations()
        .unwrap_or_default()
        .into_iter()
        .filter(|row| row.kind == "teammate" && row.parent_id.as_deref() == Some(parent_id))
        .collect();
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(b.created_at.cmp(&a.created_at)));
    rows
}

pub fn teammate_role(conversation: &Conversation) -> String {
    conversation
        .instructions
        .strip_prefix("role:")
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

fn member_instructions(role: &str, verify: &str) -> String {
    if verify.is_empty() {
        format!("role:{role}")
    } else {
        format!("role:{role}\nverify:{verify}")
    }
}

/// The check level stored with a member. Empty when none was set.
pub(crate) fn teammate_verify(conversation: &Conversation) -> &str {
    conversation
        .instructions
        .lines()
        .skip(1)
        .find_map(|line| line.strip_prefix("verify:"))
        .map(str::trim)
        .filter(|level| VERIFY_LEVELS.contains(level))
        .unwrap_or("")
}

/// The caller saves the conversation.
pub(crate) fn set_verify(conversation: &mut Conversation, verify: &str) {
    let role = teammate_role(conversation);
    if !verify.is_empty() && runs_shell(&role) {
        let rest: String = conversation.instructions.lines().skip(1).filter(|l| !l.starts_with("verify:")).map(|l| format!("\n{l}")).collect();
        conversation.instructions = member_instructions(&role, verify) + &rest;
    }
}

/// Whether a member carries the mark `flag`.
pub(crate) fn marked(conversation: &Conversation, flag: &str) -> bool {
    conversation.instructions.lines().skip(1).any(|line| line.trim() == flag)
}

/// The caller saves the conversation.
pub(crate) fn mark(conversation: &mut Conversation, flag: &str, on: bool) {
    let mut lines: Vec<&str> = conversation.instructions.lines().enumerate().filter(|(i, l)| *i == 0 || l.trim() != flag).map(|(_, l)| l).collect();
    if on {
        lines.push(flag);
    }
    conversation.instructions = lines.join("\n");
}

fn is_final_assistant(message: &Value) -> bool {
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return false;
    }
    let text = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if text.is_empty() {
        return false;
    }
    match message.get("tool_calls") {
        None | Some(Value::Null) => true,
        Some(Value::Array(rows)) if rows.is_empty() => true,
        _ => false,
    }
}

fn role_title(role: &str) -> &str {
    match role {
        "builder" => "Builder",
        "tester" => "Tester",
        "reviewer" => "Reviewer",
        _ => "Scout",
    }
}

/// Enough for a full report. The member's own transcript keeps anything longer.
const POST_CHARS: usize = 8000;

/// Trim, collapse extra blank lines, and cap very long reports.
pub fn channel_post(text: &str) -> String {
    let lines: Vec<String> = text
        .replace("\r\n", "\n")
        .split('\n')
        .map(|line| line.trim_end().to_string())
        .collect();
    let mut collapsed = String::new();
    let mut newlines = 0;
    for ch in lines.join("\n").chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines <= 2 {
                collapsed.push('\n');
            }
        } else {
            newlines = 0;
            collapsed.push(ch);
        }
    }
    let text = collapsed.trim();
    if text.chars().count() <= POST_CHARS {
        return text.to_string();
    }
    let mut short: String = text.chars().take(POST_CHARS).collect();
    short.push_str("…\n\n(Cut short. Open this member for the full report.)");
    short
}

pub fn post_channel(
    service: &ProjectService,
    parent_id: &str,
    author_name: &str,
    author_id: &str,
    text: &str,
) -> Result<()> {
    let mut parent = service.get_conversation(parent_id)?;
    parent.messages.push(json!({
        "role": "assistant",
        "content": channel_post(text),
        "author_kind": "teammate",
        "author_name": author_name,
        "author_id": author_id,
        "finishedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    }));
    parent.updated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    service.save_conversation(&parent)?;
    notify_channel();
    Ok(())
}

pub(crate) type Complete<'a> =
    dyn FnMut(&[serde_json::Value], &mut dyn FnMut(&str)) -> Result<crate::model::Round> + 'a;

struct MemberDone {
    parent_id: String,
    child_id: String,
}

impl Drop for MemberDone {
    fn drop(&mut self) {
        forget_member(&self.parent_id, &self.child_id);
    }
}

/// Run one teammate. The parent channel gets a start post, a shell post if a command waits, then the short result.
pub fn drive_teammate_with(
    service: &ProjectService,
    workspace: &dyn crate::tools::Workspace,
    child_id: &str,
    complete: &mut Complete<'_>,
    ask: Option<Arc<dyn Fn(&str, &str) -> bool + Send + Sync>>,
    cancel: Option<Arc<AtomicBool>>,
) -> Result<String> {
    drive_teammate_extra(service, workspace, child_id, complete, ask, cancel, None)
}

pub(crate) type ExtraHook =
    Arc<dyn Fn(&str, &str, &str) -> Option<crate::turn::ExtraOutput> + Send + Sync>;

pub(crate) fn drive_teammate_extra(
    service: &ProjectService,
    workspace: &dyn crate::tools::Workspace,
    child_id: &str,
    complete: &mut Complete<'_>,
    ask: Option<Arc<dyn Fn(&str, &str) -> bool + Send + Sync>>,
    cancel: Option<Arc<AtomicBool>>,
    extra: Option<ExtraHook>,
) -> Result<String> {
    let child = service.get_conversation(child_id)?;
    if child.kind != "teammate" {
        return Err(Error::Other("not a teammate".into()));
    }
    let Some(parent_id) = child.parent_id.clone() else {
        return Err(Error::Other("teammate has no captain".into()));
    };
    let task = current_run(&child.messages)
        .iter()
        .find(|message| message.get("role").and_then(Value::as_str) == Some("user"))
        .and_then(|message| message.get("content").and_then(Value::as_str))
        .unwrap_or("")
        .trim()
        .to_string();
    if task.is_empty() {
        return Err(Error::Other("teammate has no task".into()));
    }
    post_channel(service, &parent_id, &child.title, &child.id, "Working.")?;
    let name = child.title.clone();
    let id = child.id.clone();
    let parent_for_shell = parent_id.clone();
    let name_for_shell = name.clone();
    let id_for_shell = id.clone();
    let shell_service = ProjectService {
        project: service.project.clone(),
        store_dir: service.store_dir.clone(),
        data_dir: service.data_dir.clone(),
    };
    let wrapped_ask = Arc::new(move |command: &str, description: &str| {
        let _ = post_channel(
            &shell_service,
            &parent_for_shell,
            &name_for_shell,
            &id_for_shell,
            &format!("Needs approval: {command}"),
        );
        let allow = match &ask {
            Some(ask) => ask(command, description),
            None => false,
        };
        let outcome = if allow {
            format!("Approved: {command}")
        } else {
            format!("Denied: {command}")
        };
        let _ = post_channel(
            &shell_service,
            &parent_for_shell,
            &name_for_shell,
            &id_for_shell,
            &outcome,
        );
        allow
    }) as Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;
    if let Some(scope) = crate::captain_runtime::active(&id) {
        scope.hook(wrapped_ask.clone());
    }
    let cancel = cancel.unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    remember_member(&parent_id, &id, &name, cancel.clone());
    let _forget = MemberDone {
        parent_id: parent_id.clone(),
        child_id: id.clone(),
    };
    let permission = child
        .permission
        .clone()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "approve-all".into());
    let model = child.model.clone().unwrap_or_default();
    let effort = child.effort.clone().unwrap_or_default();
    let finished = crate::turn::run_live_turn_with(
        service,
        &crate::turn::TurnRequest {
            conversation_id: child.id.clone(),
            prompt: task,
            model,
            effort,
            permission,
            project: String::new(),
            context_window: child.context_window,
            service_tier: String::new(),
            models_used: Vec::new(),
            already_prompted: true,
        },
        workspace,
        complete,
        Some(wrapped_ask),
        extra,
        Some(cancel.clone()),
        |_| {},
        None,
    );
    let summary = match finished {
        _ if cancel.load(Ordering::Relaxed) => "Stopped.".to_string(),
        Ok(finished) => teammate_summary(&finished),
        Err(err) => format!("{}{err}", crate::turn::FAILURE_PREFIX),
    };
    // A member without a closing line would hold a team slot forever.
    close_teammate(service, &id, &summary)?;
    post_channel(service, &parent_id, &name, &id, &summary)?;
    Ok(summary)
}

/// Give an unfinished member a closing line so it no longer counts as running.
pub(crate) fn close_teammate(service: &ProjectService, id: &str, text: &str) -> Result<()> {
    let mut child = service.get_conversation(id)?;
    if teammate_is_running(&child) {
        child.messages.push(json!({ "role": "assistant", "content": text }));
        service.save_conversation(&child)?;
    }
    Ok(())
}

fn teammate_summary(conversation: &Conversation) -> String {
    for message in current_run(&conversation.messages).iter().rev() {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        if message
            .get("tool_calls")
            .and_then(Value::as_array)
            .is_some_and(|rows| !rows.is_empty())
        {
            continue;
        }
        let text = message
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if text.is_empty() {
            continue;
        }
        let posted = channel_post(text);
        if posted.is_empty() {
            break;
        }
        return posted;
    }
    "Done.".into()
}

fn parse_args(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use crate::tools::LocalWorkspace;
    use crate::turn::{run_live_turn_with, ModelStep, ScriptedModel, TurnRequest};
    use crate::TurnEvent;

    #[test]
    fn a_captain_save_keeps_a_member_post_the_turn_has_not_seen() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let mut parent = captain("cap");
        parent.messages = vec![json!({ "role": "user", "content": "Hi" })];
        service.save_conversation(&parent).unwrap();
        post_channel(&service, "cap", "Scout", "child-1", "Working.").unwrap();
        parent.messages.push(json!({
            "role": "assistant",
            "content": "On it",
            "author_kind": "captain",
            "author_name": "Captain",
            "author_id": "",
        }));
        service.save_conversation(&parent).unwrap();
        let saved = service.get_conversation("cap").unwrap();
        let texts: Vec<_> = saved
            .messages
            .iter()
            .map(|message| message["content"].as_str().unwrap_or("").to_string())
            .collect();
        assert_eq!(texts, ["Hi", "Working.", "On it"]);
    }

    fn open_service(root: &std::path::Path) -> ProjectService {
        let project = root.join("proj");
        std::fs::create_dir_all(&project).unwrap();
        ProjectService::open(&project, root.join("store")).unwrap()
    }

    fn captain(id: &str) -> Conversation {
        Conversation {
            id: id.into(),
            title: "Captain".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "captain".into(),
            messages: vec![],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 0,
            effort: None,
            model: None,
            models_used: Vec::new(),
            context_window: None,
            permission: Some("approve-all".into()),
            archived: false,
            instructions: String::new(),
            parent_id: None,
            provider_account: None,
        }
    }

    struct OneTool {
        name: String,
        arguments: String,
    }

    impl ScriptedModel for OneTool {
        fn steps(&self) -> Vec<ModelStep> {
            vec![ModelStep::Tool {
                id: "call-1".into(),
                name: self.name.clone(),
                arguments: self.arguments.clone(),
            }]
        }
    }

    #[test]
    fn captain_write_file_returns_an_error_and_does_not_touch_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let note = service.project.join("note.txt");
        std::fs::write(&note, "original\n").unwrap();
        service.save_conversation(&captain("cap")).unwrap();
        let saved = service
            .submit_prompt(
                &TurnRequest {
                    conversation_id: "cap".into(),
                    prompt: "change the note".into(),
                    model: String::new(),
                    effort: String::new(),
                    permission: "approve-all".into(),
                    project: String::new(),
                    context_window: None,
                    service_tier: String::new(),
                    models_used: Vec::new(),
                    already_prompted: false,
                },
                &OneTool {
                    name: "write_file".into(),
                    arguments: r#"{"path":"note.txt","contents":"changed"}"#.into(),
                },
            )
            .unwrap();
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "original\n");
        let tool = saved
            .messages
            .iter()
            .find(|message| message["role"] == "tool")
            .unwrap();
        let text = tool["content"].as_str().unwrap();
        assert!(text.contains("Error"), "{text}");
        assert!(text.contains("write_file"), "{text}");
    }

    #[test]
    fn captain_run_command_runs_in_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        service.save_conversation(&captain("cap")).unwrap();
        let saved = service
            .submit_prompt(
                &TurnRequest {
                    conversation_id: "cap".into(),
                    prompt: "start the dev server".into(),
                    model: String::new(),
                    effort: String::new(),
                    permission: "approve-all".into(),
                    project: String::new(),
                    context_window: None,
                    service_tier: String::new(),
                    models_used: Vec::new(),
                    already_prompted: false,
                },
                &OneTool {
                    name: "run_command".into(),
                    arguments: r#"{"command":"echo hello","description":"Say hello"}"#.into(),
                },
            )
            .unwrap();
        let tool = saved
            .messages
            .iter()
            .find(|message| message["role"] == "tool")
            .unwrap();
        let text = tool["content"].as_str().unwrap();
        assert!(text.contains("hello"), "{text}");
        assert!(!text.contains("not available"), "{text}");
    }

    #[test]
    fn assign_reads_the_check_level() {
        let parse = |extra: Value| {
            let mut args = json!({ "role": "builder", "task": "Build" });
            if !extra.is_null() {
                args["verify"] = extra;
            }
            parse_assign(&args.to_string())
        };
        assert_eq!(parse(Value::Null).unwrap().verify, "");
        assert_eq!(parse(json!("")).unwrap().verify, "");
        for level in VERIFY_LEVELS {
            assert_eq!(parse(json!(level)).unwrap().verify, level);
        }
        assert!(parse(json!("max")).unwrap_err().contains("verify must be"));
        assert!(parse(json!(true)).is_err());
        let scout = parse_assign(r#"{"role":"scout","task":"Look","verify":"full"}"#).unwrap();
        assert_eq!(scout.verify, "");

        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        service.save_conversation(&captain("cap")).unwrap();
        let Some(Early::Assigned(child)) = intercept(&service, &captain("cap"), "assign", r#"{"role":"builder","task":"Build","verify":"light"}"#).unwrap() else {
            panic!("not assigned");
        };
        let saved = service.get_conversation(&child.id).unwrap();
        assert_eq!((teammate_role(&saved).as_str(), teammate_verify(&saved)), ("builder", "light"));
    }

    #[test]
    fn a_tester_runs_commands_but_does_not_edit() {
        assert_eq!(parse_assign(r#"{"role":"tester","task":"Test"}"#).unwrap().name, "Tester");
        for name in ["run_command", "browser_screenshot", "read_file", "git_diff", "request_credential", "run_interactive"] {
            assert!(teammate_tool_allowed("tester", name), "{name}");
        }
        for name in ["write_file", "edit_file", "git_commit", "assign", "spawn_subagent"] {
            assert!(!teammate_tool_allowed("tester", name), "{name}");
        }
    }

    #[test]
    fn assign_scout_creates_one_child_per_call() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let first = start_teammate(&service, "cap", "scout", "Find the map", "Scout").unwrap();
        let Started::Conversation(first) = first else {
            panic!("first assign should start");
        };
        assert_eq!(first.kind, "teammate");
        assert_eq!(first.parent_id.as_deref(), Some("cap"));
        assert_eq!(first.instructions, "role:scout");
        let second = start_teammate(&service, "cap", "scout", "Find the tests", "Scout").unwrap();
        let Started::Conversation(second) = second else {
            panic!("second assign should start");
        };
        assert_ne!(first.id, second.id);
        let mates: Vec<_> = service
            .list_conversations()
            .unwrap()
            .into_iter()
            .filter(|row| row.kind == "teammate" && row.parent_id.as_deref() == Some("cap"))
            .collect();
        assert_eq!(mates.len(), 2);
    }

    #[test]
    fn a_third_running_assign_is_busy_and_creates_nothing() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        start_teammate(&service, "cap", "scout", "one", "Scout").unwrap();
        start_teammate(&service, "cap", "builder", "two", "Builder").unwrap();
        let third = start_teammate(&service, "cap", "reviewer", "three", "Reviewer").unwrap();
        assert_eq!(third, Started::Busy);
        let mates: Vec<_> = service
            .list_conversations()
            .unwrap()
            .into_iter()
            .filter(|row| row.kind == "teammate")
            .collect();
        assert_eq!(mates.len(), 2);
    }

    #[test]
    fn ask_user_stops_before_the_captain_turn_is_done() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        service.save_conversation(&captain("cap")).unwrap();
        let workspace = LocalWorkspace {
            root: service.project.clone(),
        };
        let mut calls = 0;
        let mut events = Vec::new();
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "cap".into(),
                prompt: "where should this save?".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: None,
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &workspace,
            &mut |_messages, _on_delta: &mut dyn FnMut(&str)| {
                calls += 1;
                Ok(crate::model::Round {
                    text: String::new(),
                    tool_calls: vec![crate::model::ToolCall {
                        id: "ask-1".into(),
                        name: "ask_user".into(),
                        arguments:
                            r#"{"question":"Local or project?","options":["Local","Project"]}"#
                                .into(),
                    }],
                    error: None,
                    usage: None,
                    reasoning: String::new(),
                    reasoning_items: Vec::new(),
                    thinking: Vec::new(),
                    content_blocks: Vec::new(),
                })
            },
            None,
            None,
            None,
            |event| events.push(event),
            None,
        )
        .unwrap();
        assert_eq!(calls, 1);
        assert!(events.iter().any(|event| matches!(
            event,
            TurnEvent::NeedsUser { question, options }
                if question == "Local or project?" && options == &["Local".to_string(), "Project".to_string()]
        )));
        assert!(!events
            .iter()
            .any(|event| matches!(event, TurnEvent::Done(_))));
        assert!(saved.messages.iter().any(|message| {
            message["content"] == "Local or project?" && message["author_kind"] == "captain"
        }));
        assert!(!saved
            .messages
            .iter()
            .any(|message| message["role"] == "tool"));
    }

    #[test]
    fn a_scout_command_fails_inside_the_service() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let Started::Conversation(scout) =
            start_teammate(&service, "cap", "scout", "look around", "Scout").unwrap()
        else {
            panic!("scout should start");
        };
        let saved = service
            .submit_prompt(
                &TurnRequest {
                    conversation_id: scout.id.clone(),
                    prompt: "run it".into(),
                    model: String::new(),
                    effort: String::new(),
                    permission: "approve-all".into(),
                    project: String::new(),
                    context_window: None,
                    service_tier: String::new(),
                    models_used: Vec::new(),
                    already_prompted: false,
                },
                &OneTool {
                    name: "run_command".into(),
                    arguments: r#"{"command":"touch poked.txt","description":"poke"}"#.into(),
                },
            )
            .unwrap();
        assert!(!service.project.join("poked.txt").exists());
        let tool = saved
            .messages
            .iter()
            .find(|message| message["role"] == "tool")
            .unwrap();
        let text = tool["content"].as_str().unwrap();
        assert!(text.contains("Error"), "{text}");
        assert!(text.contains("run_command"), "{text}");
    }

    fn text_round(text: &str) -> crate::model::Round {
        crate::model::Round {
            text: text.into(),
            tool_calls: Vec::new(),
            error: None,
            usage: None,
            reasoning: String::new(),
            reasoning_items: Vec::new(),
            thinking: Vec::new(),
            content_blocks: Vec::new(),
        }
    }

    #[test]
    fn a_finished_teammate_posts_its_summary_on_the_captain() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        service.save_conversation(&captain("cap")).unwrap();
        let Started::Conversation(child) =
            start_teammate(&service, "cap", "scout", "Find the map", "Scout").unwrap()
        else {
            panic!("scout should start");
        };
        let workspace = LocalWorkspace {
            root: service.project.clone(),
        };
        let summary = drive_teammate_with(
            &service,
            &workspace,
            &child.id,
            &mut |_messages, _delta| Ok(text_round("Done the map")),
            None,
            None,
        )
        .unwrap();
        assert_eq!(summary, "Done the map");
        let parent = service.get_conversation("cap").unwrap();
        let posts: Vec<_> = parent
            .messages
            .iter()
            .filter(|message| message["author_kind"] == "teammate")
            .collect();
        assert_eq!(posts.len(), 2);
        assert_eq!(posts[0]["content"], "Working.");
        assert_eq!(posts[0]["author_id"], child.id);
        assert_eq!(posts[1]["content"], "Done the map");
        assert_eq!(posts[1]["author_id"], child.id);
        assert_eq!(posts[1]["author_name"], "Scout");
        let stored = service.get_conversation(&child.id).unwrap();
        assert!(stored.messages.iter().any(|message| {
            message["role"] == "assistant" && message["content"] == "Done the map"
        }));
    }

    #[test]
    fn a_shell_wait_is_posted_before_the_teammate_continues() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let mut parent = captain("cap");
        parent.permission = Some("ask".into());
        service.save_conversation(&parent).unwrap();
        let Started::Conversation(child) =
            start_teammate(&service, "cap", "builder", "Run the tests", "Builder").unwrap()
        else {
            panic!("builder should start");
        };
        let child_id = child.id.clone();
        let ask_service = ProjectService {
            project: service.project.clone(),
            store_dir: service.store_dir.clone(),
            data_dir: service.data_dir.clone(),
        };
        let ask = Arc::new(move |command: &str, _description: &str| {
            let row = ask_service.get_conversation("cap").unwrap();
            assert!(
                row.messages.iter().any(|message| {
                    message["author_id"] == child_id
                        && message["content"].as_str().unwrap_or("").contains(command)
                }),
                "channel should already show the command"
            );
            true
        });
        let workspace = LocalWorkspace {
            root: service.project.clone(),
        };
        let mut calls = 0;
        let summary = drive_teammate_with(
            &service,
            &workspace,
            &child.id,
            &mut |_messages, _delta| {
                calls += 1;
                if calls == 1 {
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: vec![crate::model::ToolCall {
                            id: "sh".into(),
                            name: "run_command".into(),
                            arguments: r#"{"command":"echo ran","description":"Run tests"}"#.into(),
                        }],
                        error: None,
                        usage: None,
                        reasoning: String::new(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                Ok(text_round("Done the map"))
            },
            Some(ask),
            None,
        )
        .unwrap();
        assert_eq!(summary, "Done the map");
        let row = service.get_conversation("cap").unwrap();
        let posts: Vec<_> = row
            .messages
            .iter()
            .filter(|message| message["author_kind"] == "teammate")
            .map(|message| message["content"].as_str().unwrap_or("").to_string())
            .collect();
        assert_eq!(posts[0], "Working.");
        assert!(
            posts.iter().any(|post| post.contains("echo ran")),
            "{posts:?}"
        );
        assert!(
            posts.iter().any(|post| post.starts_with("Approved:")),
            "{posts:?}"
        );
        assert_eq!(posts.last().map(String::as_str), Some("Done the map"));
    }

    #[test]
    fn a_denied_command_posts_the_outcome_and_finishes_the_teammate() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let mut parent = captain("cap");
        parent.permission = Some("ask".into());
        service.save_conversation(&parent).unwrap();
        let Started::Conversation(child) =
            start_teammate(&service, "cap", "builder", "Run the tests", "Builder").unwrap()
        else {
            panic!("builder should start");
        };
        let workspace = LocalWorkspace {
            root: service.project.clone(),
        };
        let mut calls = 0;
        drive_teammate_with(
            &service,
            &workspace,
            &child.id,
            &mut |_messages, _delta| {
                calls += 1;
                if calls == 1 {
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: vec![crate::model::ToolCall {
                            id: "sh".into(),
                            name: "run_command".into(),
                            arguments: r#"{"command":"echo ran","description":"Run tests"}"#.into(),
                        }],
                        error: None,
                        usage: None,
                        reasoning: String::new(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                Ok(text_round("Stopped."))
            },
            Some(Arc::new(|_command, _description| false)),
            None,
        )
        .unwrap();
        let row = service.get_conversation("cap").unwrap();
        let posts: Vec<_> = row
            .messages
            .iter()
            .filter(|message| message["author_kind"] == "teammate")
            .map(|message| message["content"].as_str().unwrap_or("").to_string())
            .collect();
        assert!(
            posts.iter().any(|post| post == "Denied: echo ran"),
            "{posts:?}"
        );
        assert_eq!(posts.last().map(String::as_str), Some("Stopped."));
        let finished = service.get_conversation(&child.id).unwrap();
        assert!(!teammate_is_running(&finished));
    }

    #[test]
    fn a_user_answer_lets_the_captain_assign_again() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        let mut parent = captain("cap");
        parent.messages = vec![
            json!({"role":"user","content":"Build the map","author_kind":"user","author_name":"","author_id":""}),
        ];
        service.save_conversation(&parent).unwrap();
        let workspace = LocalWorkspace {
            root: service.project.clone(),
        };
        run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "cap".into(),
                prompt: "Build the map".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: true,
            },
            &workspace,
            &mut |_messages, _delta| {
                Ok(crate::model::Round {
                    text: String::new(),
                    tool_calls: vec![crate::model::ToolCall {
                        id: "ask-1".into(),
                        name: "ask_user".into(),
                        arguments:
                            r#"{"question":"Local or project?","options":["Local","Project"]}"#
                                .into(),
                    }],
                    error: None,
                    usage: None,
                    reasoning: String::new(),
                    reasoning_items: Vec::new(),
                    thinking: Vec::new(),
                    content_blocks: Vec::new(),
                })
            },
            None,
            None,
            None,
            |_| {},
            None,
        )
        .unwrap();
        run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "cap".into(),
                prompt: "Project".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &workspace,
            &mut |_messages, _delta| {
                static CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
                let call = CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if call == 0 {
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: vec![crate::model::ToolCall {
                            id: "asg".into(),
                            name: "assign".into(),
                            arguments: r#"{"role":"builder","task":"Add the map","name":"Builder"}"#.into(),
                        }],
                        error: None,
                        usage: None,
                        reasoning: String::new(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                Ok(text_round("Continuing."))
            },
            None,
            None,
            None,
            |_| {},
            None,
        )
        .unwrap();
        let row = service.get_conversation("cap").unwrap();
        assert!(row.messages.iter().any(|message| {
            message["role"] == "user"
                && message["content"] == "Project"
                && message["author_kind"] == "user"
        }));
        assert!(row
            .messages
            .iter()
            .any(|message| { message["role"] == "tool" && message["content"] == "Project" }));
        let mates = service
            .list_conversations()
            .unwrap()
            .into_iter()
            .filter(|item| item.kind == "teammate")
            .count();
        assert_eq!(mates, 1);
    }

    #[test]
    fn calls_after_a_question_are_closed_and_the_answer_reaches_the_model_in_order() {
        let root = tempfile::tempdir().unwrap();
        let service = open_service(root.path());
        service.save_conversation(&captain("cap")).unwrap();
        let workspace = LocalWorkspace { root: service.project.clone() };
        let request = |prompt: &str| -> TurnRequest {
            serde_json::from_value(json!({
                "conversation_id": "cap", "prompt": prompt, "model": "grok-4",
                "effort": "", "permission": "approve-all"
            }))
            .unwrap()
        };
        let call = |id: &str, name: &str, arguments: &str| crate::model::ToolCall {
            id: id.into(),
            name: name.into(),
            arguments: arguments.into(),
        };
        let saved = run_live_turn_with(
            &service,
            &request("save it"),
            &workspace,
            &mut |_, _| {
                let mut round = text_round("");
                round.tool_calls = vec![
                    call("ask-1", "ask_user", r#"{"question":"Where?"}"#),
                    call("ask-2", "ask_user", r#"{"question":"When?"}"#),
                    call("read-1", "read_file", r#"{"path":"a"}"#),
                ];
                Ok(round)
            },
            None, None, None, |_| {}, None,
        )
        .unwrap();
        assert_eq!(pending_ask_id(&saved.messages).as_deref(), Some("ask-1"));
        let closed: Vec<_> = saved.messages.iter().filter(|m| m["role"] == "tool").collect();
        assert_eq!(closed.len(), 2);
        assert!(closed.iter().all(|m| m["content"] == SKIPPED_FOR_ASK));

        let mut seen = Vec::new();
        run_live_turn_with(
            &service,
            &request("Here"),
            &workspace,
            &mut |messages, _| {
                seen = messages.to_vec();
                Ok(text_round("Saved."))
            },
            None, None, None, |_| {}, None,
        )
        .unwrap();
        let roles: Vec<_> = seen.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "assistant", "tool", "tool", "tool", "user"]);
        assert_eq!(seen[2]["tool_call_id"], "ask-1");
        assert_eq!(seen[2]["content"], "Here");
    }

    #[test]
    fn an_answer_is_stored_once_when_a_member_posted_after_it() {
        let mut rows = vec![
            json!({"role":"assistant","content":"","tool_calls":[
                {"id":"a","name":"ask_user","arguments":"{\"question\":\"One?\"}"},
                {"id":"b","name":"ask_user","arguments":"{\"question\":\"Two?\"}"}]}),
            question_message("One?"),
            json!({"role":"user","content":"Yes"}),
            json!({"role":"assistant","content":"Done.","author_kind":"teammate"}),
        ];
        assert_eq!(pending_ask_id(&rows).as_deref(), Some("a"));
        assert!(settle_ask(&mut rows, "Yes"));
        assert_eq!(rows.iter().filter(|m| m["role"] == "user").count(), 1);
        assert_eq!(rows[2]["author_kind"], "user");
    }
}
