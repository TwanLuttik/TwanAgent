/// The desktop's answer to a `start_task` for a project on another machine.
#[derive(Clone)]
pub struct TaskWait {
    slot: Arc<(Mutex<Option<TaskAnswer>>, Condvar)>,
}

impl TaskWait {
    pub fn new() -> Self {
        Self {
            slot: Arc::new((Mutex::new(None), Condvar::new())),
        }
    }

    pub fn answer(&self, answer: TaskAnswer) {
        if let Ok(mut slot) = self.slot.0.lock() {
            *slot = Some(answer);
        }
        self.slot.1.notify_all();
    }

    pub fn wait(&self, cancel: &AtomicBool, timeout: Duration) -> Option<TaskAnswer> {
        let Ok(mut slot) = self.slot.0.lock() else {
            return None;
        };
        let started = std::time::Instant::now();
        loop {
            if let Some(answer) = slot.take() {
                return Some(answer);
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
                .wait_timeout(slot, left.min(Duration::from_millis(200)))
                .unwrap_or_else(|err| err.into_inner());
            slot = next;
        }
    }
}

/// Claim the one turn for this bot. None when a turn is already running.
pub fn claim_bot(id: &str) -> Option<Arc<crate::turn::TurnGate>> {
    crate::session::try_begin_turn(id)
}

pub fn release_bot(id: &str, gate: &Arc<crate::turn::TurnGate>) {
    crate::session::forget_gate(id, gate);
}

/// Stop the turn that is running for this bot. A missing turn is already stopped.
pub fn cancel_bot(id: &str) {
    if let Some(gate) = crate::session::gate_for(id) {
        gate.cancel.store(true, Ordering::Relaxed);
    }
}

/// Answer the `start_task` that is waiting, and only when the nonce matches.
pub fn answer_task(bot_id: &str, nonce: u64, answer: TaskAnswer) -> bool {
    crate::session::gate_for(bot_id).is_some_and(|gate| gate.answer_task(nonce, answer))
}

struct NoShell;

impl ToolHost for NoShell {
    fn allow_shell(&self, _command: &str) -> bool {
        false
    }
}

fn tool_arg(arguments: &str, key: &str) -> String {
    serde_json::from_str::<Value>(arguments)
        .ok()
        .and_then(|value| value.get(key).and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default()
}

fn remember_task(record: &mut BotRecord, task: BotTask) {
    if record.tasks.iter().any(|row| row.id == task.id) {
        return;
    }
    record.tasks.push(task);
}

/// Run one bot tool. A project on another machine is handed to `on_frame`, and this waits.
pub fn run_tool(
    data_dir: &Path,
    record: &mut BotRecord,
    catalog: &[CatalogProject],
    name: &str,
    arguments: &str,
    cancel: &AtomicBool,
    gate: &crate::turn::TurnGate,
    start_here: &mut dyn FnMut(&CatalogProject, &str, &str, &BotRecord) -> Result<TaskAnswer>,
    on_frame: &mut dyn FnMut(&ServerFrame),
) -> String {
    match name {
        "list_dir" | "read_file" | "write_file" | "edit_file" => {
            file_tool(data_dir, &record.id, name, arguments)
        }
        "start_task" => start_task_tool(
            data_dir, record, catalog, arguments, cancel, gate, start_here, on_frame,
        ),
        other => format!("Error: {other} is not available in a bot thread."),
    }
}

fn file_tool(data_dir: &Path, id: &str, name: &str, arguments: &str) -> String {
    let notes = match ensure_notes(data_dir, id) {
        Ok(notes) => notes,
        Err(err) => return format!("Error: {err}"),
    };
    let workspace = LocalWorkspace { root: notes };
    match dispatch(&workspace, &NoShell, "approve-all", name, arguments) {
        Ok(text) => text,
        Err(err) => format!("Error: {err}"),
    }
}

fn start_task_tool(
    _data_dir: &Path,
    record: &mut BotRecord,
    catalog: &[CatalogProject],
    arguments: &str,
    cancel: &AtomicBool,
    gate: &crate::turn::TurnGate,
    start_here: &mut dyn FnMut(&CatalogProject, &str, &str, &BotRecord) -> Result<TaskAnswer>,
    on_frame: &mut dyn FnMut(&ServerFrame),
) -> String {
    let title = tool_arg(arguments, "title");
    let prompt = tool_arg(arguments, "prompt");
    let project = tool_arg(arguments, "project");
    let entry = match find_catalog(catalog, &project) {
        Ok(entry) => entry.clone(),
        Err(err) => return format!("Error: {err}"),
    };
    if prompt.trim().is_empty() {
        return "Error: prompt is empty".into();
    }
    let started = if entry.on_bot_machine {
        match start_here(&entry, &title, prompt.trim(), record) {
            Ok(answer) => {
                if answer.ok {
                    on_frame(&ServerFrame::TaskStarted {
                        bot_id: record.id.clone(),
                        conversation_id: answer.conversation_id.clone(),
                        title: answer.title.clone(),
                        project: entry.path.clone(),
                    });
                }
                answer
            }
            Err(err) => TaskAnswer {
                ok: false,
                conversation_id: String::new(),
                title: String::new(),
                error: err.to_string(),
            },
        }
    } else {
        ask_other_machine(
            &record.id,
            &title,
            prompt.trim(),
            &entry.path,
            cancel,
            gate,
            on_frame,
        )
    };
    if !started.ok {
        let message = if started.error.is_empty() {
            "the task did not start".to_string()
        } else {
            started.error
        };
        return format!("Error: {message}");
    }
    remember_task(
        record,
        BotTask {
            id: started.conversation_id.clone(),
            project: entry.path.clone(),
            title: started.title.clone(),
            status: running_status(),
            desktop_path: if entry.desktop_path.trim().is_empty() {
                entry.path
            } else {
                entry.desktop_path.clone()
            },
        },
    );
    json!({
        "status": "running",
        "conversationId": started.conversation_id,
        "title": started.title,
    })
    .to_string()
}

fn ask_other_machine(
    bot_id: &str,
    title: &str,
    prompt: &str,
    project: &str,
    cancel: &AtomicBool,
    gate: &crate::turn::TurnGate,
    on_frame: &mut dyn FnMut(&ServerFrame),
) -> TaskAnswer {
    let (nonce, wait) = gate.arm_task();
    on_frame(&ServerFrame::StartTask {
        bot_id: bot_id.to_string(),
        nonce,
        title: title.to_string(),
        prompt: prompt.to_string(),
        project: project.to_string(),
    });
    wait.wait(cancel, Duration::from_secs(600))
        .unwrap_or(TaskAnswer {
            ok: false,
            conversation_id: String::new(),
            title: title.to_string(),
            error: "the app did not start the task".into(),
        })
}

pub fn run_scripted(
    data_dir: &Path,
    turn: &BotTurn,
    model: &dyn ScriptedModel,
    gate: &crate::turn::TurnGate,
    start_here: &mut dyn FnMut(&CatalogProject, &str, &str, &BotRecord) -> Result<TaskAnswer>,
    on_frame: &mut dyn FnMut(&ServerFrame),
) -> Result<BotRecord> {
    let mut record = read_record(data_dir, &turn.id)?;
    apply_settings(&mut record, turn);
    push_prompt(&mut record, &turn.prompt)?;
    for step in model.steps() {
        match step {
            ModelStep::Tool {
                id,
                name,
                arguments,
            } => {
                record.messages.push(json!({
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{ "id": id, "name": name, "arguments": arguments }],
                }));
                let result = run_tool(
                    data_dir,
                    &mut record,
                    &turn.catalog,
                    &name,
                    &arguments,
                    &AtomicBool::new(false),
                    gate,
                    start_here,
                    on_frame,
                );
                record.messages.push(json!({
                    "role": "tool",
                    "tool_call_id": id,
                    "content": result,
                }));
            }
            ModelStep::Text(text) => {
                record.messages.push(json!({
                    "role": "assistant",
                    "content": text,
                }));
            }
        }
    }
    record.updated_at = now();
    write_record(data_dir, &record)?;
    Ok(record)
}

fn apply_settings(record: &mut BotRecord, turn: &BotTurn) {
    if !turn.model.trim().is_empty() {
        record.model = turn.model.trim().to_string();
    }
    if !turn.effort.trim().is_empty() {
        record.effort = turn.effort.trim().to_string();
    }
    if !turn.permission.trim().is_empty() {
        record.permission = turn.permission.trim().to_string();
    }
    if let Some(window) = turn.context_window.filter(|value| *value > 0) {
        record.context_window = Some(window);
    }
}

fn push_prompt(record: &mut BotRecord, prompt: &str) -> Result<()> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    record
        .messages
        .push(json!({ "role": "user", "content": prompt }));
    record.updated_at = now();
    Ok(())
}

fn note_queue() -> &'static Mutex<std::collections::HashMap<String, Vec<(String, String)>>> {
    static NOTES: OnceLock<Mutex<std::collections::HashMap<String, Vec<(String, String)>>>> =
        OnceLock::new();
    NOTES.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn apply_note(record: &mut BotRecord, task_id: &str, status: &str) {
    let note = status_note(task_id, status);
    let already = record
        .messages
        .iter()
        .rev()
        .take(6)
        .any(|message| message == &note);
    if !already {
        record.messages.push(note);
    }
    if let Some(task) = record.tasks.iter_mut().find(|task| task.id == task_id) {
        task.status = if status == "failed" {
            "failed".into()
        } else {
            "done".into()
        };
    }
}

fn drain_notes(record: &mut BotRecord) {
    let Ok(mut map) = note_queue().lock() else {
        return;
    };
    let Some(notes) = map.remove(&record.id) else {
        return;
    };
    for (task_id, status) in notes {
        apply_note(record, &task_id, &status);
    }
}

/// Keep the note until the bot turn drains it. A running turn and a new one share this queue.
pub fn queue_note(id: &str, task_id: &str, status: &str) -> Result<()> {
    let mut map = note_queue()
        .lock()
        .map_err(|_| Error::Other("bot notes are busy".into()))?;
    map.entry(id.to_string())
        .or_default()
        .push((task_id.to_string(), status.to_string()));
    Ok(())
}

/// Write queued notes when no turn is going to drain them.
pub fn persist_queued(data_dir: &Path, id: &str) -> Result<()> {
    let mut record = read_record(data_dir, id)?;
    let before = record.messages.len();
    drain_notes(&mut record);
    if record.messages.len() == before {
        return Ok(());
    }
    record.updated_at = now();
    write_record(data_dir, &record)?;
    Ok(())
}

/// `true` when queued notes still need a turn. The idle callback runs while the queue lock is held.
pub fn finish_busy(id: &str, when_idle: impl FnOnce()) -> bool {
    let Ok(map) = note_queue().lock() else {
        when_idle();
        return false;
    };
    let pending = map.get(id).is_some_and(|notes| !notes.is_empty());
    if !pending {
        when_idle();
    }
    pending
}

/// Call the model on this machine. File tools stay in the notes folder.
pub fn run_live(
    data_dir: &Path,
    keys: &ProviderKeys,
    turn: &BotTurn,
    cancel: &AtomicBool,
    gate: &crate::turn::TurnGate,
    mut start_here: impl FnMut(&CatalogProject, &str, &str, &BotRecord) -> Result<TaskAnswer>,
    mut on_event: impl FnMut(TurnEvent),
    mut on_frame: impl FnMut(&ServerFrame),
) -> Result<BotRecord> {
    let mut record = read_record(data_dir, &turn.id)?;
    apply_settings(&mut record, turn);
    if !turn.prompt.trim().is_empty() {
        push_prompt(&mut record, &turn.prompt)?;
    }
    let notes = ensure_notes(data_dir, &turn.id)?;
    let tools = Value::Array(tool_defs());
    loop {
        drain_notes(&mut record);
        if cancel.load(Ordering::Relaxed) {
            record.updated_at = now();
            write_record(data_dir, &record)?;
            return Ok(record);
        }
        let lines = task_lines(&record.tasks);
        let system = prompt(
            &record.instructions,
            &notes,
            &lines,
            &catalog_lines(&turn.catalog),
        );
        let context = crate::compact::messages_for_context(&record.messages, None);
        let mut messages = vec![json!({ "role": "system", "content": system })];
        messages.extend(crate::compact::api_messages(&context));
        let round = crate::model::run_round_with(
            keys,
            if record.model.trim().is_empty() {
                "grok-4.6"
            } else {
                record.model.trim()
            },
            &record.effort,
            "",
            &messages,
            &tools,
            Some(cancel),
            &mut |text| {
                if text == crate::model::THINKING_PING {
                    on_event(TurnEvent::Status("Thinking".into()));
                    return;
                }
                on_event(TurnEvent::Delta(text.to_string()));
            },
        )?;
        if let Some(error) = round.error {
            on_event(TurnEvent::Error(error.clone()));
            record.messages.push(json!({
                "role": "assistant",
                "content": format!("Couldn't continue: {error}"),
                "error": true,
            }));
            break;
        }
        if round.tool_calls.is_empty() {
            record.messages.push(json!({
                "role": "assistant",
                "content": round.text,
            }));
            break;
        }
        record.messages.push(json!({
            "role": "assistant",
            "content": round.text,
            "tool_calls": round.tool_calls.iter().map(|call| json!({
                "id": call.id,
                "name": call.name,
                "arguments": call.arguments,
            })).collect::<Vec<_>>(),
        }));
        for call in &round.tool_calls {
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            let result = run_tool(
                data_dir,
                &mut record,
                &turn.catalog,
                &call.name,
                &call.arguments,
                cancel,
                gate,
                &mut start_here,
                &mut on_frame,
            );
            record.messages.push(json!({
                "role": "tool",
                "tool_call_id": call.id,
                "content": result,
            }));
        }
        record.updated_at = now();
        write_record(data_dir, &record)?;
    }
    record.updated_at = now();
    write_record(data_dir, &record)?;
    Ok(record)
}
