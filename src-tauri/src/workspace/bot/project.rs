/// Create the project chat and start the desktop turn before the bot is told it is running.
pub(crate) fn begin_project_turn(
    app: &tauri::AppHandle,
    data_dir: &Path,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    bot_id: &str,
    title: &str,
    prompt: &str,
    project: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> twanagent_service::bots::TaskAnswer {
    let fail = |error: String| twanagent_service::bots::TaskAnswer {
        ok: false,
        conversation_id: String::new(),
        title: String::new(),
        error,
    };
    let project = project.trim();
    if project.is_empty() {
        return fail("unknown project".into());
    }
    if let Some(answer) = begin_local_project_turn(
        app,
        data_dir,
        bot_id,
        title,
        prompt,
        project,
        model,
        effort,
        permission,
        context_window,
    ) {
        return answer;
    }
    match begin_remote_project_turn(
        app,
        data_dir,
        pool,
        bot_id,
        title,
        prompt,
        project,
        model,
        effort,
        permission,
        context_window,
    ) {
        Ok(answer) => answer,
        Err(err) => fail(err.to_string()),
    }
}

/// A task on this Mac is a desktop chat. The service project store is a different database.
fn insert_local_task(
    data_dir: &Path,
    project: &str,
    bot_id: &str,
    title: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Result<crate::workspace::Conversation> {
    let conversation = twanagent_service::bot::task_conversation(
        uuid::Uuid::new_v4().to_string(),
        bot_id,
        title,
        prompt,
        model,
        effort,
        permission,
        context_window,
    )
    .map_err(Error::from)?;
    let dir = super::conv::conv_store_dir(data_dir, project);
    crate::store::with_conn(&dir, |conn| {
        crate::store::save_conversation(conn, &conversation)
    })?;
    Ok(conversation)
}

fn begin_local_project_turn(
    app: &tauri::AppHandle,
    data_dir: &Path,
    bot_id: &str,
    title: &str,
    prompt: &str,
    project: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Option<twanagent_service::bots::TaskAnswer> {
    let path = Path::new(project);
    if !path.is_dir() {
        return None;
    }
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return None;
    };
    if crate::remote::config::remote_project_by_mount(&conn, path)
        .ok()
        .flatten()
        .is_some()
    {
        return None;
    }
    let conversation = match insert_local_task(
        data_dir,
        project,
        bot_id,
        title,
        prompt,
        model,
        effort,
        permission,
        context_window,
    ) {
        Ok(conversation) => conversation,
        Err(err) => {
            return Some(twanagent_service::bots::TaskAnswer {
                ok: false,
                conversation_id: String::new(),
                title: String::new(),
                error: err.to_string(),
            })
        }
    };
    crate::workspace::local_turn::spawn_local_turn(
        app,
        data_dir,
        path,
        crate::workspace::local_turn::LocalTurnStart {
            workspace: project.to_string(),
            conversation_id: conversation.id.clone(),
            messages: vec![serde_json::json!({ "role": "user", "content": prompt.trim() })],
            model: model.to_string(),
            effort: effort.to_string(),
            context_window,
            permission: permission.to_string(),
            system: String::new(),
            journey_id: None,
            allow_spawn: true,
            service_tier: String::new(),
        },
    );
    let _ = app.emit(
        "dev-conversation-created",
        serde_json::json!({
            "workspace": project,
            "conversation": summary_value(
                &conversation.id,
                &conversation.title,
                &conversation.created_at,
                &conversation.updated_at,
                &conversation.kind,
                &conversation.parent_id,
                project,
            ),
            "running": true,
        }),
    );
    Some(twanagent_service::bots::TaskAnswer {
        ok: true,
        conversation_id: conversation.id,
        title: conversation.title,
        error: String::new(),
    })
}

fn begin_remote_project_turn(
    app: &tauri::AppHandle,
    data_dir: &Path,
    pool: &std::sync::Arc<crate::remote::ssh::Pool>,
    bot_id: &str,
    title: &str,
    prompt: &str,
    project: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Result<twanagent_service::bots::TaskAnswer> {
    let conn = crate::appdb::open(data_dir)?;
    let remote = crate::remote::config::list_remote_projects(&conn)?
        .into_iter()
        .find(|row| row.remote_path == project || row.mount_path == project)
        .ok_or_else(|| {
            Error::Other("that project is not on a machine this app can reach".into())
        })?;
    let machine =
        crate::remote::config::machine_by_id(&conn, &remote.machine_id)?.ok_or_else(|| {
            Error::Other("that project is not on a machine this app can reach".into())
        })?;
    let server = crate::remote::agent_server::list_servers(&conn, |_| false)?
        .into_iter()
        .find(|row| row.machine_id.as_deref() == Some(machine.id.as_str()))
        .ok_or_else(|| Error::Other("Pair this server before starting a task.".into()))?;
    let token = crate::remote::hosted::server_token_for(&conn, &server.id)?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let id = uuid::Uuid::new_v4().to_string();
    let title = {
        let given = title.split_whitespace().collect::<Vec<_>>().join(" ");
        let source = if given.is_empty() {
            prompt.trim()
        } else {
            given.as_str()
        };
        let trimmed: String = source.chars().take(80).collect();
        if trimmed.is_empty() {
            "Task".into()
        } else {
            trimmed
        }
    };
    let conversation = twanagent_service::Conversation {
        id: id.clone(),
        title: title.clone(),
        created_at: now.clone(),
        updated_at: now,
        kind: "chat".into(),
        messages: vec![serde_json::json!({ "role": "user", "content": prompt.trim() })],
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: {
            let value = effort.trim();
            if value.is_empty() {
                None
            } else {
                Some(value.into())
            }
        },
        model: {
            let value = model.trim();
            if value.is_empty() {
                None
            } else {
                Some(value.into())
            }
        },
        models_used: Vec::new(),
        context_window: context_window.filter(|value| *value > 0),
        permission: {
            let value = permission.trim();
            if value.is_empty() {
                None
            } else {
                Some(value.into())
            }
        },
        archived: false,
        instructions: String::new(),
        parent_id: Some(bot_id.to_string()),
    };
    let saved = crate::remote::hosted::exec_resident_frame(
        pool,
        &machine,
        secret.as_deref(),
        &token,
        &remote.remote_path,
        &ClientFrame::SaveConversation(conversation.clone()),
        60,
    )?;
    if !matches!(saved, ServerFrame::Conversation(_)) {
        return Err(Error::Other("the server did not save the task".into()));
    }
    let request = twanagent_service::TurnRequest {
        conversation_id: id.clone(),
        prompt: prompt.trim().to_string(),
        model: model.to_string(),
        effort: effort.to_string(),
        permission: if permission.trim().is_empty() {
            "ask".into()
        } else {
            permission.trim().to_string()
        },
        project: remote.remote_path.clone(),
        context_window,
        service_tier: String::new(),
        models_used: Vec::new(),
        already_prompted: true,
    };
    crate::remote::hosted::feed_frame(
        pool,
        &machine,
        secret.as_deref(),
        &token,
        &remote.remote_path,
        &ClientFrame::SubmitPrompt(request),
    )?;
    crate::remote::hosted::follow_started_task(
        app,
        pool,
        &machine,
        secret.as_deref(),
        &token,
        &remote.remote_path,
        &id,
        bot_id,
        data_dir,
    );
    let _ = app.emit(
        "dev-conversation-created",
        serde_json::json!({
            "workspace": remote.mount_path,
            "hosted": true,
            "running": true,
            "conversation": summary_value(
                &conversation.id,
                &conversation.title,
                &conversation.created_at,
                &conversation.updated_at,
                &conversation.kind,
                &conversation.parent_id,
                &remote.mount_path,
            ),
        }),
    );
    Ok(twanagent_service::bots::TaskAnswer {
        ok: true,
        conversation_id: id,
        title,
        error: String::new(),
    })
}

fn delete_task_chat(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    project: &str,
    id: &str,
) -> Result<()> {
    let path = Path::new(project);
    if path.is_dir() {
        let local = crate::appdb::open(data_dir)
            .ok()
            .and_then(|conn| {
                crate::remote::config::remote_project_by_mount(&conn, path)
                    .ok()
                    .flatten()
            })
            .is_none();
        if local {
            let dir = super::conv::conv_store_dir(data_dir, project);
            return crate::store::with_conn(&dir, |conn| {
                crate::store::delete_conversation(conn, id)
            })
            .or_else(|err| match err {
                crate::error::Error::NotFound(_) => Ok(()),
                other => Err(other),
            });
        }
    }
    let conn = crate::appdb::open(data_dir)?;
    let remote = crate::remote::config::list_remote_projects(&conn)?
        .into_iter()
        .find(|row| row.remote_path == project || row.mount_path == project)
        .ok_or_else(|| Error::Other(format!("task {id} is not on a machine this app can reach")))?;
    let machine = crate::remote::config::machine_by_id(&conn, &remote.machine_id)?
        .ok_or_else(|| Error::Other(format!("task {id} is not on a machine this app can reach")))?;
    let server = crate::remote::agent_server::list_servers(&conn, |_| false)?
        .into_iter()
        .find(|row| row.machine_id.as_deref() == Some(machine.id.as_str()))
        .ok_or_else(|| Error::Other("Pair this server before deleting a task.".into()))?;
    let token = crate::remote::hosted::server_token_for(&conn, &server.id)?;
    let secret = machine
        .secret_account
        .as_deref()
        .and_then(crate::secrets::get_ssh_secret);
    let frame = crate::remote::hosted::exec_resident_frame(
        pool,
        &machine,
        secret.as_deref(),
        &token,
        &remote.remote_path,
        &ClientFrame::DeleteConversation { id: id.into() },
        60,
    )?;
    match frame {
        ServerFrame::Ok => Ok(()),
        ServerFrame::Error { message } if message.to_ascii_lowercase().contains("not found") => {
            Ok(())
        }
        ServerFrame::Error { message } => Err(Error::Other(message)),
        _ => Err(Error::Other("the server did not delete the task".into())),
    }
}

fn delete_blocking(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    id: &str,
    home: &str,
) -> Result<()> {
    let (_, record) = read_at(data_dir, pool, home, id)?;
    if any_task_running(&record) {
        return Err(Error::Other("a task is still running".into()));
    }
    let mut cleared = Vec::new();
    for task in &record.tasks {
        delete_task_chat(data_dir, pool, &task.project, &task.id)?;
        cleared.push(task.id.clone());
    }
    if home.trim().is_empty() {
        return twanagent_service::bots::delete_bot(data_dir, id, &cleared).map_err(Error::from);
    }
    let frame = call(
        data_dir,
        pool,
        home.trim(),
        &ClientFrame::DeleteBot {
            id: id.into(),
            cleared,
        },
    )?;
    match frame {
        ServerFrame::Ok => Ok(()),
        ServerFrame::Error { message } => Err(Error::Other(message)),
        _ => Err(Error::Other("the server reply was not a frame".into())),
    }
}

