pub fn is_bot_client(frame: &ClientFrame) -> bool {
    matches!(
        frame,
        ClientFrame::ListBots
            | ClientFrame::ListPlacing
            | ClientFrame::GetBot { .. }
            | ClientFrame::SaveBot(_)
            | ClientFrame::DeleteBot { .. }
            | ClientFrame::SubmitBotPrompt { .. }
            | ClientFrame::PutBotFile { .. }
            | ClientFrame::ListBotFiles { .. }
            | ClientFrame::GetBotFile { .. }
            | ClientFrame::DeleteBotHome { .. }
            | ClientFrame::StartTaskResult { .. }
            | ClientFrame::AppendBotStatus { .. }
    )
}

/// Store frames a one-shot `--call` can answer. Turns stay on the resident process.
pub fn is_bot_store(frame: &ClientFrame) -> bool {
    matches!(
        frame,
        ClientFrame::ListBots
            | ClientFrame::ListPlacing
            | ClientFrame::GetBot { .. }
            | ClientFrame::SaveBot(_)
            | ClientFrame::DeleteBot { .. }
            | ClientFrame::PutBotFile { .. }
            | ClientFrame::ListBotFiles { .. }
            | ClientFrame::GetBotFile { .. }
            | ClientFrame::DeleteBotHome { .. }
    )
}

pub fn handle_store(data_dir: &Path, frame: ClientFrame) -> ServerFrame {
    match frame {
        ClientFrame::ListBots => match list_records(data_dir) {
            Ok(rows) => ServerFrame::Bots { rows },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::ListPlacing => match list_placing(data_dir) {
            Ok(rows) => ServerFrame::Bots {
                rows: rows.iter().map(summary_of).collect(),
            },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::GetBot { id } => match read_record(data_dir, &id) {
            Ok(record) => ServerFrame::Bot(record),
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::SaveBot(record) => match write_record(data_dir, &record) {
            Ok(()) => ServerFrame::Bot(record),
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::DeleteBot { id, cleared } => match delete_bot(data_dir, &id, &cleared) {
            Ok(()) => ServerFrame::Ok,
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::PutBotFile { id, path, bytes } => {
            let decoded = match base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                bytes.trim(),
            ) {
                Ok(decoded) => decoded,
                Err(err) => {
                    return ServerFrame::Error {
                        message: err.to_string(),
                    }
                }
            };
            match put_file(data_dir, &id, &path, &decoded) {
                Ok(_) => match list_files(data_dir, &id) {
                    Ok(files) => ServerFrame::BotFiles { files },
                    Err(err) => ServerFrame::Error {
                        message: err.to_string(),
                    },
                },
                Err(err) => ServerFrame::Error {
                    message: err.to_string(),
                },
            }
        }
        ClientFrame::ListBotFiles { id } => match list_files(data_dir, &id) {
            Ok(files) => ServerFrame::BotFiles { files },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::GetBotFile { id, path } => match read_note(data_dir, &id, &path) {
            Ok(bytes) => ServerFrame::BotFileBytes {
                path,
                bytes: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes),
            },
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        ClientFrame::DeleteBotHome { id } => match delete_home(data_dir, &id) {
            Ok(()) => ServerFrame::Ok,
            Err(err) => ServerFrame::Error {
                message: err.to_string(),
            },
        },
        _ => ServerFrame::Error {
            message: "that frame is not a bot store call".into(),
        },
    }
}

pub fn delete_bot(data_dir: &Path, id: &str, cleared: &[String]) -> Result<()> {
    let record = read_record(data_dir, id)?;
    for task in &record.tasks {
        if cleared.iter().any(|done| done == &task.id) {
            continue;
        }
        let project = Path::new(&task.project);
        if project.as_os_str().is_empty() || !project.exists() {
            return Err(Error::Other(format!(
                "task {} is not on this machine",
                task.id
            )));
        }
        let service = crate::open_server(project, data_dir)?;
        match service.delete_conversation(&task.id) {
            Ok(()) => {}
            Err(Error::NotFound(_)) => {}
            Err(err) => return Err(err),
        }
    }
    delete_home(data_dir, id)
}

pub fn turn_from_submit(frame: &ClientFrame) -> Option<BotTurn> {
    let ClientFrame::SubmitBotPrompt {
        id,
        prompt,
        model,
        effort,
        permission,
        context_window,
        catalog,
    } = frame
    else {
        return None;
    };
    Some(BotTurn {
        id: id.clone(),
        prompt: prompt.clone(),
        model: model.clone(),
        effort: effort.clone(),
        permission: permission.clone(),
        context_window: *context_window,
        catalog: catalog.clone(),
    })
}

pub fn server_needs_update(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("unknown variant")
        || lower.contains("list_bots")
        || lower.contains("submit_bot")
}

pub fn update_server_message() -> &'static str {
    "Update this server before using it for a bot."
}
