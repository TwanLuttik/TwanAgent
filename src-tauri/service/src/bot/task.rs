pub fn task_is_running(status: &str) -> bool {
    let status = status.trim();
    status.is_empty() || status == "running"
}

/// The chat a bot starts in a project. The caller saves it in that project's store.
pub fn task_conversation(
    id: impl Into<String>,
    bot_id: &str,
    title: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Result<Conversation> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    let bot_id = bot_id.trim();
    if bot_id.is_empty() {
        return Err(Error::Other("bot id is empty".into()));
    }
    let now = now();
    Ok(Conversation {
        id: id.into(),
        title: task_title(title, prompt),
        created_at: now.clone(),
        updated_at: now,
        kind: "chat".into(),
        messages: vec![json!({ "role": "user", "content": prompt })],
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: nonempty(effort),
        model: nonempty(model),
        models_used: Vec::new(),
        context_window: context_window.filter(|value| *value > 0),
        permission: nonempty(permission),
        archived: false,
        instructions: String::new(),
        parent_id: Some(bot_id.to_string()),
    })
}

pub fn create_project_task(
    data_dir: &Path,
    project: &Path,
    bot_id: &str,
    title: &str,
    prompt: &str,
    model: &str,
    effort: &str,
    permission: &str,
    context_window: Option<u64>,
) -> Result<Conversation> {
    let conversation = task_conversation(
        new_id(),
        bot_id,
        title,
        prompt,
        model,
        effort,
        permission,
        context_window,
    )?;
    let service = crate::open_server(project, data_dir)?;
    service.save_conversation(&conversation)?;
    Ok(conversation)
}

pub fn task_title(title: &str, prompt: &str) -> String {
    let given = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let source = if given.is_empty() {
        prompt.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        given
    };
    let title: String = source.chars().take(80).collect();
    if title.is_empty() {
        "Task".into()
    } else {
        title
    }
}

pub fn nonempty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn new_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    format!("t{nanos:x}")
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

pub fn status_note(id: &str, status: &str) -> Value {
    let body = json!({ "id": id, "status": status });
    json!({
        "role": "user",
        "content": format!("[[bot-status]] {body}"),
    })
}
