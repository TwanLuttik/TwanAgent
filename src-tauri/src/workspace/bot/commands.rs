#[tauri::command(rename_all = "snake_case")]
pub async fn list_bots(state: State<'_, AppState>) -> Result<BotList> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || list_blocking(&data_dir, &pool)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_bot_machines(state: State<'_, AppState>) -> Result<Vec<BotMachine>> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || machines_blocking(&data_dir, &pool)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_bot(
    state: State<'_, AppState>,
    home: String,
    title: String,
    instructions: String,
) -> Result<DesktopBot> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || {
        create_blocking(&data_dir, &pool, &home, &title, &instructions)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn get_bot(state: State<'_, AppState>, id: String, home: String) -> Result<OpenBot> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || open_blocking(&data_dir, &pool, &home, &id)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn move_bot(
    state: State<'_, AppState>,
    id: String,
    home: String,
    to: String,
) -> Result<DesktopBot> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || move_blocking(&data_dir, &pool, &home, &id, &to)).await
}

fn desktop_keys(data_dir: &Path) -> twanagent_service::ProviderKeys {
    twanagent_service::ProviderKeys {
        xai: crate::secrets::resolve_xai_key_on_disk(data_dir).unwrap_or_default(),
        anthropic: crate::secrets::resolve_anthropic_key_on_disk(data_dir).unwrap_or_default(),
        minimax: crate::secrets::resolve_minimax_key_on_disk(data_dir).unwrap_or_default(),
        openai: crate::secrets::resolve_openai_key_on_disk(data_dir).unwrap_or_default(),
    }
}

/// Projects this bot may start. A path on the bot's machine is `on_bot_machine`.
pub(crate) fn bot_catalog(
    data_dir: &Path,
    home_server: &str,
) -> Vec<twanagent_service::bots::CatalogProject> {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return Vec::new();
    };
    let Ok(projects) = crate::appdb::list_projects(&conn) else {
        return Vec::new();
    };
    let servers = crate::remote::agent_server::list_servers(&conn, |_| false).unwrap_or_default();
    let mut rows = Vec::new();
    for project in projects {
        let remote =
            crate::remote::config::remote_project_by_mount(&conn, Path::new(&project.path))
                .ok()
                .flatten();
        let Some(remote) = remote else {
            rows.push(twanagent_service::bots::CatalogProject {
                name: project.name,
                path: project.path.clone(),
                desktop_path: project.path,
                on_bot_machine: home_server.is_empty(),
            });
            continue;
        };
        let server = servers
            .iter()
            .find(|server| server.machine_id.as_deref() == Some(remote.machine_id.as_str()));
        let on_home = server.is_some_and(|server| server.id == home_server);
        rows.push(twanagent_service::bots::CatalogProject {
            name: if remote.name.trim().is_empty() {
                project.name
            } else {
                remote.name.clone()
            },
            path: remote.remote_path,
            desktop_path: project.path,
            on_bot_machine: on_home,
        });
    }
    rows
}

fn emit_bot(
    app: &tauri::AppHandle,
    id: &str,
    kind: &str,
    text: Option<String>,
    conversation: Option<serde_json::Value>,
) {
    let _ = app.emit(
        "dev-chat",
        crate::workspace::types::DevChatEvent {
            stream_id: id.to_string(),
            kind: kind.to_string(),
            text,
            tool_calls: None,
            usage: None,
            thinking: None,
            reasoning_items: None,
            conversation,
            epoch: 0,
        },
    );
}

fn summary_value(
    id: &str,
    title: &str,
    created_at: &str,
    updated_at: &str,
    kind: &str,
    parent_id: &Option<String>,
    workspace: &str,
) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "title": title,
        "created_at": created_at,
        "updated_at": updated_at,
        "kind": kind,
        "parent_id": parent_id,
        "workspace": workspace,
    })
}
