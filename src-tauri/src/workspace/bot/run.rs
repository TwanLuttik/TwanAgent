fn run_local_bot(
    app: &tauri::AppHandle,
    data_dir: &Path,
    pool: std::sync::Arc<crate::remote::ssh::Pool>,
    id: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Result<()> {
    let keys = desktop_keys(data_dir);
    if !keys.any() {
        return Err(Error::Other("Sign in before sending.".into()));
    }
    let Some(gate) = twanagent_service::bots::claim_bot(id) else {
        return Err(Error::Other(
            "a turn is already running for this chat".into(),
        ));
    };
    let turn = twanagent_service::bots::BotTurn {
        id: id.to_string(),
        prompt: prompt.to_string(),
        model: model.to_string(),
        effort: effort.to_string(),
        permission: permission.to_string(),
        context_window,
        catalog: bot_catalog(data_dir, ""),
    };
    let app = app.clone();
    let data_dir = data_dir.to_path_buf();
    std::thread::spawn(move || {
        let mut turn = turn;
        loop {
            let id = turn.id.clone();
            let gate_for_task = gate.clone();
            let model = turn.model.clone();
            let effort = turn.effort.clone();
            let permission = if turn.permission.trim().is_empty() {
                "ask".to_string()
            } else {
                turn.permission.trim().to_string()
            };
            let context_window = turn.context_window;
            let result = twanagent_service::bots::run_live(
                &data_dir,
                &keys,
                &turn,
                &gate.cancel,
                &gate,
                |entry, title, prompt, record| {
                    Ok(begin_project_turn(
                        &app,
                        &data_dir,
                        &pool,
                        &record.id,
                        title,
                        prompt,
                        &entry.path,
                        &record.model,
                        &record.effort,
                        if record.permission.trim().is_empty() {
                            "ask"
                        } else {
                            record.permission.trim()
                        },
                        record.context_window,
                    ))
                },
                |event| match event {
                    twanagent_service::TurnEvent::Delta(text) => {
                        emit_bot(&app, &id, "delta", Some(text), None)
                    }
                    twanagent_service::TurnEvent::Status(text) => {
                        emit_bot(&app, &id, "status", Some(text), None)
                    }
                    twanagent_service::TurnEvent::Error(message) => {
                        emit_bot(&app, &id, "error", Some(message), None)
                    }
                    twanagent_service::TurnEvent::Done(conversation) => {
                        emit_bot(
                            &app,
                            &id,
                            "done",
                            None,
                            Some(serde_json::json!(conversation)),
                        );
                    }
                    twanagent_service::TurnEvent::ShellApproval { .. }
                    | twanagent_service::TurnEvent::Reasoning(_)
                    | twanagent_service::TurnEvent::Tool { .. }
                    | twanagent_service::TurnEvent::Refresh
                    | twanagent_service::TurnEvent::Reply(_)
                    | twanagent_service::TurnEvent::Saved { .. } => {}
                },
                |frame| {
                    if let ServerFrame::StartTask {
                        nonce,
                        title,
                        prompt,
                        project,
                        ..
                    } = frame
                    {
                        let answer = begin_project_turn(
                            &app,
                            &data_dir,
                            &pool,
                            &id,
                            title,
                            prompt,
                            project,
                            &model,
                            &effort,
                            &permission,
                            context_window,
                        );
                        gate_for_task.answer_task(*nonce, answer);
                    }
                },
            );
            match result {
                Ok(record) => {
                    let again = twanagent_service::bots::finish_busy(&id, || {
                        twanagent_service::bots::release_bot(&id, &gate);
                    });
                    emit_bot(
                        &app,
                        &id,
                        "done",
                        None,
                        Some(serde_json::json!(twanagent_service::bots::as_conversation(
                            &record
                        ))),
                    );
                    if again {
                        turn.prompt.clear();
                        continue;
                    }
                    emit_bot(&app, &id, "idle", None, None);
                    break;
                }
                Err(err) => {
                    emit_bot(&app, &id, "error", Some(err.to_string()), None);
                    twanagent_service::bots::release_bot(&id, &gate);
                    emit_bot(&app, &id, "idle", None, None);
                    break;
                }
            }
        }
    });
    Ok(())
}

pub(crate) fn wake_if_idle(
    app: &tauri::AppHandle,
    data_dir: &Path,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    id: &str,
) {
    if twanagent_service::bots::bot_busy(id) {
        return;
    }
    if twanagent_service::bots::read_home(data_dir, id).is_err() {
        return;
    }
    let _ = run_local_bot(app, data_dir, pool.clone(), id, "", "", "", "", None);
}

/// A finished project turn tells the bot that owns that task.
pub(crate) fn note_finished_task(
    app: &tauri::AppHandle,
    data_dir: &Path,
    workspace_key: &str,
    task_id: &str,
    cancelled: bool,
    panicked: bool,
) {
    let dir = super::conv::conv_store_dir(data_dir, workspace_key);
    let Ok(task) =
        crate::store::with_conn(&dir, |conn| crate::store::get_conversation(conn, task_id))
    else {
        return;
    };
    let Some(parent_id) = task
        .parent_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return;
    };
    let status = if panicked || cancelled || reply_failed(&task.messages) {
        "failed"
    } else {
        "done"
    };
    let Some(state) = app.try_state::<crate::state::AppState>() else {
        return;
    };
    let pool = state.ssh_pool.clone();
    drop(state);
    note_task(app, data_dir, &pool, parent_id, task_id, status);
}

fn reply_failed(messages: &[serde_json::Value]) -> bool {
    for message in messages.iter().rev() {
        if message.get("role").and_then(|value| value.as_str()) != Some("assistant") {
            continue;
        }
        if message.get("error").and_then(|value| value.as_bool()) == Some(true) {
            return true;
        }
        let content = message
            .get("content")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        return content.starts_with(super::local_turn::FAILURE_PREFIX);
    }
    false
}

/// A finished task tells its bot. This Mac queues the note. A server home is told over the resident feed.
pub(crate) fn note_task(
    app: &tauri::AppHandle,
    data_dir: &Path,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    bot_id: &str,
    task_id: &str,
    status: &str,
) {
    if twanagent_service::bots::read_home(data_dir, bot_id).is_ok() {
        if twanagent_service::bots::queue_note(bot_id, task_id, status).is_ok() {
            wake_if_idle(app, data_dir, pool, bot_id);
        }
        return;
    }
    let _ = append_remote_status(data_dir, pool, bot_id, task_id, status);
}

pub(crate) fn append_remote_status(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    bot_id: &str,
    task_id: &str,
    status: &str,
) -> Result<bool> {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return Ok(false);
    };
    let servers = crate::remote::agent_server::list_servers(&conn, |_| false).unwrap_or_default();
    drop(conn);
    for server in servers {
        if !bot_store_ready(data_dir, pool, &server.id) {
            continue;
        }
        let frame = call(
            data_dir,
            pool,
            &server.id,
            &ClientFrame::GetBot { id: bot_id.into() },
        );
        let Ok(ServerFrame::Bot(record)) = frame else {
            continue;
        };
        if record.placing {
            continue;
        }
        let catalog = bot_catalog(data_dir, &server.id);
        crate::remote::hosted::feed_bot_on_server(
            data_dir,
            pool,
            &server.id,
            &ClientFrame::AppendBotStatus {
                id: bot_id.into(),
                task_id: task_id.into(),
                status: status.into(),
                catalog,
            },
        )?;
        return Ok(true);
    }
    Ok(false)
}

fn prompt_blocking(
    app: &tauri::AppHandle,
    data_dir: &Path,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    id: &str,
    home: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Result<()> {
    let home = home.trim();
    let _ = read_at(data_dir, pool, home, id)?;
    if home.is_empty() {
        if prompt.trim().is_empty() {
            return Err(Error::Other("prompt is empty".into()));
        }
        return run_local_bot(
            app,
            data_dir,
            pool.clone(),
            id,
            prompt,
            model,
            effort,
            permission,
            context_window,
        );
    }
    if prompt.trim().is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    crate::remote::hosted::submit_bot_prompt(
        app,
        data_dir,
        pool,
        home,
        id,
        prompt,
        model,
        effort,
        permission,
        context_window,
        bot_catalog(data_dir, home),
    )
}

#[tauri::command(rename_all = "snake_case")]
pub async fn bot_prompt(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    home: String,
    prompt: String,
    model: Option<String>,
    effort: Option<String>,
    permission: Option<String>,
    context_window: Option<u64>,
) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || {
        prompt_blocking(
            &app,
            &data_dir,
            &pool,
            &id,
            &home,
            &prompt,
            model.as_deref().unwrap_or(""),
            effort.as_deref().unwrap_or(""),
            permission.as_deref().unwrap_or(""),
            context_window,
        )
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub fn bot_cancel(app: AppHandle, id: String) {
    twanagent_service::bots::cancel_bot(&id);
    crate::remote::hosted::hosted_cancel(app, id);
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_bot(state: State<'_, AppState>, id: String, home: String) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || delete_blocking(&data_dir, &pool, &id, &home)).await
}
