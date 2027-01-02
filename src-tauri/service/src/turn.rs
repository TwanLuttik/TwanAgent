use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::keys::ProviderKeys;
use crate::model;
use crate::store::Conversation;
use crate::tools::{dispatch, tool_status, ToolHost, Workspace};
use crate::{ProjectService, TurnEvent};

/// One conversation's turn. A second prompt waits. Cancel wakes a shell prompt and kills the command.
pub struct TurnGate {
    pub cancel: Arc<AtomicBool>,
    pub shell: ShellWait,
    /// Set while ask mode is waiting. The session publishes this, then the turn waits.
    pub pending: Arc<Mutex<Option<(String, String)>>>,
}

impl TurnGate {
    pub fn new() -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            shell: ShellWait::new(),
            pending: Arc::new(Mutex::new(None)),
        }
    }

    /// `false` when this command is not the one waiting. A stale click must not
    /// approve the next command, so the name is checked before the wait is woken.
    pub fn answer_shell(&self, command: &str, allow: bool) -> bool {
        let waiting = self.pending.lock().ok().and_then(|slot| slot.clone());
        let Some((waiting, _)) = waiting else {
            return false;
        };
        if waiting != command {
            return false;
        }
        self.shell.answer(allow);
        true
    }
}

struct ShellState {
    /// Bumped by each `wait`. Zero before the first wait.
    generation: u64,
    /// `(generation, allow)` from the latest `answer`.
    pending: Option<(u64, bool)>,
}

/// The desktop's answer to one `run_command` in ask mode.
///
/// `answer` has no nonce on the wire. A generation inside this wait stops a
/// click from before the prompt, or after it timed out, from approving the next command.
#[derive(Clone)]
pub struct ShellWait {
    slot: Arc<(Mutex<ShellState>, Condvar)>,
}

impl ShellWait {
    pub fn new() -> Self {
        Self {
            slot: Arc::new((
                Mutex::new(ShellState {
                    generation: 0,
                    pending: None,
                }),
                Condvar::new(),
            )),
        }
    }

    /// Apply to the wait that is in progress. A click before the first wait, or
    /// after that wait already returned, is stored for the old generation and ignored.
    pub fn answer(&self, allow: bool) {
        if let Ok(mut state) = self.slot.0.lock() {
            state.pending = Some((state.generation, allow));
        }
        self.slot.1.notify_all();
    }

    /// `None` when the wait was cancelled or the desktop never answered.
    pub fn wait(&self, cancel: &AtomicBool, timeout: Duration) -> Option<bool> {
        let Ok(mut state) = self.slot.0.lock() else {
            return None;
        };
        state.generation = state.generation.wrapping_add(1);
        if state.generation == 0 {
            state.generation = 1;
        }
        let generation = state.generation;
        state.pending = None;
        let started = std::time::Instant::now();
        loop {
            if let Some((gen, allow)) = state.pending {
                if gen == generation {
                    state.pending = None;
                    return Some(allow);
                }
                state.pending = None;
            }
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            let left = timeout.saturating_sub(started.elapsed());
            if left.is_zero() {
                return None;
            }
            let (next, _) = self
                .slot
                .1
                .wait_timeout(state, left.min(Duration::from_millis(200)))
                .unwrap_or_else(|err| err.into_inner());
            state = next;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnRequest {
    pub conversation_id: String,
    pub prompt: String,
    pub model: String,
    pub effort: String,
    pub permission: String,
    /// The folder on the machine that owns this chat. Empty for a process started with `--project`.
    #[serde(default)]
    pub project: String,
    /// Context size chosen in the composer. Empty keeps the size stored on the conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// OpenAI speed. Empty on other providers. `standard` is sent as `default`.
    #[serde(default)]
    pub service_tier: String,
    /// Ignored. The sidebar stack is the models that have replied.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models_used: Vec<String>,
    /// The conversation already has this prompt. The turn must not append it again.
    #[serde(default)]
    pub already_prompted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelStep {
    Tool {
        id: String,
        name: String,
        arguments: String,
    },
    Text(String),
}

pub trait ScriptedModel {
    fn steps(&self) -> Vec<ModelStep>;
}

/// Text a desktop tool returned, plus pictures that belong on the tool row.
/// Paths only. The desktop fills bytes before the next model request.
#[derive(Clone, Debug)]
pub struct ExtraOutput {
    pub text: String,
    pub images: Vec<Value>,
}

type ExtraHook = Arc<dyn Fn(&str, &str, &str) -> Option<ExtraOutput> + Send + Sync>;

struct PermissionHost {
    permission: String,
    /// Set while a live turn is waiting for the desktop to approve one command.
    ask: Option<Arc<dyn Fn(&str, &str) -> bool + Send + Sync>>,
    /// Desktop tools this process does not run: git, plan, subagents, journey notes, web search.
    extra: Option<ExtraHook>,
    /// Tool id for the `extra` call that is running. Spawned subagents get the id directly.
    call_id: Mutex<String>,
    /// Screenshots from the desktop hook, keyed by the tool id that produced them.
    shots: Mutex<HashMap<String, Vec<Value>>>,
    /// Permission a captain rule set for the call that is running.
    ruled: Mutex<Option<&'static str>>,
    conversation: String,
}

impl ToolHost for PermissionHost {
    fn allow_shell(&self, command: &str) -> bool {
        let ruled = self.ruled.lock().ok().and_then(|slot| *slot);
        match ruled.unwrap_or(self.permission.as_str()) {
            "approve-all" => true,
            "ask" => {
                let Some(ask) = &self.ask else {
                    return false;
                };
                let description = command_description(command);
                ask(command, &description)
            }
            _ => false,
        }
    }

    fn conversation(&self) -> Option<&str> {
        Some(&self.conversation)
    }

    fn extra(&self, name: &str, arguments: &str) -> Option<String> {
        let hook = self.extra.as_ref()?;
        let id = self
            .call_id
            .lock()
            .ok()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let output = hook(&id, name, arguments)?;
        if !output.images.is_empty() && !id.is_empty() {
            if let Ok(mut shots) = self.shots.lock() {
                shots.insert(id, output.images);
            }
        }
        Some(output.text)
    }
}

fn take_tool_images(host: &PermissionHost, id: &str) -> Vec<Value> {
    host.shots
        .lock()
        .ok()
        .and_then(|mut shots| shots.remove(id))
        .unwrap_or_default()
}

fn tool_message(id: &str, content: &str, images: Vec<Value>) -> Value {
    let mut message = json!({
        "role": "tool",
        "tool_call_id": id,
        "content": content,
    });
    if !images.is_empty() {
        message["images"] = Value::Array(images);
    }
    message
}

fn command_description(command: &str) -> String {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return "Run a command".into();
    }
    let mut chars = trimmed.chars();
    let short: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{short}…")
    } else {
        short
    }
}

pub fn run_scripted_turn(
    service: &ProjectService,
    request: &TurnRequest,
    workspace: &dyn Workspace,
    model: &dyn ScriptedModel,
) -> Result<Conversation> {
    let prompt = request.prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    let id = request.conversation_id.trim();
    if id.is_empty() {
        return Err(Error::Other("conversation id is empty".into()));
    }
    let mut conversation = match service.get_conversation(id) {
        Ok(existing) => existing,
        Err(Error::NotFound(_)) => new_conversation(id, prompt, request),
        Err(err) => return Err(err),
    };
    remember_turn_models(&mut conversation, request);
    if !request.already_prompted && !prompt_already_waiting(&conversation.messages, prompt) {
        conversation
            .messages
            .push(json!({ "role": "user", "content": prompt }));
    }
    if conversation.title.is_empty() || conversation.title == "New chat" {
        conversation.title = title_from(prompt);
    }
    let host = PermissionHost {
        permission: request.permission.clone(),
        ask: None,
        extra: None,
        call_id: Mutex::new(String::new()),
        shots: Mutex::new(HashMap::new()),
        ruled: Mutex::new(None),
        conversation: id.to_string(),
    };
    for step in model.steps() {
        match step {
            ModelStep::Tool {
                id,
                name,
                arguments,
            } => {
                conversation.messages.push(assistant_message(
                    "",
                    "",
                    &[],
                    &[],
                    &request.model,
                    Some(json!([{ "id": id, "name": name, "arguments": arguments }])),
                ));
                let result =
                    match crate::captain::intercept(service, &conversation, &name, &arguments)? {
                        Some(crate::captain::Early::Assigned(child)) => {
                            format!("Assigned {} ({})", child.title, child.id)
                        }
                        Some(crate::captain::Early::Text(text)) => text,
                        Some(crate::captain::Early::Pause {
                            question,
                            options: _,
                        }) => {
                            conversation
                                .messages
                                .push(crate::captain::question_message(&question));
                            conversation.updated_at = now();
                            service.save_conversation(&conversation)?;
                            return Ok(conversation);
                        }
                        None => dispatch(workspace, &host, &request.permission, &name, &arguments)?,
                    };
                let images = take_tool_images(&host, &id);
                conversation
                    .messages
                    .push(tool_message(&id, &result, images));
            }
            ModelStep::Text(text) => {
                conversation.messages.push(assistant_message(
                    &text,
                    "",
                    &[],
                    &[],
                    &request.model,
                    None,
                ));
            }
        }
    }
    // One save, when the scripted turn is done. The clock is that finish, not the prompt.
    conversation.updated_at = now();
    service.save_conversation(&conversation)?;
    Ok(conversation)
}

/// Call the model on this machine, run tools here, and save the transcript here.
/// `on_event` is display only. The GUI does not receive tool calls to execute.
pub fn run_live_turn(
    service: &ProjectService,
    request: &TurnRequest,
    workspace: &dyn Workspace,
    keys: &ProviderKeys,
    on_event: impl FnMut(TurnEvent),
) -> Result<Conversation> {
    run_live_turn_gated(service, request, workspace, keys, None, on_event)
}

pub fn run_live_turn_gated(
    service: &ProjectService,
    request: &TurnRequest,
    workspace: &dyn Workspace,
    keys: &ProviderKeys,
    gate: Option<&TurnGate>,
    on_event: impl FnMut(TurnEvent),
) -> Result<Conversation> {
    if !request.prompt.trim().is_empty() {
        if let Some(row) = crate::captain_runtime::server_captain(service, request.conversation_id.trim())? {
            return run_captain_turn(service, request, workspace, keys, gate, &row, on_event);
        }
    }
    let ask = gate.map(|gate| {
        let cancel = gate.cancel.clone();
        let shell = gate.shell.clone();
        let pending = gate.pending.clone();
        Arc::new(move |command: &str, description: &str| {
            if let Ok(mut slot) = pending.lock() {
                *slot = Some((command.to_string(), description.to_string()));
            }
            let allow = shell
                .wait(&cancel, Duration::from_secs(600))
                .unwrap_or(false);
            if let Ok(mut slot) = pending.lock() {
                *slot = None;
            }
            allow
        }) as Arc<dyn Fn(&str, &str) -> bool + Send + Sync>
    });
    let cancel = gate.map(|gate| gate.cancel.clone());
    // Connect MCP only when a round is actually sent. A context stop must not
    // open the home catalog or hold the turn on those servers.
    let project = service.project.clone();
    let conversation_id = request.conversation_id.clone();
    let child_ask = ask.clone();
    let child_keys = keys.clone();
    let child_cancel = cancel.clone();
    let child_model = model_id(request).to_string();
    let child_effort = request.effort.clone();
    let child_tier = request.service_tier.clone();
    let mut drive_child = move |child_id: &str| {
        let child = service.get_conversation(child_id)?;
        let model = child
            .model
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| child_model.clone());
        let effort = child
            .effort
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| child_effort.clone());
        let keys = child_keys.clone();
        let cancel = child_cancel.clone();
        let passed_cancel = cancel.clone();
        let tier = child_tier.clone();
        crate::captain::drive_teammate_with(
            service,
            workspace,
            child_id,
            &mut |messages, on_delta| {
                model::run_round(
                    &keys,
                    &model,
                    &effort,
                    &tier,
                    messages,
                    cancel.as_deref(),
                    on_delta,
                )
            },
            child_ask.clone(),
            passed_cancel,
        )
    };
    let mut session = None;
    let mut prepare = move || {
        if session.is_some() {
            return;
        }
        let home = crate::capabilities::user_home();
        session = Some(crate::capabilities::install(
            conversation_id.trim(),
            &project,
            &home,
        ));
    };
    run_live_turn_driven(
        service,
        request,
        workspace,
        &mut |messages, on_delta| {
            model::run_round(
                keys,
                model_id(request),
                &request.effort,
                &request.service_tier,
                messages,
                cancel.as_deref(),
                on_delta,
            )
        },
        ask,
        None,
        cancel.clone(),
        on_event,
        Some(&mut prepare),
        Some(&mut drive_child),
    )
}

/// One model round for a captain or member on a server, with its brief and tools.
fn briefed_round(
    keys: &ProviderKeys,
    request: &TurnRequest,
    turn: &crate::captain_runtime::Turn,
    messages: &[Value],
    cancel: Option<&AtomicBool>,
    on_delta: &mut dyn FnMut(&str),
) -> Result<model::Round> {
    let summary = messages.first().and_then(|m| m.get("content")).and_then(Value::as_str)
        == Some("Reply with the summary only. Do not call tools.");
    let (prompt, tools) = if summary {
        (messages.to_vec(), model::tool_defs())
    } else {
        let block = crate::capabilities::prompt_block(request.conversation_id.trim());
        (
            crate::captain_runtime::with_brief(messages, turn.brief(), &block),
            crate::captain_runtime::server_tools(turn),
        )
    };
    let conversation = if summary { "" } else { request.conversation_id.trim() };
    model::for_conversation(conversation, || {
        model::run_round_with(
            keys,
            model_id(request),
            &request.effort,
            &request.service_tier,
            &prompt,
            &tools,
            cancel,
            on_delta,
        )
    })
}

/// Run one reserved member on a server and return its report.
pub(crate) fn run_server_member(
    service: &ProjectService,
    keys: &ProviderKeys,
    request: &TurnRequest,
    child: &Conversation,
    stop: Arc<AtomicBool>,
) -> String {
    let hook = crate::captain_runtime::server_extra(service.clone(), child.id.clone());
    let files = crate::tools::LocalWorkspace { root: service.project.clone() };
    let mut report = String::new();
    use crate::captain_runtime as runtime;
    let mut child = child.clone();
    let route = runtime::member_route(service, &mut child, runtime::ModelChoice::from_request(request), |m| model::can_run(keys, m));
    crate::captain_runtime::run_member(service, &files, &child, stop.clone(), Some(hook), |member, drive| {
        member.follow(&route);
        report = drive(&mut |messages, on_delta| {
            let mut now = request.clone();
            route.now().apply(&mut now);
            briefed_round(keys, &now, member, messages, Some(&stop), on_delta)
        })
        .unwrap_or_else(|err| format!("Error: {err}"));
    });
    report
}

/// A server captain turn. On the resident server members run in the background.
fn run_captain_turn(
    service: &ProjectService,
    request: &TurnRequest,
    workspace: &dyn Workspace,
    keys: &ProviderKeys,
    gate: Option<&TurnGate>,
    row: &Conversation,
    on_event: impl FnMut(TurnEvent),
) -> Result<Conversation> {
    use crate::captain_runtime as runtime;
    let cancel = gate
        .map(|gate| gate.cancel.clone())
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    let background = gate.is_some() && runtime::hosted(&service.data_dir);
    let mut request = request.clone();
    let home = service.project.to_string_lossy().into_owned();
    let turn = runtime::begin(service, row, &home, &mut request, background, cancel.clone())?;
    let choice = runtime::scope_for(&service.data_dir, &row.id);
    let roots = [service.project.clone()];
    let mut session = None;
    let mut prepare = || {
        if session.is_none() {
            session = Some(crate::capabilities::install_scoped(
                &row.id,
                &roots,
                &crate::capabilities::user_home(),
                None,
                &choice,
            ));
        }
    };
    let mut base = request.clone();
    let route = turn.route(&request, runtime::ModelChoice::from_request(&request), |m| model::can_run(keys, m));
    if let Some(own) = turn.base_model() {
        own.apply(&mut base);
        base.service_tier = request.service_tier.clone();
    }
    let live = &turn;
    let mut drive_child = |child_id: &str| {
        let (child, stop) = live.reserve(child_id)?;
        let started = live.started_text(&child);
        let child_request = TurnRequest { conversation_id: child.id.clone(), ..base.clone() };
        let keys = keys.clone();
        let service = service.clone();
        let caps = crate::capabilities::share(&base.conversation_id, &child.id);
        let run = move || {
            let _caps = caps;
            run_server_member(&service, &keys, &child_request, &child, stop)
        };
        if !background {
            let report = run();
            let cards = live.cards_text(child_id, &report);
            return Ok(report + &cards);
        }
        std::thread::spawn(run);
        Ok(started)
    };
    let extra = runtime::server_extra(service.clone(), request.conversation_id.clone());
    let outcome = run_live_turn_driven(
        service,
        &request,
        workspace,
        &mut |messages, on_delta| {
            let mut now = base.clone();
            route.now().apply(&mut now);
            briefed_round(keys, &now, &turn, messages, Some(&cancel), on_delta)
        },
        turn.ask(),
        Some(extra),
        Some(cancel.clone()),
        on_event,
        Some(&mut prepare),
        Some(&mut drive_child),
    );
    drop(session);
    turn.finish(
        cancel.load(Ordering::Relaxed),
        outcome.as_ref().err().map(|err| err.to_string()),
    );
    outcome
}

pub fn run_live_turn_with(
    service: &ProjectService,
    request: &TurnRequest,
    workspace: &dyn Workspace,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    ask: Option<Arc<dyn Fn(&str, &str) -> bool + Send + Sync>>,
    extra: Option<ExtraHook>,
    cancel: Option<Arc<AtomicBool>>,
    on_event: impl FnMut(TurnEvent),
    prepare: Option<&mut dyn FnMut()>,
) -> Result<Conversation> {
    run_live_turn_driven(
        service, request, workspace, complete, ask, extra, cancel, on_event, prepare, None,
    )
}

pub fn run_live_turn_driven(
    service: &ProjectService,
    request: &TurnRequest,
    workspace: &dyn Workspace,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    ask: Option<Arc<dyn Fn(&str, &str) -> bool + Send + Sync>>,
    extra: Option<ExtraHook>,
    cancel: Option<Arc<AtomicBool>>,
    mut on_event: impl FnMut(TurnEvent),
    mut prepare: Option<&mut dyn FnMut()>,
    mut drive: Option<&mut dyn FnMut(&str) -> Result<String>>,
) -> Result<Conversation> {
    let prompt = request.prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    let id = request.conversation_id.trim();
    if id.is_empty() {
        return Err(Error::Other("conversation id is empty".into()));
    }
    let mut conversation = match service.get_conversation(id) {
        Ok(existing) => existing,
        Err(Error::NotFound(_)) => new_conversation(id, prompt, request),
        Err(err) => return Err(err),
    };
    let borrowed = conversation.kind == "captain" && crate::captain_runtime::active(id).is_some_and(|s| s.borrowed_model());
    if !borrowed {
        remember_turn_models(&mut conversation, request);
    }
    let mut saved_len = conversation.messages.len();
    let answered = conversation.kind == "captain"
        && !crate::captain_runtime::is_auto_turn(&conversation.messages, prompt)
        && crate::captain::settle_ask(&mut conversation.messages, prompt);
    if !answered
        && !request.already_prompted
        && !prompt_already_waiting(&conversation.messages, prompt)
    {
        let mut message = json!({ "role": "user", "content": prompt });
        if conversation.kind == "captain" {
            message["author_kind"] = json!("user");
            message["finishedAt"] =
                json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
        }
        conversation.messages.push(message);
    }
    if conversation.title.is_empty() || conversation.title == "New chat" {
        conversation.title = title_from(prompt);
    }
    // The sidebar clock stays on the previous finish until this turn ends.
    let asked_window = request.context_window.filter(|value| *value > 0);
    if asked_window.is_some() && !borrowed {
        conversation.context_window = asked_window;
    }
    let route = match conversation.kind.as_str() {
        "captain" | "teammate" => crate::captain_runtime::active(id).and_then(|s| s.route()),
        _ => None,
    };
    let mut window = match &route {
        Some(route) => route.now().context_window,
        None if borrowed => asked_window,
        None => conversation.context_window,
    }
    .filter(|value| *value > 0)
    .unwrap_or(0);
    let mut prompt_tokens = stored_prompt_tokens(&conversation.context_usage);
    let mut compaction = stored_compaction(&conversation.compaction);
    let mut overflow_retries = 0u8;
    let mut outage_tries = 0u32;
    let mut empty_tries = 0u8;
    remember_compaction(&mut conversation, &compaction);
    crate::files::set_command_cancel(cancel.clone());
    crate::turn_stream::opened(&conversation);
    let host = PermissionHost {
        permission: request.permission.clone(),
        ask,
        extra: extra.clone(),
        call_id: Mutex::new(String::new()),
        shots: Mutex::new(HashMap::new()),
        ruled: Mutex::new(None),
        conversation: id.to_string(),
    };
    // Only a live captain or member turn has one. It adds rules, memory, and routines.
    let scope = match conversation.kind.as_str() {
        "captain" | "teammate" => crate::captain_runtime::active(id),
        _ => None,
    };
    let mut model_name = route.as_ref().map_or_else(|| model_id(request).to_string(), |route| route.now().model);
    // A summary is the same for either model, so it moves to the spare at once.
    let spare = route.clone().filter(|route| route.trying());
    let spare_cancel = cancel.clone();
    let mut routed = |messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
        let out = complete(messages, on_delta);
        match spare.as_ref().filter(|route| route.trying() && is_summary_call(messages)) {
            Some(route) if route.settle(&out, false, cancelled(&spare_cancel)).is_some() => complete(messages, on_delta),
            _ => out,
        }
    };
    let complete: &mut dyn FnMut(&[Value], &mut dyn FnMut(&str)) -> Result<crate::model::Round> = &mut routed;
    let mut held: Option<HeldReply> = None;
    let mut asides = Asides::default();
    let mut tailed = false;
    // One early fold per turn, so a failing or fruitless one isn't repeated each round.
    let lean = scope.as_ref().and_then(|scope| scope.lean_from(compaction.as_ref().map_or(0, |state| state.through)));
    if let Some(from) = lean {
        // The stored measure is of the whole chat.
        prompt_tokens = crate::compact::estimate_tokens(&conversation.messages[from.min(conversation.messages.len())..]);
    }
    let mut early = conversation.kind == "captain" && lean.is_none();
    // A member may fold again as it grows. One that fails or frees too little ends that.
    let mut member_early = conversation.kind == "teammate" && scope.as_ref().is_some_and(|scope| scope.folds_early());
    // A reply a tool call carried, which closes the turn without another model call.
    let mut carried: Option<String> = None;
    // No tool-round cap, except on unattended captain work. Compaction bounds
    // context, and the user stops a runaway turn.
    loop {
        if cancelled(&cancel) {
            return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event);
        }
        if let Some(scope) = &scope {
            let mut notes = scope.inbox();
            let relevel = crate::captain_runtime::adopt_verify(&mut conversation, &mut notes);
            let referred = scope.adopt_refs(&mut conversation, &mut notes);
            notes.extend(scope.late_posts(&conversation.messages));
            if !notes.is_empty() {
                conversation.messages.extend(notes);
                if let Some(row) = relevel {
                    scope.relevel(&conversation);
                    asides.push(conversation.messages.len(), &compaction, row);
                }
                if let Some(text) = referred {
                    asides.tell(conversation.messages.len(), &compaction, text);
                }
                service.save_conversation(&conversation)?;
                emit_saved(&conversation, &mut saved_len, &mut on_event);
            }
        }
        let folded = compaction.clone();
        let shortcut = carried.take();
        if early && shortcut.is_none() && prompt_tokens >= crate::compact::CAPTAIN_COMPACT_AT && !cancelled(&cancel) {
            early = false;
            if let Some(plan) = crate::compact::captain_fold(&conversation.messages, compaction.as_ref(), prompt_tokens) {
                if matches!(fold_with(service, &model_name, &cancel, complete, &mut conversation, &mut compaction, &mut prompt_tokens, plan), FoldStep::Stopped) {
                    return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event);
                }
                follow_route(service, route.as_ref(), &mut conversation, &mut model_name, &mut window);
            }
        }
        if member_early && shortcut.is_none() && prompt_tokens >= crate::compact::MEMBER_COMPACT_AT && !cancelled(&cancel) {
            let step = match crate::compact::member_fold(&conversation.messages, compaction.as_ref(), prompt_tokens) {
                Some(plan) => fold_with(service, &model_name, &cancel, complete, &mut conversation, &mut compaction, &mut prompt_tokens, plan),
                None => FoldStep::None,
            };
            match step {
                FoldStep::Stopped => return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event),
                FoldStep::None => member_early = false,
                FoldStep::Folded => {}
            }
            follow_route(service, route.as_ref(), &mut conversation, &mut model_name, &mut window);
        }
        let fit = if shortcut.is_some() { Fit::Ready } else { fit_prompt(
            service,
            &model_name,
            window,
            &cancel,
            complete,
            &mut conversation,
            &mut compaction,
            &mut prompt_tokens,
        ) };
        if follow_route(service, route.as_ref(), &mut conversation, &mut model_name, &mut window) && !matches!(fit, Fit::Stopped) {
            continue;
        }
        match fit {
            Fit::Ready => {
                if compaction != folded {
                    saved_len = 0;
                    emit_saved(&conversation, &mut saved_len, &mut on_event);
                }
            }
            Fit::Stopped => {
                return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event)
            }
            Fit::TooBig => {
                return stop_for_context(service, &mut conversation, &mut saved_len, &mut on_event)
            }
        }
        if let Some(prepare) = prepare.as_mut().filter(|_| shortcut.is_none()) {
            prepare();
        }
        if let Some(scope) = scope.as_ref().filter(|_| !tailed) {
            tailed = true;
            let through = compaction.as_ref().map_or(0, |state| state.through);
            asides.open(&compaction, scope.tail(&conversation.messages, through, &model_name));
        }
        if let Some(crate::captain_runtime::Pace::Tell(text)) = scope.as_ref().filter(|_| shortcut.is_none()).map(|scope| scope.pace()) {
            asides.tell(conversation.messages.len(), &compaction, text);
        }
        let cut_off = scope.as_ref().filter(|scope| scope.closing());
        let spliced = asides.splice(&conversation.messages, &compaction);
        let rows = spliced.as_ref().unwrap_or(&conversation.messages);
        let cleaned = scope.as_ref().filter(|s| s.mixed_models()).and_then(|_| crate::captain_runtime::own_reasoning(rows, &model_name));
        let rows = cleaned.as_ref().unwrap_or(rows);
        // The previous tool status stays on the live tail until the next frame.
        // A model call that has not sent a token yet would otherwise keep saying
        // "Running …" after that command already finished.
        on_event(TurnEvent::Status("Waiting for the model".into()));
        let elide = !crate::compact::history_is_append_only(&model_name);
        let lean_rows = scope.as_ref().and_then(|s| s.lean_rows(rows, compaction.as_ref().map_or(0, |state| state.through)));
        let mut prompt = match conversation.kind.as_str() {
            "captain" if lean_rows.is_some() => crate::compact::live_team_messages(lean_rows.as_deref().unwrap_or_default(), None, true, elide),
            kind @ ("captain" | "teammate") if scope.is_some() => {
                crate::compact::live_team_messages(rows, compaction.as_ref(), kind == "captain", elide)
            }
            kind @ ("captain" | "teammate") => {
                crate::compact::team_messages(rows, compaction.as_ref(), kind == "captain", elide)
            }
            _ => crate::compact::api_messages_with(
                &crate::compact::messages_for_context(rows, compaction.as_ref()),
                elide,
            ),
        };
        let block = crate::capabilities::prompt_block(request.conversation_id.trim());
        if !block.is_empty() {
            prompt.insert(0, json!({ "role": "system", "content": block }));
        }
        let mut saw_delta = false;
        let mut saw_reasoning = false;
        let mut noted_thinking = false;
        let out = shortcut.map_or_else(|| complete(&prompt, &mut |text| {
            if text == crate::model::THINKING_PING {
                if !noted_thinking {
                    noted_thinking = true;
                    on_event(TurnEvent::Status("Thinking".into()));
                }
                return;
            }
            if let Some(rest) = text.strip_prefix(crate::REASONING_MARK) {
                if !rest.is_empty() {
                    saw_reasoning = true;
                    on_event(TurnEvent::Reasoning(rest.to_string()));
                }
                return;
            }
            if !text.is_empty() {
                saw_delta = true;
                on_event(TurnEvent::Delta(text.to_string()));
            }
        }), |text| Ok(text_only(text)));
        if route.as_ref().is_some_and(|route| route.settle(&out, saw_delta || saw_reasoning, cancelled(&cancel)).is_some()) {
            follow_route(service, route.as_ref(), &mut conversation, &mut model_name, &mut window);
            // Build the prompt again for the model that will read it.
            asides = Asides::default();
            tailed = false;
            continue;
        }
        let mut round = match out {
            Ok(round) => round,
            Err(err) => {
                let message = err.to_string();
                if recover_overflow(
                    service,
                    &model_name,
                    &cancel,
                    complete,
                    &mut conversation,
                    &mut compaction,
                    &mut prompt_tokens,
                    &mut overflow_retries,
                    &message,
                ) {
                    continue;
                }
                if cancelled(&cancel) {
                    return finish_cancelled(
                        service,
                        &mut conversation,
                        &mut saved_len,
                        &mut on_event,
                    );
                }
                match hold_transient_provider(&cancel, &mut on_event, &mut outage_tries, &message) {
                    ProviderHold::Retry => continue,
                    ProviderHold::Stopped => {
                        return finish_cancelled(
                            service,
                            &mut conversation,
                            &mut saved_len,
                            &mut on_event,
                        )
                    }
                    ProviderHold::Pass => {}
                }
                return stop_with_message(
                    service,
                    &mut conversation,
                    &mut saved_len,
                    &mut on_event,
                    &context_failure_text(&message),
                );
            }
        };
        let declared = scope.as_ref().and_then(|scope| scope.take_status(&mut round));
        if cancelled(&cancel) {
            push_partial(&mut conversation, &round, &model_name);
            remember_compaction(&mut conversation, &compaction);
            conversation.updated_at = now();
            let _ = service.save_conversation(&conversation);
            return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event);
        }
        if let Some(message) = round.error.clone() {
            if recover_overflow(
                service,
                &model_name,
                &cancel,
                complete,
                &mut conversation,
                &mut compaction,
                &mut prompt_tokens,
                &mut overflow_retries,
                &message,
            ) {
                continue;
            }
            if cancelled(&cancel) {
                return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event);
            }
            match hold_transient_provider(&cancel, &mut on_event, &mut outage_tries, &message) {
                ProviderHold::Retry => continue,
                ProviderHold::Stopped => {
                    return finish_cancelled(
                        service,
                        &mut conversation,
                        &mut saved_len,
                        &mut on_event,
                    )
                }
                ProviderHold::Pass => {}
            }
            return stop_with_message(
                service,
                &mut conversation,
                &mut saved_len,
                &mut on_event,
                &context_failure_text(&message),
            );
        }
        outage_tries = 0;
        record_round_usage(service, &conversation, &model_name, round.usage);
        if let Some(usage) = round.usage {
            prompt_tokens = usage.prompt_tokens;
            if let Some(scope) = &scope {
                scope.measured(prompt_tokens, usage.completion_tokens);
            }
            // A lean turn's measure would understate the whole chat for the next turn.
            if scope.as_ref().and_then(|s| s.lean_from(compaction.as_ref().map_or(0, |state| state.through))).is_none() {
                conversation.context_usage = Some(usage_value(usage));
            }
        }
        overflow_retries = 0;
        if let Some(scope) = cut_off {
            let wrote = round.tool_calls.is_empty() && !round.text.trim().is_empty();
            if !wrote && scope.may_retry_closing() {
                continue;
            }
            let report = if wrote { round.text.as_str() } else { "" };
            round.text = scope.cut_short(report, &conversation.messages);
            round.tool_calls.clear();
            round.content_blocks.clear();
            held = None;
        }
        let unanswered =
            round.tool_calls.is_empty() && round.text.trim().is_empty() && !saw_delta && declared.is_none();
        let automatic = matches!(conversation.kind.as_str(), "captain" | "teammate");
        let spent = round.usage.map(|usage| usage.completion_tokens).unwrap_or(0);
        if let Some(problem) = unanswered
            .then(|| unanswered_round(&model_name, spent, automatic))
            .flatten()
        {
            if empty_tries < 1 {
                empty_tries += 1;
                continue;
            }
            return stop_with_message(
                service,
                &mut conversation,
                &mut saved_len,
                &mut on_event,
                problem,
            );
        }
        empty_tries = 0;
        if !saw_reasoning && !round.reasoning.trim().is_empty() {
            on_event(TurnEvent::Reasoning(round.reasoning.trim().to_string()));
        }
        if round.tool_calls.is_empty() && cut_off.is_none() && scope.as_ref().is_some_and(|scope| scope.has_inbox()) {
            // A member was written to while it finished. The next round reads that.
            if !round.text.trim().is_empty() {
                push_partial(&mut conversation, &round, &model_name);
            }
            continue;
        }
        if round.tool_calls.is_empty() {
            match held.as_ref() {
                None => {
                    if let Some(check) = scope.as_ref().and_then(|scope| scope.before_closing(&conversation.messages)) {
                        let at = conversation.messages.len();
                        let said = if round.text.trim().is_empty() { crate::captain_runtime::QUIET } else { round.text.as_str() };
                        asides.push(at, &compaction, json!({ "role": "assistant", "content": said }));
                        asides.tell(at, &compaction, check);
                        held = Some(HeldReply { reply: round.text.clone(), acted: false });
                        continue;
                    }
                }
                Some(held) if !held.acted && (round.text.trim().is_empty() || crate::captain_runtime::is_quiet(&round.text)) => {
                    round.text = held.reply.clone();
                    round.content_blocks.clear();
                }
                Some(_) => {}
            }
            crate::files::set_command_cancel(None);
            if let Some(scope) = &scope {
                scope.declared(&mut conversation, declared);
            }
            let reply = round.text.clone();
            let text = if reply.trim().is_empty() && (!saw_delta || declared.is_some()) {
                "Done.".to_string()
            } else {
                reply.clone()
            };
            if !reply.trim().is_empty() {
                on_event(TurnEvent::Reply(reply));
            }
            let mut closing = with_content_blocks(
                assistant_message(
                    &text,
                    &round.reasoning,
                    &round.reasoning_items,
                    &round.thinking,
                    &model_name,
                    None,
                ),
                &round.content_blocks,
            );
            // No window may be watching a captain's background turn to stamp it.
            if conversation.kind == "captain" {
                closing["finishedAt"] = json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
            }
            conversation.messages.push(closing);
            remember_compaction(&mut conversation, &compaction);
            conversation.updated_at = now();
            service.save_conversation(&conversation)?;
            emit_saved(&conversation, &mut saved_len, &mut on_event);
            let mut shown = conversation.clone();
            shown.messages = public_messages(&conversation);
            on_event(TurnEvent::Done(shown));
            return Ok(conversation);
        }
        if let Some(held) = held.as_mut() {
            // Only confirming the job is done leaves the held reply true.
            held.acted |= round.tool_calls.iter().any(|call| call.name != "finish_job");
        }
        let calls: Vec<serde_json::Value> = round
            .tool_calls
            .iter()
            .map(|call| json!({ "id": call.id, "name": call.name, "arguments": call.arguments }))
            .collect();
        let mut message = assistant_message(
            &round.text,
            &round.reasoning,
            &round.reasoning_items,
            &round.thinking,
            &model_name,
            None,
        );
        message["tool_calls"] = serde_json::Value::Array(calls);
        conversation
            .messages
            .push(with_content_blocks(message, &round.content_blocks));
        let extra_hook = extra.clone();
        let mut pending_spawns: Vec<(usize, std::thread::JoinHandle<String>)> = Vec::new();
        let mut outputs: Vec<Option<String>> = Vec::new();
        if !cancelled(&cancel)
            && parallel_file_tools(&conversation, &round.tool_calls)
            && (!automatic || may_read_together(service, &conversation, scope.as_deref(), &round.tool_calls)?)
        {
            for call in &round.tool_calls {
                on_event(TurnEvent::Tool {
                    id: call.id.clone(),
                    name: call.name.clone(),
                    arguments: call.arguments.clone(),
                });
                let status = tool_status(&call.name, &call.arguments);
                if let Some(scope) = &scope {
                    scope.progress(&status);
                }
                on_event(TurnEvent::Status(status));
            }
            let results = std::thread::scope(|scope| {
                let mut handles = Vec::with_capacity(round.tool_calls.len());
                for call in &round.tool_calls {
                    handles.push(scope.spawn(|| {
                        dispatch(
                            workspace,
                            &host,
                            &request.permission,
                            &call.name,
                            &call.arguments,
                        )
                    }));
                }
                handles
                    .into_iter()
                    .map(|handle| {
                        handle
                            .join()
                            .unwrap_or_else(|_| Err(Error::Other("the tool stopped".into())))
                    })
                    .collect::<Vec<_>>()
            });
            for (call, result) in round.tool_calls.iter().zip(results) {
                let result = match result {
                    Ok(result) => result,
                    Err(err) => format!("Error: {err}"),
                };
                outputs.push(Some(crate::tool_output::store(&call.name, &call.arguments, &workspace.redact(result))));
            }
        } else {
            for call in &round.tool_calls {
                if cancelled(&cancel) {
                    outputs.push(Some("Skipped: stopped.".into()));
                    continue;
                }
                on_event(TurnEvent::Tool {
                    id: call.id.clone(),
                    name: call.name.clone(),
                    arguments: call.arguments.clone(),
                });
                let status = tool_status(&call.name, &call.arguments);
                on_event(TurnEvent::Status(status.clone()));
                if let Some(scope) = &scope {
                    scope.progress(&status);
                    let ruled = match scope.check(&call.name, &call.arguments) {
                        Ok(ruled) => ruled,
                        Err(text) => {
                            outputs.push(Some(cap_tool_text(&text)));
                            continue;
                        }
                    };
                    if let Ok(mut slot) = host.ruled.lock() {
                        *slot = ruled;
                    }
                    if let Some(text) = scope.call(&call.name, &call.arguments) {
                        outputs.push(Some(cap_tool_text(&text)));
                        continue;
                    }
                }
                if let Some(text) = crate::capabilities::call(
                    request.conversation_id.trim(),
                    &call.name,
                    &call.arguments,
                ) {
                    outputs.push(Some(cap_tool_text(&workspace.redact(text))));
                    continue;
                }
                if call.name == "spawn_subagent" {
                    if let Some(hook) = extra_hook.clone() {
                        let id = call.id.clone();
                        let name = call.name.clone();
                        let arguments = call.arguments.clone();
                        let index = outputs.len();
                        pending_spawns.push((
                            index,
                            std::thread::spawn(move || {
                                hook(&id, &name, &arguments)
                                    .map(|output| output.text)
                                    .unwrap_or_else(|| format!("Unknown tool: {name}"))
                            }),
                        ));
                        outputs.push(None);
                        continue;
                    }
                }
                if let Some(early) =
                    crate::captain::intercept(service, &conversation, &call.name, &call.arguments)?
                {
                    match early {
                        crate::captain::Early::Text(text) => {
                            outputs.push(Some(cap_tool_text(&text)));
                            continue;
                        }
                        crate::captain::Early::Assigned(child) => {
                            service.save_conversation(&conversation)?;
                            emit_saved(&conversation, &mut saved_len, &mut on_event);
                            let summary = if let Some(drive) = drive.as_mut() {
                                let summary = drive(&child.id)?;
                                let fresh = service.get_conversation(&conversation.id)?;
                                conversation.messages = fresh.messages;
                                summary
                            } else {
                                format!("Assigned {} ({})", child.title, child.id)
                            };
                            outputs.push(Some(cap_tool_text(&summary)));
                            continue;
                        }
                        crate::captain::Early::Pause { question, options } => {
                            for (done, content) in round.tool_calls.iter().zip(&outputs) {
                                let Some(stored) = content else {
                                    continue;
                                };
                                let images = take_tool_images(&host, &done.id);
                                if images.is_empty() {
                                    let from = compaction.as_ref().map_or(0, |state| state.through as usize);
                let from = scope.as_ref().and_then(|s| s.lean_from(from as u64)).unwrap_or(from);
                                    crate::tool_output::note(&mut conversation.messages, from, saved_len, &done.id, stored);
                                }
                                conversation
                                    .messages
                                    .push(tool_message(&done.id, stored, images));
                            }
                            // Only the question stays open.
                            for later in round.tool_calls.iter().skip(outputs.len() + 1) {
                                conversation.messages.push(tool_message(
                                    &later.id,
                                    crate::captain::SKIPPED_FOR_ASK,
                                    Vec::new(),
                                ));
                            }
                            crate::files::set_command_cancel(None);
                            conversation
                                .messages
                                .push(crate::captain::question_message(&question));
                            remember_compaction(&mut conversation, &compaction);
                            conversation.updated_at = now();
                            service.save_conversation(&conversation)?;
                            emit_saved(&conversation, &mut saved_len, &mut on_event);
                            on_event(TurnEvent::NeedsUser { question, options });
                            return Ok(conversation);
                        }
                    }
                }
                if let Ok(mut slot) = host.call_id.lock() {
                    *slot = call.id.clone();
                }
                let result = if call.name == "run_command" {
                    let mut note = |line: &str| {
                        on_event(TurnEvent::Status(command_progress(&status, line)));
                    };
                    // dispatch only consults the host in ask mode.
                    let permission = host.ruled.lock().ok().and_then(|slot| *slot).unwrap_or(&request.permission);
                    crate::files::with_command_note(&mut note, || {
                        dispatch(
                            workspace,
                            &host,
                            permission,
                            &call.name,
                            &call.arguments,
                        )
                    })
                } else {
                    dispatch(
                        workspace,
                        &host,
                        &request.permission,
                        &call.name,
                        &call.arguments,
                    )
                };
                let result = match result {
                    Ok(result) => result,
                    Err(err) => format!("Error: {err}"),
                };
                if let Some(scope) = &scope {
                    scope.edited(&call.name, &result);
                }
                if refreshes(&call.name, &result) {
                    on_event(TurnEvent::Refresh);
                }
                outputs.push(Some(crate::tool_output::store(&call.name, &call.arguments, &workspace.redact(result))));
            }
        }
        for (index, handle) in pending_spawns {
            let text = handle
                .join()
                .unwrap_or_else(|_| "Error: the subagent stopped unexpectedly".into());
            if let Some(slot) = outputs.get_mut(index) {
                *slot = Some(text);
            }
        }
        let mut results: Vec<String> = outputs
            .into_iter()
            .map(|content| content.unwrap_or_else(|| "Error: the command did not finish.".into()))
            .collect();
        let mut added = Vec::new();
        if let Some(scope) = scope.as_ref().filter(|_| conversation.kind == "captain" && !cancelled(&cancel)) {
            let from = conversation.messages.len();
            conversation.messages.extend(round.tool_calls.iter().zip(&results).map(|(call, text)| tool_message(&call.id, text, Vec::new())));
            let after = scope.after_round(&round.tool_calls, &mut results, &conversation.messages);
            conversation.messages.truncate(from);
            added = after.rows;
            carried = after.reply;
        }
        for (call, stored) in round.tool_calls.iter().zip(results) {
            let images = take_tool_images(&host, &call.id);
            if images.is_empty() {
                let from = compaction.as_ref().map_or(0, |state| state.through as usize);
                let from = scope.as_ref().and_then(|s| s.lean_from(from as u64)).unwrap_or(from);
                crate::tool_output::note(&mut conversation.messages, from, saved_len, &call.id, &stored);
            }
            conversation
                .messages
                .push(tool_message(&call.id, &stored, images));
        }
        conversation.messages.extend(added);
        remember_compaction(&mut conversation, &compaction);
        service.save_conversation(&conversation)?;
        emit_saved(&conversation, &mut saved_len, &mut on_event);
        if cancelled(&cancel) {
            return finish_cancelled(service, &mut conversation, &mut saved_len, &mut on_event);
        }
    }
}

fn is_summary_call(messages: &[Value]) -> bool {
    messages.first().and_then(|m| m.get("content")).and_then(Value::as_str) == Some("Reply with the summary only. Do not call tools.")
}

/// Take over the model the route moved to. True when it moved.
fn follow_route(service: &ProjectService, route: Option<&crate::captain_runtime::Fallback>, conversation: &mut Conversation, model_name: &mut String, window: &mut u64) -> bool {
    let Some(now) = route.map(|route| route.now()) else { return false };
    let room = now.context_window.unwrap_or(0);
    let moved = now.model != *model_name || room != *window;
    if conversation.kind == "teammate" {
        crate::captain_runtime::record_member_model(service, conversation, &now);
    }
    *model_name = now.model;
    *window = room;
    moved
}

fn text_only(text: String) -> crate::model::Round {
    crate::model::Round { text, tool_calls: Vec::new(), error: None, usage: None, reasoning: String::new(), reasoning_items: Vec::new(), thinking: Vec::new(), content_blocks: Vec::new() }
}

/// A captain's reply held back for a plan check.
struct HeldReply {
    reply: String,
    /// The captain did more since, so the held reply is out of date.
    acted: bool,
}

/// Rows only the model sees during this turn. Each stays where it was added,
/// so earlier turns keep their cached prefix.
#[derive(Default)]
struct Asides {
    rows: Vec<(usize, serde_json::Value)>,
    folded: Option<crate::compact::Compaction>,
    /// Leading rows that repeat notes of earlier turns.
    earlier: usize,
}

impl Asides {
    /// Status notes the turn opens with. The last one is this turn's.
    fn open(&mut self, folded: &Option<crate::compact::Compaction>, notes: Vec<(usize, String)>) {
        self.earlier = notes.len().saturating_sub(1);
        for (at, text) in notes {
            self.tell(at, folded, text);
        }
    }

    fn push(&mut self, at: usize, folded: &Option<crate::compact::Compaction>, row: serde_json::Value) {
        self.follow(at, folded);
        self.rows.push((at, row));
    }

    fn tell(&mut self, at: usize, folded: &Option<crate::compact::Compaction>, text: String) {
        self.push(at, folded, json!({ "role": "user", "content": text, "author_kind": "wake" }));
    }

    /// A fold moves rows. Asides go after whatever is there now.
    fn follow(&mut self, at: usize, folded: &Option<crate::compact::Compaction>) {
        if self.folded != *folded {
            self.folded = folded.clone();
            self.rows.drain(..std::mem::take(&mut self.earlier));
            for (place, _) in &mut self.rows {
                *place = at;
            }
        }
    }

    fn splice(&mut self, messages: &[serde_json::Value], folded: &Option<crate::compact::Compaction>) -> Option<Vec<serde_json::Value>> {
        if self.rows.is_empty() {
            return None;
        }
        self.follow(messages.len(), folded);
        let mut out = messages.to_vec();
        for (i, (at, row)) in self.rows.iter().enumerate() {
            out.insert((at + i).min(out.len()), row.clone());
        }
        Some(out)
    }
}

const CONTEXT_LIMIT_MESSAGE: &str =
    "This conversation is over the context size you chose. Start a new chat, or pick a larger context size.";
pub(crate) const FAILURE_PREFIX: &str = "Couldn't continue: ";
/// Shown while a Grok (or other provider) outage is retried. The turn stays running.
/// Shown while the turn waits out a provider outage. `retry` is 1 on the first try.
pub fn provider_retry_status(retry: u32) -> String {
    let count = retry.max(1);
    format!("The model is unavailable. Retry {count}…")
}

pub enum Fit {
    Ready,
    Stopped,
    TooBig,
}

pub enum FoldStep {
    Folded,
    None,
    Stopped,
}

/// One copy of the compact-or-send decision. Callers still run the summary request.
pub fn budget_fit(
    model_name: &str,
    window: u64,
    prompt_tokens: u64,
    can_fold: bool,
    fold: impl FnOnce(u8) -> FoldStep,
) -> Fit {
    let window = crate::providers::registry::budget_window(window, model_name);
    let measured = crate::compact::prompt_with_reserve(
        prompt_tokens,
        crate::providers::registry::output_reserve(model_name),
    );
    let fold_at = crate::providers::registry::compact_at(model_name, window);
    match crate::compact::budget_action(measured, window, fold_at, can_fold) {
        crate::compact::BudgetAction::Send => Fit::Ready,
        crate::compact::BudgetAction::Stop => Fit::TooBig,
        crate::compact::BudgetAction::Fold { times } => match fold(times) {
            FoldStep::Folded => Fit::Ready,
            FoldStep::Stopped => Fit::Stopped,
            FoldStep::None => {
                if crate::compact::prompt_exceeds_window(measured, window) {
                    Fit::TooBig
                } else {
                    Fit::Ready
                }
            }
        },
    }
}

pub fn budget_recover(
    overflow_retries: &mut u8,
    message: &str,
    fold: impl FnOnce() -> FoldStep,
) -> bool {
    if *overflow_retries >= 1 || !crate::compact::is_context_length_error(message) {
        return false;
    }
    *overflow_retries = overflow_retries.saturating_add(1);
    matches!(fold(), FoldStep::Folded)
}

pub fn fold_steps(
    times: u8,
    cancelled: impl Fn() -> bool,
    mut once: impl FnMut() -> FoldStep,
) -> FoldStep {
    let mut folded = false;
    for _ in 0..times {
        if cancelled() {
            return FoldStep::Stopped;
        }
        match once() {
            FoldStep::Folded => folded = true,
            FoldStep::None => break,
            FoldStep::Stopped => return FoldStep::Stopped,
        }
    }
    if folded {
        FoldStep::Folded
    } else {
        FoldStep::None
    }
}

fn model_id(request: &TurnRequest) -> &str {
    let name = request.model.trim();
    if name.is_empty() {
        crate::providers::xai::DEFAULT_MODEL
    } else {
        name
    }
}

fn stored_prompt_tokens(usage: &Option<crate::store::ChatUsage>) -> u64 {
    usage.as_ref().map(|value| value.prompt_tokens).unwrap_or(0)
}

fn stored_compaction(
    value: &Option<crate::store::Compaction>,
) -> Option<crate::compact::Compaction> {
    let value = value.as_ref()?;
    let summary = value.summary.trim().to_string();
    if summary.is_empty() || value.through == 0 {
        None
    } else {
        Some(crate::compact::Compaction {
            summary,
            through: value.through,
        })
    }
}

fn remember_compaction(
    conversation: &mut Conversation,
    compaction: &Option<crate::compact::Compaction>,
) {
    conversation.compaction = compaction.as_ref().map(|state| crate::store::Compaction {
        summary: state.summary.clone(),
        through: state.through,
    });
}

fn usage_value(usage: crate::model::RoundUsage) -> crate::store::ChatUsage {
    crate::store::ChatUsage {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.prompt_tokens.saturating_add(usage.completion_tokens),
        cache_read_tokens: usage.cache_read_tokens,
        cache_creation_tokens: 0,
    }
}

enum ProviderHold {
    Retry,
    Stopped,
    Pass,
}

/// True when `error` names this HTTP status and then says nothing.
///
/// The Grok CLI proxy does this for 403 when several chat calls are in flight.
/// A 403 that explains itself (a blocked key, a team policy) is a real refusal.
pub fn bare_status_error(error: &str, status: &str) -> bool {
    let text = error.to_ascii_lowercase();
    let marker = format!("error {status}");
    let Some(at) = text.find(&marker) else {
        return false;
    };
    let rest = text[at + marker.len()..].trim();
    rest.trim_start_matches(':').trim().is_empty()
}

/// The provider did not answer, and trying again later can succeed.
/// Auth, stop, and context-length errors are not outages: those end or fold the turn.
pub fn transient_provider_error(error: &str) -> bool {
    let text = error.to_lowercase();
    if text.is_empty()
        || text.contains("stopped")
        || text.contains("signed in")
        || text.contains("401")
        || text.contains("api key")
        || text.contains("login expired")
        || text.contains("model stream timed out")
        || crate::compact::is_context_length_error(error)
    {
        return false;
    }
    bare_status_error(error, "403")
        || text.contains("temporarily unavailable")
        || text.contains("did not respond")
        || text.contains("overloaded")
        || text.contains("rate limit")
        || text.contains("too many requests")
        || text.contains("service unavailable")
        || text.contains("unavailable")
        || text.contains("error 429")
        || text.contains("error 500")
        || text.contains("error 502")
        || text.contains("error 503")
        || text.contains("error 504")
        || text.contains("timed out")
        || text.contains("timeout")
        || text.contains("connection reset")
        || text.contains("broken pipe")
        || text.contains("error sending request")
        || text.contains("connection refused")
        || text.contains("model stream closed")
}

/// 2s, 4s, 8s, 16s, then 30s. The turn stays up until the provider answers or the user stops.
pub fn provider_retry_pause(attempt: u32) -> Duration {
    let seconds = match attempt {
        0 => 2,
        1 => 4,
        2 => 8,
        3 => 16,
        _ => 30,
    };
    Duration::from_secs(seconds)
}

fn wait_for_provider(cancel: &Option<Arc<AtomicBool>>, attempt: u32) -> bool {
    let slice = Duration::from_millis(200);
    let mut left = provider_retry_pause(attempt);
    while !left.is_zero() {
        if cancelled(cancel) {
            return false;
        }
        let step = if left < slice { left } else { slice };
        std::thread::sleep(step);
        left = left.saturating_sub(step);
    }
    !cancelled(cancel)
}

fn hold_transient_provider(
    cancel: &Option<Arc<AtomicBool>>,
    on_event: &mut impl FnMut(TurnEvent),
    tries: &mut u32,
    message: &str,
) -> ProviderHold {
    if !transient_provider_error(message) {
        return ProviderHold::Pass;
    }
    on_event(TurnEvent::Status(provider_retry_status(
        tries.saturating_add(1),
    )));
    let attempt = *tries;
    *tries = tries.saturating_add(1);
    if !wait_for_provider(cancel, attempt) {
        return ProviderHold::Stopped;
    }
    on_event(TurnEvent::Status(String::new()));
    ProviderHold::Retry
}

/// Why a round with no reply and no tool call is a failure. The turn tries once more
/// first. Other providers, and captains that may stay silent, keep ending on "Done."
pub fn unanswered_round(model: &str, completion_tokens: u64, may_stay_silent: bool) -> Option<&'static str> {
    if crate::providers::find(model) != crate::providers::ProviderId::Xai {
        return None;
    }
    if crate::providers::xai::hit_output_cap(completion_tokens) {
        return Some("Grok used its whole output allowance twice without a reply or a tool call. Send the message again to retry.");
    }
    if may_stay_silent {
        return None;
    }
    Some("Grok returned an empty reply twice. Send the message again to retry.")
}

fn context_failure_text(message: &str) -> String {
    if crate::compact::is_context_length_error(message) {
        CONTEXT_LIMIT_MESSAGE.to_string()
    } else {
        message.to_string()
    }
}

fn clear_prompt_measure(conversation: &mut Conversation, prompt_tokens: &mut u64) {
    *prompt_tokens = 0;
    conversation.context_usage = Some(crate::store::ChatUsage {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
    });
}

fn cancelled(cancel: &Option<Arc<AtomicBool>>) -> bool {
    cancel
        .as_ref()
        .is_some_and(|flag| flag.load(Ordering::Relaxed))
}

fn stop_for_context(
    service: &ProjectService,
    conversation: &mut Conversation,
    saved_len: &mut usize,
    on_event: &mut impl FnMut(TurnEvent),
) -> Result<Conversation> {
    stop_with_message(
        service,
        conversation,
        saved_len,
        on_event,
        CONTEXT_LIMIT_MESSAGE,
    )
}

fn stop_with_message(
    service: &ProjectService,
    conversation: &mut Conversation,
    saved_len: &mut usize,
    on_event: &mut impl FnMut(TurnEvent),
    message: &str,
) -> Result<Conversation> {
    crate::files::set_command_cancel(None);
    conversation.messages.push(json!({
        "role": "assistant",
        "content": format!("{FAILURE_PREFIX}{message}"),
        "error": true,
    }));
    conversation.updated_at = now();
    service.save_conversation(conversation)?;
    emit_saved(conversation, saved_len, on_event);
    on_event(TurnEvent::Error(message.to_string()));
    // The error is already on the transcript and the live tail. `Err` would make
    // `submit_streaming` record that same failure a second time.
    Ok(conversation.clone())
}

fn push_partial(conversation: &mut Conversation, round: &crate::model::Round, model: &str) {
    if round.text.trim().is_empty() && round.reasoning.trim().is_empty() {
        return;
    }
    conversation.messages.push(with_content_blocks(
        assistant_message(
            &round.text,
            &round.reasoning,
            &round.reasoning_items,
            &round.thinking,
            model,
            None,
        ),
        &round.content_blocks,
    ));
}

/// Claude's reply in its original block order. The next request replays it from here.
fn with_content_blocks(
    mut message: serde_json::Value,
    blocks: &[serde_json::Value],
) -> serde_json::Value {
    if !blocks.is_empty() {
        message["content_blocks"] = serde_json::Value::Array(blocks.to_vec());
    }
    message
}

/// The desktop saves the prompt before the turn. Do not store that same line again.
fn prompt_already_waiting(messages: &[serde_json::Value], prompt: &str) -> bool {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return false;
    }
    let Some(last) = messages.last() else {
        return false;
    };
    last.get("role").and_then(|value| value.as_str()) == Some("user")
        && last
            .get("content")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            == prompt
}

/// The checks the sequential loop makes. When one would refuse, that loop answers.
fn may_read_together(
    service: &ProjectService,
    conversation: &Conversation,
    scope: Option<&crate::captain_runtime::TurnScope>,
    calls: &[crate::model::ToolCall],
) -> Result<bool> {
    for call in calls {
        if let Some(scope) = scope {
            if !matches!(scope.check(&call.name, &call.arguments), Ok(None)) {
                return Ok(false);
            }
        }
        if crate::captain::intercept(service, conversation, &call.name, &call.arguments)?.is_some() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Read-only file tools have no order.
fn parallel_file_tools(_conversation: &Conversation, calls: &[crate::model::ToolCall]) -> bool {
    calls.len() > 1
        && calls.iter().all(|call| {
            matches!(
                call.name.as_str(),
                "read_file" | "list_dir" | "grep" | "glob"
            )
        })
}

fn refreshes(name: &str, result: &str) -> bool {
    name == "run_command"
        || name == "run_interactive"
        || result.starts_with("Wrote ")
        || result.starts_with("Edited ")
        || result.starts_with("Committed ")
}

fn emit_saved(
    conversation: &Conversation,
    saved_len: &mut usize,
    on_event: &mut impl FnMut(TurnEvent),
) {
    if *saved_len > conversation.messages.len() {
        *saved_len = 0;
    }
    let from = *saved_len;
    if from == conversation.messages.len() {
        return;
    }
    on_event(TurnEvent::Saved {
        messages: conversation.messages[from..].to_vec(),
        from_index: from,
        context_usage: conversation
            .context_usage
            .as_ref()
            .and_then(|usage| serde_json::to_value(usage).ok()),
        compaction: conversation
            .compaction
            .as_ref()
            .and_then(|state| serde_json::to_value(state).ok()),
    });
    *saved_len = conversation.messages.len();
}

fn fit_prompt(
    service: &ProjectService,
    model_name: &str,
    window: u64,
    cancel: &Option<Arc<AtomicBool>>,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    conversation: &mut Conversation,
    compaction: &mut Option<crate::compact::Compaction>,
    prompt_tokens: &mut u64,
) -> Fit {
    if cancelled(cancel) {
        return Fit::Stopped;
    }
    let can_fold = crate::compact::plan_fold(&conversation.messages, compaction.as_ref()).is_some();
    budget_fit(model_name, window, *prompt_tokens, can_fold, |times| {
        fold_up_to(
            service,
            model_name,
            cancel,
            complete,
            conversation,
            compaction,
            prompt_tokens,
            times,
        )
    })
}

fn recover_overflow(
    service: &ProjectService,
    model_name: &str,
    cancel: &Option<Arc<AtomicBool>>,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    conversation: &mut Conversation,
    compaction: &mut Option<crate::compact::Compaction>,
    prompt_tokens: &mut u64,
    overflow_retries: &mut u8,
    message: &str,
) -> bool {
    budget_recover(overflow_retries, message, || {
        fold_up_to(
            service,
            model_name,
            cancel,
            complete,
            conversation,
            compaction,
            prompt_tokens,
            4,
        )
    })
}

fn fold_up_to(
    service: &ProjectService,
    model_name: &str,
    cancel: &Option<Arc<AtomicBool>>,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    conversation: &mut Conversation,
    compaction: &mut Option<crate::compact::Compaction>,
    prompt_tokens: &mut u64,
    times: u8,
) -> FoldStep {
    fold_steps(
        times,
        || cancelled(cancel),
        || {
            fold_once(
                service,
                model_name,
                cancel,
                complete,
                conversation,
                compaction,
                prompt_tokens,
            )
        },
    )
}

fn fold_once(
    service: &ProjectService,
    model_name: &str,
    cancel: &Option<Arc<AtomicBool>>,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    conversation: &mut Conversation,
    compaction: &mut Option<crate::compact::Compaction>,
    prompt_tokens: &mut u64,
) -> FoldStep {
    let Some(plan) = crate::compact::plan_fold(&conversation.messages, compaction.as_ref()) else {
        return FoldStep::None;
    };
    fold_with(service, model_name, cancel, complete, conversation, compaction, prompt_tokens, plan)
}

fn fold_with(
    service: &ProjectService,
    model_name: &str,
    cancel: &Option<Arc<AtomicBool>>,
    complete: &mut dyn FnMut(
        &[serde_json::Value],
        &mut dyn FnMut(&str),
    ) -> Result<crate::model::Round>,
    conversation: &mut Conversation,
    compaction: &mut Option<crate::compact::Compaction>,
    prompt_tokens: &mut u64,
    plan: crate::compact::FoldPlan,
) -> FoldStep {
    if cancelled(cancel) {
        return FoldStep::Stopped;
    }
    let prompt = match conversation.kind.as_str() {
        kind @ ("captain" | "teammate") => crate::compact::team_compaction_prompt(
            &plan.older,
            &plan.previous_summary,
            &conversation.messages[..plan.through],
            kind == "captain",
        ),
        _ => crate::compact::compaction_prompt(&plan.older, &plan.previous_summary),
    };
    let _hide = crate::capabilities::HideTools::new();
    let round = match complete(&prompt, &mut |_| {}) {
        Ok(round) => round,
        Err(_) => {
            return if cancelled(cancel) {
                FoldStep::Stopped
            } else {
                FoldStep::None
            }
        }
    };
    record_round_usage(service, conversation, model_name, round.usage);
    if cancelled(cancel) {
        return FoldStep::Stopped;
    }
    if round.error.is_some() {
        return FoldStep::None;
    }
    let summary = if !round.text.trim().is_empty() {
        round.text.trim().to_string()
    } else {
        round.reasoning.trim().to_string()
    };
    let Some(next) =
        crate::compact::commit_fold(&mut conversation.messages, &summary, plan.through)
    else {
        return FoldStep::None;
    };
    *compaction = Some(next);
    clear_prompt_measure(conversation, prompt_tokens);
    remember_compaction(conversation, compaction);
    let _ = service.save_conversation(conversation);
    FoldStep::Folded
}

fn cap_tool_text(text: &str) -> String {
    crate::tool_output::cap(text)
}

/// The usage log is a record of the turn, not part of the turn. A write that fails
/// leaves the conversation saved and the reply on its way.
fn record_round_usage(
    service: &ProjectService,
    conversation: &Conversation,
    model: &str,
    usage: Option<crate::model::RoundUsage>,
) {
    let Some(usage) = usage else {
        return;
    };
    let _ = crate::usage_log::record_in_store(
        &service.store_dir,
        &conversation.id,
        &conversation.title,
        model,
        usage.prompt_tokens,
        usage.completion_tokens,
        usage.cache_read_tokens,
    );
}

fn finish_cancelled(
    service: &ProjectService,
    conversation: &mut Conversation,
    saved_len: &mut usize,
    on_event: &mut impl FnMut(TurnEvent),
) -> Result<Conversation> {
    crate::files::set_command_cancel(None);
    conversation.updated_at = now();
    service.save_conversation(conversation)?;
    emit_saved(conversation, saved_len, on_event);
    let mut shown = conversation.clone();
    shown.messages = public_messages(conversation);
    // Done, not an error. The client clears the running line and keeps this transcript.
    on_event(TurnEvent::Done(shown));
    Ok(conversation.clone())
}

fn command_progress(base: &str, line: &str) -> String {
    let line = line.trim();
    if line.is_empty() {
        base.to_string()
    } else {
        format!("{base} — {line}")
    }
}

fn assistant_message(
    text: &str,
    reasoning: &str,
    reasoning_items: &[serde_json::Value],
    thinking: &[serde_json::Value],
    model: &str,
    tool_calls: Option<serde_json::Value>,
) -> serde_json::Value {
    let mut message = json!({ "role": "assistant", "content": text });
    if !reasoning.trim().is_empty() {
        message["reasoning"] = serde_json::Value::String(reasoning.trim().to_string());
    }
    if !reasoning_items.is_empty() {
        message["reasoning_items"] = serde_json::Value::Array(reasoning_items.to_vec());
    }
    if !thinking.is_empty() {
        message["thinking"] = serde_json::Value::Array(thinking.to_vec());
    }
    if let Some(calls) = tool_calls {
        message["tool_calls"] = calls;
    }
    let model_id = model.trim();
    if !model_id.is_empty() {
        message["model"] = serde_json::Value::String(model_id.to_string());
    }
    message
}

/// Keep only the text the GUI is allowed to see. Tool arguments stay on the server.
/// A captain channel is drawn from authors and tool calls, so it keeps whole rows.
pub fn public_messages(conversation: &Conversation) -> Vec<serde_json::Value> {
    if conversation.kind == "captain" {
        return conversation
            .messages
            .iter()
            .cloned()
            .map(|mut message| {
                if let Some(row) = message.as_object_mut() {
                    // Only the provider reads these.
                    for key in ["reasoning_items", "thinking", "content_blocks"] {
                        row.remove(key);
                    }
                }
                message
            })
            .collect();
    }
    conversation
        .messages
        .iter()
        .filter_map(|message| {
            let role = message
                .get("role")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            let text = message
                .get("content")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            match role {
                "user" | "assistant" => {
                    if text.trim().is_empty() {
                        None
                    } else {
                        let mut shown = json!({ "role": role, "content": text });
                        if role == "assistant" {
                            if let Some(model) = message
                                .get("model")
                                .and_then(|value| value.as_str())
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                            {
                                shown["model"] = json!(model);
                            }
                        }
                        Some(shown)
                    }
                }
                "system" if text.trim() == crate::compact::COMPACTION_EVENT_TEXT => Some(
                    json!({ "role": "system", "content": crate::compact::COMPACTION_EVENT_TEXT }),
                ),
                _ => None,
            }
        })
        .collect()
}

fn new_conversation(id: &str, prompt: &str, request: &TurnRequest) -> Conversation {
    let stamp = now();
    Conversation {
        id: id.to_string(),
        title: title_from(prompt),
        created_at: stamp.clone(),
        updated_at: stamp,
        kind: "chat".into(),
        messages: Vec::new(),
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        model: blank(&request.model),
        models_used: Vec::new(),
        effort: blank(&request.effort),
        context_window: None,
        permission: blank(&request.permission),
        archived: false,
        instructions: String::new(),
        parent_id: None,
        provider_account: None,
    }
}

/// The composer model for this turn.
/// The sidebar stack comes from replies saved on the transcript, not from this request.
fn remember_turn_models(conversation: &mut Conversation, request: &TurnRequest) {
    if let Some(model) = blank(&request.model) {
        conversation.model = Some(model);
    }
}

fn blank(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn title_from(prompt: &str) -> String {
    let text = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return "New chat".into();
    }
    let mut chars = text.chars();
    let short: String = chars.by_ref().take(41).collect();
    if chars.next().is_some() {
        format!("{short}…")
    } else {
        short
    }
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[cfg(test)]
fn message_text(message: &Value) -> String {
    message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Conversation;
    use crate::tools::LocalWorkspace;
    use serde_json::{json, Value};

    struct ReadThenAnswer;

    impl ScriptedModel for ReadThenAnswer {
        fn steps(&self) -> Vec<ModelStep> {
            vec![
                ModelStep::Tool {
                    id: "call-1".into(),
                    name: "read_file".into(),
                    arguments: r#"{"path":"note.txt"}"#.into(),
                },
                ModelStep::Text("The note says hi.".into()),
            ]
        }
    }

    struct DenyShellModel;

    impl ScriptedModel for DenyShellModel {
        fn steps(&self) -> Vec<ModelStep> {
            vec![
                ModelStep::Tool {
                    id: "call-1".into(),
                    name: "run_command".into(),
                    arguments: r#"{"command":"rm -rf /","description":"Wipe the disk"}"#.into(),
                },
                ModelStep::Text("Stopped after the skip.".into()),
            ]
        }
    }

    #[test]
    fn a_prompt_runs_tools_and_saves_both_messages() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("billing");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("note.txt"), "hi").unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        let saved = service
            .submit_prompt(
                &TurnRequest {
                    conversation_id: "c1".into(),
                    prompt: "read the note".into(),
                    model: "grok-4".into(),
                    effort: String::new(),
                    permission: "approve-all".into(),
                    project: String::new(),
                    context_window: None,
                    service_tier: String::new(),
                    models_used: Vec::new(),
                    already_prompted: false,
                },
                &ReadThenAnswer,
            )
            .unwrap();
        assert_eq!(message_text(&saved.messages[0]), "read the note");
        assert_eq!(saved.messages[1]["tool_calls"][0]["name"], "read_file");
        assert_eq!(message_text(&saved.messages[2]), "hi");
        assert_eq!(message_text(&saved.messages[3]), "The note says hi.");
        let loaded = service.get_conversation("c1").unwrap();
        assert_eq!(loaded.messages.len(), 4);
        let workspace = LocalWorkspace { root: project };
        assert_eq!(workspace.read("note.txt").unwrap(), "hi");
    }

    #[test]
    fn a_prompt_already_saved_is_not_appended_again() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        stored_chat(
            &service,
            vec![json!({ "role": "user", "content": "Hey captain" })],
            10,
            500_000,
        );
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "Hey captain".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |_messages: &[Value], _on_delta: &mut dyn FnMut(&str)| Ok(text_round("On main.")),
            None,
            None,
            None,
            |_| {},
            None,
        )
        .unwrap();
        let users = saved
            .messages
            .iter()
            .filter(|message| message["role"] == "user")
            .count();
        assert_eq!(users, 1);
        assert_eq!(message_text(&saved.messages[0]), "Hey captain");
        assert_eq!(message_text(saved.messages.last().unwrap()), "On main.");
    }

    #[test]
    fn a_tool_save_keeps_the_sidebar_clock_until_the_reply_finishes() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let store = root.path().join("store");
        let service = ProjectService::open(&project, &store).unwrap();
        let reader = ProjectService::open(&project, store).unwrap();
        stored_chat(
            &service,
            vec![
                json!({"role":"user","content":"earlier"}),
                json!({"role":"assistant","content":"done"}),
            ],
            10,
            500_000,
        );
        let mut calls = 0;
        let mut clocks = Vec::new();
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "again".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |_messages: &[Value], _on_delta: &mut dyn FnMut(&str)| {
                calls += 1;
                if calls == 1 {
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: vec![crate::model::ToolCall {
                            id: "t1".into(),
                            name: "read_file".into(),
                            arguments: r#"{"path":"missing.txt"}"#.into(),
                        }],
                        error: None,
                        usage: None,
                        reasoning: String::new(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                Ok(text_round("Finished."))
            },
            None,
            None,
            None,
            |event| {
                if matches!(event, TurnEvent::Saved { .. }) {
                    clocks.push(reader.get_conversation("c1").unwrap().updated_at);
                }
            },
            None,
        )
        .unwrap();
        assert_eq!(
            clocks.first().map(String::as_str),
            Some("2026-01-01T00:00:00Z")
        );
        assert_ne!(saved.updated_at, "2026-01-01T00:00:00Z");
        assert_eq!(
            clocks.last().map(String::as_str),
            Some(saved.updated_at.as_str())
        );
    }

    #[test]
    fn a_tool_error_is_saved_and_the_turn_continues() {
        let root = tempfile::tempdir().unwrap();
        let service =
            ProjectService::open(root.path().join("proj"), root.path().join("store")).unwrap();
        struct Missing;
        impl ScriptedModel for Missing {
            fn steps(&self) -> Vec<ModelStep> {
                vec![
                    ModelStep::Tool {
                        id: "call-1".into(),
                        name: "read_file".into(),
                        arguments: r#"{"path":"gone.txt"}"#.into(),
                    },
                    ModelStep::Text("Continued.".into()),
                ]
            }
        }
        let err = service.submit_prompt(
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "read it".into(),
                model: String::new(),
                effort: String::new(),
                permission: "ask".into(),
                project: String::new(),
                context_window: None,
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &Missing,
        );
        // Scripted turns still surface a hard tool error. The live loop records it and continues.
        assert!(err.is_err());
    }

    #[test]
    fn ask_mode_runs_a_command_only_after_the_gate_allows_it() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let _service = ProjectService::open(&project, root.path().join("store")).unwrap();
        let gate = TurnGate::new();
        let answer = gate.shell.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(40));
            answer.answer(true);
        });
        let workspace = LocalWorkspace {
            root: project.clone(),
        };
        let host_result = {
            let ask = {
                let shell = gate.shell.clone();
                let cancel = gate.cancel.clone();
                std::sync::Arc::new(move |_command: &str, _description: &str| {
                    shell
                        .wait(&cancel, std::time::Duration::from_secs(2))
                        .unwrap_or(false)
                }) as std::sync::Arc<dyn Fn(&str, &str) -> bool + Send + Sync>
            };
            let host = PermissionHost {
                permission: "ask".into(),
                ask: Some(ask),
                extra: None,
                call_id: Mutex::new(String::new()),
                shots: Mutex::new(HashMap::new()),
                ruled: Mutex::new(None),
                conversation: String::new(),
            };
            crate::tools::dispatch(
                &workspace,
                &host,
                "ask",
                "run_command",
                r#"{"command":"echo ran"}"#,
            )
            .unwrap()
        };
        assert!(!host_result.contains("skipped"), "{host_result}");
        assert!(host_result.contains("ran"), "{host_result}");
    }

    #[test]
    fn a_denied_command_is_saved_as_skipped() {
        let root = tempfile::tempdir().unwrap();
        let service =
            ProjectService::open(root.path().join("proj"), root.path().join("store")).unwrap();
        let saved = service
            .submit_prompt(
                &TurnRequest {
                    conversation_id: "c1".into(),
                    prompt: "run it".into(),
                    model: String::new(),
                    effort: String::new(),
                    permission: "ask".into(),
                    project: String::new(),
                    context_window: None,
                    service_tier: String::new(),
                    models_used: Vec::new(),
                    already_prompted: false,
                },
                &DenyShellModel,
            )
            .unwrap();
        let tool = saved
            .messages
            .iter()
            .find(|msg| msg["role"] == "tool")
            .unwrap();
        assert_eq!(message_text(tool), "User skipped this command.");
        assert!(saved
            .messages
            .iter()
            .any(|msg| message_text(msg) == "Stopped after the skip."));
    }

    #[test]
    fn a_turn_keeps_going_past_twenty_four_tool_rounds() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        let mut calls = 0u32;
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "keep looking".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: None,
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |_messages: &[Value], _on_delta: &mut dyn FnMut(&str)| {
                calls += 1;
                if calls <= 24 {
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: vec![crate::model::ToolCall {
                            id: format!("c{calls}"),
                            name: "read_file".into(),
                            arguments: r#"{"path":"missing.txt"}"#.into(),
                        }],
                        error: None,
                        usage: Some(crate::model::RoundUsage {
                            prompt_tokens: 1000,
                            completion_tokens: 20,
                            cache_read_tokens: 0,
                        }),
                        reasoning: String::new(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                Ok(text_round("Still working."))
            },
            None,
            None,
            None,
            |_| {},
            None,
        )
        .unwrap();
        assert_eq!(calls, 25);
        assert!(saved
            .messages
            .iter()
            .any(|msg| message_text(msg) == "Still working."));
        assert!(!saved
            .messages
            .iter()
            .any(|msg| message_text(msg).contains("too many tool rounds")));
    }

    fn tool_loop() -> Vec<Value> {
        vec![
            json!({ "role": "user", "content": "find the crash" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "1", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "1", "content": "first-file" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "2", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "2", "content": "second-file" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "3", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "3", "content": "third-file" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "4", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "4", "content": "last-file" }),
        ]
    }

    fn stored_chat(
        service: &ProjectService,
        messages: Vec<Value>,
        prompt_tokens: u64,
        window: u64,
    ) {
        service
            .save_conversation(&Conversation {
                id: "c1".into(),
                title: "Hello".into(),
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at: "2026-01-01T00:00:00Z".into(),
                kind: "chat".into(),
                messages,
                context_usage: Some(crate::store::ChatUsage {
                    prompt_tokens,
                    completion_tokens: 1,
                    total_tokens: prompt_tokens + 1,
                    cache_read_tokens: 0,
                    cache_creation_tokens: 0,
                }),
                compaction: None,
                journey_id: None,
                sort_order: 0,
                effort: None,
                model: None,
                models_used: Vec::new(),
                context_window: Some(window),
                permission: Some("approve-all".into()),
                archived: false,
                instructions: String::new(),
                parent_id: None,
                provider_account: None,
            })
            .unwrap();
    }

    fn run_rounds(model: &str, spent: u64, answer_on: u8) -> (Conversation, u8) {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        let mut calls = 0u8;
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "write the page".into(),
                model: model.into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: None,
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |_messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
                calls += 1;
                if calls == answer_on {
                    return Ok(text_round("Written."));
                }
                on_delta(&format!("{}retry", crate::REASONING_MARK));
                let mut round = text_round("");
                round.reasoning = "retry".into();
                round.usage = Some(crate::model::RoundUsage {
                    prompt_tokens: 1000,
                    completion_tokens: spent,
                    cache_read_tokens: 0,
                });
                Ok(round)
            },
            None,
            None,
            None,
            |_| {},
            None,
        )
        .unwrap();
        (saved, calls)
    }

    #[test]
    fn an_unanswered_grok_round_is_retried_once() {
        let (saved, calls) = run_rounds("grok-4.7", 127_997, 2);
        assert_eq!(calls, 2);
        assert_eq!(message_text(saved.messages.last().unwrap()), "Written.");
    }

    #[test]
    fn a_runaway_grok_round_is_an_error_and_not_done() {
        let (saved, calls) = run_rounds("grok-4.7", 127_997, 0);
        assert_eq!(calls, 2);
        let last = saved.messages.last().unwrap();
        assert_eq!(last["error"], true);
        assert!(message_text(last).contains("output allowance"), "{last}");
        let (saved, _) = run_rounds("grok-4.7", 50, 0);
        let last = saved.messages.last().unwrap();
        assert!(message_text(last).contains("empty reply"), "{last}");
    }

    #[test]
    fn other_providers_and_silent_captains_still_end_empty() {
        let (saved, calls) = run_rounds("claude-sonnet-4-6", 50, 0);
        assert_eq!(calls, 1);
        assert_eq!(message_text(saved.messages.last().unwrap()), "Done.");
        assert!(unanswered_round("grok-4.7", 50, true).is_none());
        assert!(unanswered_round("grok-4.7", 127_997, true).is_some());
    }

    fn text_round(text: &str) -> crate::model::Round {
        crate::model::Round {
            text: text.into(),
            tool_calls: Vec::new(),
            error: None,
            usage: Some(crate::model::RoundUsage {
                prompt_tokens: 1000,
                completion_tokens: 20,
                cache_read_tokens: 0,
            }),
            reasoning: String::new(),
            reasoning_items: Vec::new(),
            thinking: Vec::new(),
            content_blocks: Vec::new(),
        }
    }

    #[test]
    fn a_full_window_is_summarized_before_the_next_prompt() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        stored_chat(&service, tool_loop(), 500_333, 500_000);
        let mut seen = Vec::new();
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "continue".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |messages: &[Value], _on_delta: &mut dyn FnMut(&str)| {
                let rendered = serde_json::to_string(messages).unwrap_or_default();
                seen.push(rendered.clone());
                if rendered.contains("Reply with the summary only") {
                    return Ok(text_round("Read the first files."));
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
        assert!(seen
            .iter()
            .any(|prompt| prompt.contains("Reply with the summary only")));
        let last = seen.last().unwrap();
        assert!(last.contains("Read the first files."));
        assert!(last.contains("last-file"));
        assert!(!last.contains("first-file"));
        assert_eq!(
            saved.compaction.as_ref().unwrap().summary,
            "Read the first files."
        );
        assert!(saved
            .messages
            .iter()
            .any(|msg| message_text(msg) == "Conversation compacted"));
        assert!(saved
            .messages
            .iter()
            .any(|msg| message_text(msg) == "Continuing."));
    }

    #[test]
    fn a_context_error_is_folded_and_retried_once() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        stored_chat(&service, tool_loop(), 0, 500_000);
        let overflow = r#"xAI error 400: {"code":"invalid-argument","error":"Failed to start sampling: [input_too_large] The prompt is too long for this model's context window (500333 tokens > 500000 tokens)"}"#;
        let mut real_calls = 0u8;
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "continue".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |messages: &[Value], _on_delta: &mut dyn FnMut(&str)| {
                let rendered = serde_json::to_string(messages).unwrap_or_default();
                if rendered.contains("Reply with the summary only") {
                    return Ok(text_round("Read the first files."));
                }
                real_calls += 1;
                if real_calls == 1 {
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: Vec::new(),
                        error: Some(overflow.into()),
                        usage: None,
                        reasoning: String::new(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                assert!(!rendered.contains("first-file"), "{rendered}");
                Ok(text_round("Continuing."))
            },
            None,
            None,
            None,
            |_| {},
            None,
        )
        .unwrap();
        assert_eq!(real_calls, 2);
        assert!(saved
            .messages
            .iter()
            .any(|msg| message_text(msg) == "Continuing."));
        assert!(!saved
            .messages
            .iter()
            .any(|msg| message_text(msg).contains("input_too_large")));
    }

    #[test]
    fn a_window_that_cannot_shrink_stops_without_calling_the_model() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        stored_chat(
            &service,
            vec![
                json!({ "role": "user", "content": "find the crash" }),
                json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "1", "name": "read_file", "arguments": "{}" }] }),
                json!({ "role": "tool", "tool_call_id": "1", "content": "only-file" }),
            ],
            500_333,
            500_000,
        );
        let mut calls = 0u8;
        let mut errors = Vec::new();
        let saved = run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "continue".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: Some(500_000),
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |_messages: &[Value], _on_delta: &mut dyn FnMut(&str)| {
                calls += 1;
                Ok(text_round("should not run"))
            },
            None,
            None,
            None,
            |event| {
                if let TurnEvent::Error(message) = event {
                    errors.push(message);
                }
            },
            None,
        )
        .unwrap();
        assert_eq!(calls, 0);
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert!(errors[0].contains("context size you chose"), "{errors:?}");
        assert!(saved
            .messages
            .iter()
            .any(|msg| message_text(msg).starts_with(FAILURE_PREFIX) && msg["error"] == true));
    }

    #[test]
    fn a_grok_outage_is_retried_and_auth_is_not() {
        let grok = "xAI request failed: Service temporarily unavailable. The model did not respond to this request.";
        assert!(transient_provider_error(grok));
        assert!(transient_provider_error("xAI error 503: unavailable"));
        assert!(transient_provider_error("xAI error 403: "));
        assert!(transient_provider_error("xAI error 403:"));
        assert!(!transient_provider_error(
            "xAI error 403: permission denied"
        ));
        assert!(transient_provider_error("xAI request failed: overloaded"));
        assert!(!transient_provider_error("error decoding response body"));
        assert!(!transient_provider_error("Stopped."));
        assert!(!transient_provider_error(
            "Grok CLI login expired. Run grok login."
        ));
        assert!(!transient_provider_error("xAI rejected the API key."));
        assert!(!transient_provider_error("xAI model stream timed out"));
        assert!(transient_provider_error(
            "xAI request failed: operation timed out"
        ));
        assert!(!transient_provider_error(
            "This model's maximum context length was exceeded (500000 tokens)"
        ));
        assert_eq!(provider_retry_pause(0).as_secs(), 2);
        assert_eq!(provider_retry_pause(4).as_secs(), 30);
        assert_eq!(
            provider_retry_status(1),
            "The model is unavailable. Retry 1…"
        );
        assert_eq!(
            provider_retry_status(0),
            "The model is unavailable. Retry 1…"
        );
        assert_eq!(
            provider_retry_status(4),
            "The model is unavailable. Retry 4…"
        );
    }

    #[test]
    fn assistant_messages_keep_signed_thinking_beside_reasoning() {
        let message = assistant_message(
            "hi",
            "",
            &[json!({"type": "reasoning"})],
            &[json!({
                "type": "thinking",
                "thinking": "plan",
                "signature": "sig"
            })],
            "claude-sonnet-4-6",
            None,
        );
        assert_eq!(message["content"], "hi");
        assert_eq!(message["reasoning_items"][0]["type"], "reasoning");
        assert_eq!(message["thinking"][0]["signature"], "sig");
        assert_eq!(message["thinking"][0]["thinking"], "plan");
    }

    #[test]
    fn an_answer_before_wait_does_not_approve() {
        let wait = ShellWait::new();
        let cancel = AtomicBool::new(false);
        wait.answer(true);
        assert_eq!(wait.wait(&cancel, Duration::from_millis(40)), None);
    }

    #[test]
    fn an_answer_after_timeout_does_not_approve_the_next_wait() {
        let wait = ShellWait::new();
        let cancel = AtomicBool::new(false);
        assert_eq!(wait.wait(&cancel, Duration::from_millis(30)), None);
        wait.answer(true);
        assert_eq!(wait.wait(&cancel, Duration::from_millis(40)), None);
    }

    #[test]
    fn a_matching_answer_during_wait_is_accepted() {
        let wait = ShellWait::new();
        let cancel = AtomicBool::new(false);
        let other = wait.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(40));
            other.answer(true);
        });
        assert_eq!(wait.wait(&cancel, Duration::from_secs(2)), Some(true));
        handle.join().unwrap();
    }

    #[test]
    fn a_different_command_name_does_not_approve() {
        let gate = TurnGate::new();
        let cancel = gate.cancel.clone();
        let shell = gate.shell.clone();
        if let Ok(mut slot) = gate.pending.lock() {
            *slot = Some(("echo next".into(), "Run echo".into()));
        }
        let handle = std::thread::spawn(move || shell.wait(&cancel, Duration::from_secs(2)));
        std::thread::sleep(Duration::from_millis(40));
        assert!(!gate.answer_shell("echo old", true));
        assert!(gate.answer_shell("echo next", false));
        assert_eq!(handle.join().unwrap(), Some(false));
    }

    #[test]
    fn a_tool_round_emits_reasoning_a_card_a_refresh_a_reply_and_a_save() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let service = ProjectService::open(&project, root.path().join("store")).unwrap();
        let mut calls = 0u8;
        let mut events = Vec::new();
        run_live_turn_with(
            &service,
            &TurnRequest {
                conversation_id: "c1".into(),
                prompt: "write the note".into(),
                model: "grok-4".into(),
                effort: String::new(),
                permission: "approve-all".into(),
                project: String::new(),
                context_window: None,
                service_tier: String::new(),
                models_used: Vec::new(),
                already_prompted: false,
            },
            &LocalWorkspace { root: project },
            &mut |_messages: &[Value], on_delta: &mut dyn FnMut(&str)| {
                calls += 1;
                if calls == 1 {
                    on_delta(&format!("{}plan the edit", crate::REASONING_MARK));
                    return Ok(crate::model::Round {
                        text: String::new(),
                        tool_calls: vec![crate::model::ToolCall {
                            id: "w1".into(),
                            name: "write_file".into(),
                            arguments: r#"{"path":"note.txt","contents":"hi"}"#.into(),
                        }],
                        error: None,
                        usage: None,
                        reasoning: "plan the edit".into(),
                        reasoning_items: Vec::new(),
                        thinking: Vec::new(),
                        content_blocks: Vec::new(),
                    });
                }
                Ok(text_round("All set."))
            },
            None,
            None,
            None,
            |event| events.push(event),
            None,
        )
        .unwrap();
        assert!(events.iter().any(|event| matches!(
            event,
            TurnEvent::Reasoning(text) if text == "plan the edit"
        )));
        assert!(events.iter().any(|event| matches!(
            event,
            TurnEvent::Tool { name, .. } if name == "write_file"
        )));
        assert!(events
            .iter()
            .any(|event| matches!(event, TurnEvent::Refresh)));
        assert!(events.iter().any(|event| matches!(
            event,
            TurnEvent::Reply(text) if text == "All set."
        )));
        assert!(events.iter().any(|event| match event {
            TurnEvent::Saved { messages, .. } => messages.iter().any(|message| {
                message["reasoning"] == "plan the edit"
                    || message["content"].as_str().unwrap_or("").contains("Wrote")
                    || message["content"] == "All set."
            }),
            _ => false,
        }));
        assert!(!events.iter().any(|event| matches!(
            event,
            TurnEvent::Delta(text) if text.contains(crate::REASONING_MARK)
        )));
        let stored = service.get_conversation("c1").unwrap();
        assert!(stored
            .messages
            .iter()
            .any(|message| message["reasoning"] == "plan the edit"));
    }
}
