//! A bot has one home: this Mac, or one paired server.
//!
//! Moving copies the record and the notes, checks them, then removes the source.
//! Task conversations stay in their project stores.

use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{Error, Result};
use crate::state::AppState;
use twanagent_service::bots::{BotFile, BotRecord, BotSummary, BotTask};
use twanagent_service::{ClientFrame, ServerFrame};

const THIS_MAC: &str = "This Mac";
const OFFLINE: &str = "that server is offline or not paired";

#[derive(Debug, Clone, Serialize)]
pub struct BotMachine {
    pub id: String,
    pub name: String,
    pub ready: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesktopBot {
    pub id: String,
    pub title: String,
    pub instructions: String,
    pub created_at: String,
    pub updated_at: String,
    pub home: String,
    pub home_name: String,
    pub archived: bool,
    pub tasks: Vec<BotTask>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BotList {
    pub bots: Vec<DesktopBot>,
    pub lifted: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenBot {
    pub home: String,
    pub home_name: String,
    #[serde(flatten)]
    pub record: BotRecord,
}

#[derive(Clone)]
struct NoteFile {
    path: String,
    bytes: Vec<u8>,
}

struct Snapshot {
    record: BotRecord,
    files: Vec<NoteFile>,
}

enum Home {
    Local,
    Server(String),
}

impl Home {
    fn id(&self) -> &str {
        match self {
            Home::Local => "",
            Home::Server(id) => id,
        }
    }
}

pub(crate) fn task_is_running(status: &str) -> bool {
    let status = status.trim();
    status.is_empty() || status == "running"
}

fn any_task_running(record: &BotRecord) -> bool {
    record
        .tasks
        .iter()
        .any(|task| task_is_running(&task.status))
}

/// Write a snapshot, then keep it only when the copy matches. A mismatch removes the destination.
fn place_snapshot(
    snapshot: &Snapshot,
    mut write_record: impl FnMut(&BotRecord) -> Result<()>,
    mut write_file: impl FnMut(&str, &[u8]) -> Result<()>,
    read_record: impl FnOnce() -> Result<BotRecord>,
    read_files: impl FnOnce() -> Result<Vec<BotFile>>,
    delete_dest: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let mut started = false;
    let mut staged = snapshot.record.clone();
    staged.placing = true;
    let result = (|| {
        write_record(&staged)?;
        started = true;
        for file in &snapshot.files {
            write_file(&file.path, &file.bytes)?;
        }
        let copied = read_record()?;
        if copied != staged {
            return Err(Error::Other("the copied record does not match".into()));
        }
        twanagent_service::bots::files_match(&file_rows(&snapshot.files), &read_files()?)
            .map_err(Error::from)?;
        Ok(())
    })();
    if result.is_err() && started {
        if let Err(err) = delete_dest() {
            return Err(err);
        }
    }
    result
}

fn file_rows(files: &[NoteFile]) -> Vec<BotFile> {
    files
        .iter()
        .map(|file| BotFile {
            path: file.path.clone(),
            size: file.bytes.len() as u64,
            sha256: twanagent_service::bots::sha256_hex(&file.bytes),
        })
        .collect()
}

fn desktop_bot(
    id: &str,
    title: &str,
    instructions: &str,
    created_at: &str,
    updated_at: &str,
    archived: bool,
    tasks: &[BotTask],
    home: &str,
    home_name: &str,
) -> DesktopBot {
    DesktopBot {
        id: id.to_string(),
        title: title.to_string(),
        instructions: instructions.to_string(),
        created_at: created_at.to_string(),
        updated_at: updated_at.to_string(),
        home: home.to_string(),
        home_name: home_name.to_string(),
        archived,
        tasks: tasks.to_vec(),
    }
}

fn row_from(summary: &BotSummary, home: &str, home_name: &str) -> DesktopBot {
    desktop_bot(
        &summary.id,
        &summary.title,
        &summary.instructions,
        &summary.created_at,
        &summary.updated_at,
        summary.archived,
        &summary.tasks,
        home,
        home_name,
    )
}

fn row_from_record(record: &BotRecord, home: &str, home_name: &str) -> DesktopBot {
    desktop_bot(
        &record.id,
        &record.title,
        &record.instructions,
        &record.created_at,
        &record.updated_at,
        record.archived,
        &record.tasks,
        home,
        home_name,
    )
}

fn new_record(id: &str, title: &str, instructions: &str) -> Result<BotRecord> {
    let title = title.trim();
    let instructions = instructions.trim();
    if title.is_empty() || instructions.is_empty() {
        return Err(Error::Other("name and instructions are required".into()));
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    Ok(BotRecord {
        id: id.to_string(),
        title: title.to_string(),
        instructions: instructions.to_string(),
        created_at: now.clone(),
        updated_at: now,
        messages: Vec::new(),
        model: String::new(),
        effort: String::new(),
        permission: String::new(),
        context_window: None,
        tasks: Vec::new(),
        archived: false,
        placing: false,
    })
}

/// Lift a project-scoped bot into the local home once. Task rows stay in the project.
/// The desktop store and the service store are not the same schema, so this reads
/// rows here and writes through `lift_bot`.
pub(crate) fn lift_project(
    data_dir: &Path,
    project: &str,
    store_dir: &Path,
) -> Result<Vec<String>> {
    if !store_dir.join("store.db").is_file() {
        return Ok(Vec::new());
    }
    crate::store::with_conn(store_dir, |conn| {
        let summaries = crate::store::list_conversation_summaries(conn)?;
        let mut removed = Vec::new();
        for row in &summaries {
            if row.kind != "bot" {
                continue;
            }
            let full = crate::store::get_conversation(conn, &row.id)?;
            let tasks = summaries
                .iter()
                .filter(|task| task.parent_id.as_deref() == Some(row.id.as_str()))
                .map(|task| (task.id.clone(), task.title.clone()))
                .collect();
            twanagent_service::bots::lift_bot(
                data_dir,
                project,
                twanagent_service::bots::LiftSource {
                    id: full.id,
                    title: full.title,
                    instructions: full.instructions,
                    created_at: full.created_at,
                    updated_at: full.updated_at,
                    messages: full.messages,
                    model: full.model.unwrap_or_default(),
                    effort: full.effort.unwrap_or_default(),
                    permission: full.permission.unwrap_or_default(),
                    context_window: full.context_window,
                    archived: full.archived,
                    tasks,
                },
                &|id| crate::workspace::local_turn::is_live(id),
            )?;
            crate::store::delete_conversation(conn, &row.id)?;
            removed.push(row.id.clone());
        }
        Ok(removed)
    })
}

fn lift_local(data_dir: &Path) -> Vec<String> {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return Vec::new();
    };
    let Ok(projects) = crate::appdb::list_projects(&conn) else {
        return Vec::new();
    };
    let mut lifted = Vec::new();
    for project in projects {
        if crate::remote::config::remote_project_by_mount(&conn, Path::new(&project.path))
            .ok()
            .flatten()
            .is_some()
        {
            continue;
        }
        let store = super::conv::conv_store_dir(data_dir, &project.path);
        match lift_project(data_dir, &project.path, &store) {
            Ok(ids) => {
                if !ids.is_empty() {
                    super::conv::refresh_sidebar(data_dir, &project.path);
                }
                lifted.extend(ids);
            }
            Err(err) => eprintln!("could not lift bots in {}: {err}", project.path),
        }
    }
    lifted
}

fn local_snapshot(data_dir: &Path, id: &str) -> Result<Snapshot> {
    let record = twanagent_service::bots::read_record(data_dir, id)?;
    let listed = twanagent_service::bots::list_files(data_dir, id)?;
    let mut files = Vec::new();
    for file in listed {
        files.push(NoteFile {
            bytes: twanagent_service::bots::read_note(data_dir, id, &file.path)?,
            path: file.path,
        });
    }
    Ok(Snapshot { record, files })
}

fn place_local(data_dir: &Path, snapshot: &Snapshot) -> Result<()> {
    let id = snapshot.record.id.clone();
    let dir = data_dir.to_path_buf();
    place_snapshot(
        snapshot,
        |record| twanagent_service::bots::write_record(&dir, record).map_err(Error::from),
        |path, bytes| {
            twanagent_service::bots::put_file(&dir, &id, path, bytes).map(|_| ())?;
            Ok(())
        },
        || twanagent_service::bots::read_record(&dir, &id).map_err(Error::from),
        || twanagent_service::bots::list_files(&dir, &id).map_err(Error::from),
        || twanagent_service::bots::delete_home(&dir, &id).map_err(Error::from),
    )
}

fn remote_snapshot(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    server_id: &str,
    id: &str,
) -> Result<Snapshot> {
    let frame = call(
        data_dir,
        pool,
        server_id,
        &ClientFrame::GetBot { id: id.into() },
    )?;
    let ServerFrame::Bot(record) = frame else {
        return Err(Error::Other("the server reply was not a frame".into()));
    };
    let frame = call(
        data_dir,
        pool,
        server_id,
        &ClientFrame::ListBotFiles { id: id.into() },
    )?;
    let ServerFrame::BotFiles { files } = frame else {
        return Err(Error::Other("the server reply was not a frame".into()));
    };
    let mut notes = Vec::new();
    for file in files {
        let frame = call(
            data_dir,
            pool,
            server_id,
            &ClientFrame::GetBotFile {
                id: id.into(),
                path: file.path.clone(),
            },
        )?;
        let ServerFrame::BotFileBytes { bytes, .. } = frame else {
            return Err(Error::Other("the server reply was not a frame".into()));
        };
        let decoded =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, bytes.trim())
                .map_err(|err| Error::Other(err.to_string()))?;
        notes.push(NoteFile {
            path: file.path,
            bytes: decoded,
        });
    }
    Ok(Snapshot {
        record,
        files: notes,
    })
}

fn place_remote(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    server_id: &str,
    snapshot: &Snapshot,
) -> Result<()> {
    let id = snapshot.record.id.clone();
    let dir = data_dir.to_path_buf();
    let server = server_id.to_string();
    place_snapshot(
        snapshot,
        |record| {
            let frame = call(&dir, pool, &server, &ClientFrame::SaveBot(record.clone()))?;
            match frame {
                ServerFrame::Bot(_) => Ok(()),
                _ => Err(Error::Other("the server reply was not a frame".into())),
            }
        },
        |path, bytes| {
            let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
            let frame = call(
                &dir,
                pool,
                &server,
                &ClientFrame::PutBotFile {
                    id: id.clone(),
                    path: path.to_string(),
                    bytes: encoded,
                },
            )?;
            match frame {
                ServerFrame::BotFiles { .. } => Ok(()),
                _ => Err(Error::Other("the server reply was not a frame".into())),
            }
        },
        || {
            let frame = call(&dir, pool, &server, &ClientFrame::GetBot { id: id.clone() })?;
            match frame {
                ServerFrame::Bot(record) => Ok(record),
                _ => Err(Error::Other("the server reply was not a frame".into())),
            }
        },
        || {
            let frame = call(
                &dir,
                pool,
                &server,
                &ClientFrame::ListBotFiles { id: id.clone() },
            )?;
            match frame {
                ServerFrame::BotFiles { files } => Ok(files),
                _ => Err(Error::Other("the server reply was not a frame".into())),
            }
        },
        || {
            let frame = call(
                &dir,
                pool,
                &server,
                &ClientFrame::DeleteBotHome { id: id.clone() },
            )?;
            delete_frame_result(frame)
        },
    )
}

fn delete_frame_result(frame: ServerFrame) -> Result<()> {
    match frame {
        ServerFrame::Ok => Ok(()),
        ServerFrame::Error { message } => Err(Error::Other(message)),
        _ => Err(Error::Other("the server reply was not a frame".into())),
    }
}

fn delete_source(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    home: &Home,
    id: &str,
) -> Result<()> {
    match home {
        Home::Local => twanagent_service::bots::delete_home(data_dir, id).map_err(Error::from),
        Home::Server(server) => {
            let frame = call(
                data_dir,
                pool,
                server,
                &ClientFrame::DeleteBotHome { id: id.into() },
            )?;
            delete_frame_result(frame)
        }
    }
}

fn call(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    server_id: &str,
    frame: &ClientFrame,
) -> Result<ServerFrame> {
    crate::remote::hosted::call_bot_store(data_dir, pool, server_id, frame)
}

fn server_name(data_dir: &Path, id: &str) -> String {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return "Server".into();
    };
    crate::remote::agent_server::list_servers(&conn, |_| false)
        .ok()
        .and_then(|rows| rows.into_iter().find(|row| row.id == id))
        .map(|row| row.name)
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "Server".into())
}

fn dest_ready(data_dir: &Path, pool: &crate::remote::ssh::Pool, home: &str) -> bool {
    if home.is_empty() {
        return true;
    }
    bot_store_ready(data_dir, pool, home)
}

/// This Mac is a local read. A server is one `GetBot`. A copy that is still placing is not the home.
fn read_at(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    home: &str,
    id: &str,
) -> Result<(Home, BotRecord)> {
    if home.trim().is_empty() {
        let record = twanagent_service::bots::read_home(data_dir, id)?;
        return Ok((Home::Local, record));
    }
    if !bot_store_ready(data_dir, pool, home) {
        return Err(Error::Other(OFFLINE.into()));
    }
    let frame = call(data_dir, pool, home, &ClientFrame::GetBot { id: id.into() })?;
    match frame {
        ServerFrame::Bot(record) if !record.placing => Ok((Home::Server(home.to_string()), record)),
        ServerFrame::Bot(_) => Err(Error::NotFound("bot not found".into())),
        _ => Err(Error::Other("the server reply was not a frame".into())),
    }
}

fn bot_store_ready(data_dir: &Path, pool: &crate::remote::ssh::Pool, server_id: &str) -> bool {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return false;
    };
    let Ok(rows) = crate::remote::agent_server::list_servers(&conn, |_| false) else {
        return false;
    };
    let Some(server) = rows.into_iter().find(|row| row.id == server_id) else {
        return false;
    };
    if !server.paired || !crate::remote::commands::machine_reachable(&server.host, server.port) {
        return false;
    }
    matches!(
        call(data_dir, pool, server_id, &ClientFrame::ListBots),
        Ok(ServerFrame::Bots { .. })
    )
}

fn list_remote(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    seen: &std::collections::HashSet<String>,
) -> Vec<DesktopBot> {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return Vec::new();
    };
    let Ok(servers) = crate::remote::agent_server::list_servers(&conn, |_| false) else {
        return Vec::new();
    };
    drop(conn);
    let mut rows = Vec::new();
    for server in servers {
        if !server.paired || !crate::remote::commands::machine_reachable(&server.host, server.port)
        {
            continue;
        }
        let Ok(frame) = call(data_dir, pool, &server.id, &ClientFrame::ListBots) else {
            continue;
        };
        let ServerFrame::Bots { rows: listed } = frame else {
            continue;
        };
        let name = if server.name.trim().is_empty() {
            "Server".to_string()
        } else {
            server.name
        };
        for summary in listed {
            if seen.contains(&summary.id) {
                continue;
            }
            rows.push(row_from(&summary, &server.id, &name));
        }
    }
    rows
}

fn sort_bots(rows: &mut [DesktopBot]) {
    rows.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.title.cmp(&b.title))
    });
}

fn list_blocking(data_dir: &Path, pool: &crate::remote::ssh::Pool) -> Result<BotList> {
    let lifted = lift_local(data_dir);
    recover_placing(data_dir, pool);
    let local = twanagent_service::bots::list_records(data_dir)?;
    let mut seen = std::collections::HashSet::new();
    let mut bots = Vec::new();
    for summary in local {
        seen.insert(summary.id.clone());
        bots.push(row_from(&summary, "", THIS_MAC));
    }
    bots.extend(list_remote(data_dir, pool, &seen));
    sort_bots(&mut bots);
    Ok(BotList { bots, lifted })
}

enum HomeList {
    Answered(std::collections::HashSet<String>),
    Unlisted,
}

/// Promote only when every home answered and none of them still has this id.
/// A home that could not be listed might still be the source, so the copy stays hidden.
fn promote_placing(id: &str, homes: &[HomeList]) -> bool {
    !homes.is_empty()
        && homes.iter().all(|home| match home {
            HomeList::Answered(ids) => !ids.contains(id),
            HomeList::Unlisted => false,
        })
}

/// A verified copy stays hidden until every home has answered and the source is gone.
fn recover_placing(data_dir: &Path, pool: &crate::remote::ssh::Pool) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let Ok(servers) = crate::remote::agent_server::list_servers(&conn, |_| false) else {
        return;
    };
    drop(conn);
    let mut homes = vec![local_home_list(data_dir)];
    for server in &servers {
        homes.push(remote_home_list(data_dir, pool, &server.id));
    }
    if let Ok(placing) = twanagent_service::bots::list_placing(data_dir) {
        for record in placing {
            if !promote_placing(&record.id, &homes) {
                continue;
            }
            let _ = twanagent_service::bots::clear_placing(data_dir, &record.id);
        }
    }
    for server in servers {
        if !bot_store_ready(data_dir, pool, &server.id) {
            continue;
        }
        let Ok(ServerFrame::Bots { rows }) =
            call(data_dir, pool, &server.id, &ClientFrame::ListPlacing)
        else {
            continue;
        };
        for summary in rows {
            if !promote_placing(&summary.id, &homes) {
                continue;
            }
            let Ok(ServerFrame::Bot(mut record)) = call(
                data_dir,
                pool,
                &server.id,
                &ClientFrame::GetBot {
                    id: summary.id.clone(),
                },
            ) else {
                continue;
            };
            if !record.placing {
                continue;
            }
            record.placing = false;
            let _ = call(data_dir, pool, &server.id, &ClientFrame::SaveBot(record));
        }
    }
}

fn local_home_list(data_dir: &Path) -> HomeList {
    match twanagent_service::bots::list_records(data_dir) {
        Ok(rows) => HomeList::Answered(rows.into_iter().map(|row| row.id).collect()),
        Err(_) => HomeList::Unlisted,
    }
}

fn remote_home_list(data_dir: &Path, pool: &crate::remote::ssh::Pool, server_id: &str) -> HomeList {
    if !bot_store_ready(data_dir, pool, server_id) {
        return HomeList::Unlisted;
    }
    match call(data_dir, pool, server_id, &ClientFrame::ListBots) {
        Ok(ServerFrame::Bots { rows }) => {
            HomeList::Answered(rows.into_iter().map(|row| row.id).collect())
        }
        _ => HomeList::Unlisted,
    }
}

fn machines_blocking(data_dir: &Path, pool: &crate::remote::ssh::Pool) -> Result<Vec<BotMachine>> {
    let mut rows = vec![BotMachine {
        id: String::new(),
        name: THIS_MAC.into(),
        ready: true,
    }];
    let conn = crate::appdb::open(data_dir)?;
    for server in crate::remote::agent_server::list_servers(&conn, |_| false)? {
        if !server.paired {
            continue;
        }
        let name = if server.name.trim().is_empty() {
            "Server".to_string()
        } else {
            server.name
        };
        let id = server.id.clone();
        rows.push(BotMachine {
            id,
            name,
            ready: bot_store_ready(data_dir, pool, &server.id),
        });
    }
    Ok(rows)
}

fn create_blocking(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    home: &str,
    title: &str,
    instructions: &str,
) -> Result<DesktopBot> {
    let home = home.trim();
    if !dest_ready(data_dir, pool, home) {
        return Err(Error::Other(OFFLINE.into()));
    }
    let record = new_record(&uuid::Uuid::new_v4().to_string(), title, instructions)?;
    if home.is_empty() {
        twanagent_service::bots::write_record(data_dir, &record)?;
        return Ok(row_from_record(&record, "", THIS_MAC));
    }
    let frame = call(data_dir, pool, home, &ClientFrame::SaveBot(record.clone()))?;
    if !matches!(frame, ServerFrame::Bot(_)) {
        return Err(Error::Other("the server reply was not a frame".into()));
    }
    Ok(row_from_record(&record, home, &server_name(data_dir, home)))
}

fn open_blocking(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    home: &str,
    id: &str,
) -> Result<OpenBot> {
    let (home, record) = read_at(data_dir, pool, home, id)?;
    let home_name = match &home {
        Home::Local => THIS_MAC.to_string(),
        Home::Server(server) => server_name(data_dir, server),
    };
    Ok(OpenBot {
        home: home.id().to_string(),
        home_name,
        record,
    })
}

fn move_blocking(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    home: &str,
    id: &str,
    to: &str,
) -> Result<DesktopBot> {
    let to = to.trim();
    let (source, record) = read_at(data_dir, pool, home, id)?;
    if source.id() == to {
        return Err(Error::Other("the bot is already on this machine".into()));
    }
    let ready = dest_ready(data_dir, pool, to);
    twanagent_service::bots::refuse_move(any_task_running(&record), ready)?;
    let snapshot = match &source {
        Home::Local => local_snapshot(data_dir, id)?,
        Home::Server(server) => remote_snapshot(data_dir, pool, server, id)?,
    };
    if to.is_empty() {
        place_local(data_dir, &snapshot)?;
    } else {
        place_remote(data_dir, pool, to, &snapshot)?;
    }
    delete_source(data_dir, pool, &source, id)?;
    clear_placed(data_dir, pool, to, id, &snapshot.record)?;
    let name = if to.is_empty() {
        THIS_MAC.to_string()
    } else {
        server_name(data_dir, to)
    };
    let mut shown = snapshot.record;
    shown.placing = false;
    Ok(row_from_record(&shown, to, &name))
}

/// The copy stays hidden until the source is gone.
fn clear_placed(
    data_dir: &Path,
    pool: &crate::remote::ssh::Pool,
    home: &str,
    id: &str,
    record: &BotRecord,
) -> Result<()> {
    if home.is_empty() {
        return twanagent_service::bots::clear_placing(data_dir, id).map_err(Error::from);
    }
    let mut copy = record.clone();
    copy.placing = false;
    let frame = call(data_dir, pool, home, &ClientFrame::SaveBot(copy))?;
    if matches!(frame, ServerFrame::Bot(_)) {
        Ok(())
    } else {
        Err(Error::Other("the server reply was not a frame".into()))
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn dev_list_bots(state: State<'_, AppState>) -> Result<BotList> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || list_blocking(&data_dir, &pool)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn dev_list_bot_machines(state: State<'_, AppState>) -> Result<Vec<BotMachine>> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || machines_blocking(&data_dir, &pool)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn dev_create_bot(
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
pub async fn dev_get_bot(state: State<'_, AppState>, id: String, home: String) -> Result<OpenBot> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || open_blocking(&data_dir, &pool, &home, &id)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn dev_move_bot(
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

fn nonempty_text(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn local_task_title(title: &str, prompt: &str) -> String {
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
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    let bot_id = bot_id.trim();
    if bot_id.is_empty() {
        return Err(Error::Other("bot id is empty".into()));
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let conversation = crate::workspace::Conversation {
        id: uuid::Uuid::new_v4().to_string(),
        title: local_task_title(title, prompt),
        created_at: now.clone(),
        updated_at: now,
        kind: "chat".into(),
        messages: vec![serde_json::json!({ "role": "user", "content": prompt })],
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: nonempty_text(effort),
        model: nonempty_text(model),
        models_used: Vec::new(),
        context_window: context_window.filter(|value| *value > 0),
        permission: nonempty_text(permission),
        archived: false,
        instructions: String::new(),
        parent_id: Some(bot_id.to_string()),
    };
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
pub async fn dev_bot_prompt(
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
pub fn dev_bot_cancel(app: AppHandle, id: String) {
    twanagent_service::bots::cancel_bot(&id);
    crate::remote::hosted::dev_hosted_cancel(app, id);
}

#[tauri::command(rename_all = "snake_case")]
pub async fn dev_delete_bot(state: State<'_, AppState>, id: String, home: String) -> Result<()> {
    let data_dir = state.data_dir.clone();
    let pool = state.ssh_pool.clone();
    crate::state::run_blocking(move || delete_blocking(&data_dir, &pool, &id, &home)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn sample(id: &str) -> BotRecord {
        BotRecord {
            id: id.into(),
            title: "Ada".into(),
            instructions: "Be brief.".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            messages: Vec::new(),
            model: String::new(),
            effort: String::new(),
            permission: String::new(),
            context_window: None,
            tasks: Vec::new(),
            archived: false,
            placing: false,
        }
    }

    #[test]
    fn a_task_on_this_mac_is_inserted_in_the_desktop_store() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let project = root.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        let project_path = project.to_string_lossy().to_string();
        let saved = insert_local_task(
            &data,
            &project_path,
            "bot-1",
            "Fix",
            "do the work",
            "grok-4",
            "",
            "ask",
            None,
        )
        .unwrap();
        let desktop = crate::workspace::conv::conv_store_dir(&data, &project_path);
        let row = crate::store::with_conn(&desktop, |conn| {
            crate::store::get_conversation(conn, &saved.id)
        })
        .expect("task chat must be in the desktop store");
        assert_eq!(row.parent_id.as_deref(), Some("bot-1"));
        assert_eq!(
            row.messages[0]
                .get("content")
                .and_then(|value| value.as_str()),
            Some("do the work")
        );
        let service = twanagent_service::open_server(&project, &data).unwrap();
        assert!(
            service.get_conversation(&saved.id).is_err(),
            "a desktop turn cannot read the service project store"
        );
    }

    #[test]
    fn an_unlisted_source_does_not_promote_the_placing_copy() {
        let homes = vec![
            HomeList::Answered(std::collections::HashSet::new()),
            HomeList::Unlisted,
        ];
        assert!(
            !promote_placing("bot-1", &homes),
            "an offline source must leave the copy hidden"
        );
    }

    #[test]
    fn a_source_that_answered_without_the_id_can_be_promoted() {
        let answered = vec![
            HomeList::Answered(std::collections::HashSet::new()),
            HomeList::Answered(std::collections::HashSet::new()),
        ];
        assert!(promote_placing("bot-1", &answered));
        let mut present = std::collections::HashSet::new();
        present.insert("bot-1".to_string());
        assert!(!promote_placing("bot-1", &[HomeList::Answered(present)]));
        assert!(
            !promote_placing("bot-1", &[]),
            "no answered home is not proof the source is gone"
        );
    }

    #[test]
    fn a_failed_remote_delete_frame_stays_a_failure() {
        let err = delete_frame_result(ServerFrame::Error {
            message: "disk full".into(),
        })
        .unwrap_err();
        assert!(
            err.to_string().contains("disk full"),
            "delete failure was replaced by {err}"
        );
        assert!(delete_frame_result(ServerFrame::Ok).is_ok());
    }

    #[test]
    fn a_failed_destination_delete_stays_a_failure() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = Snapshot {
            record: sample("bot-1"),
            files: vec![],
        };
        let err = place_snapshot(
            &snapshot,
            |record| {
                twanagent_service::bots::write_record(root.path(), record).map_err(Error::from)
            },
            |_path, _bytes| Ok(()),
            || Err(Error::Other("the copied record does not match".into())),
            || Ok(Vec::new()),
            || Err(Error::Other("could not delete the copy".into())),
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("could not delete"),
            "delete failure was replaced by {err}"
        );
    }

    #[test]
    fn a_failed_copy_removes_the_partial_home() {
        let root = tempfile::tempdir().unwrap();
        let mut snapshot = Snapshot {
            record: sample("bot-1"),
            files: vec![NoteFile {
                path: "notes.md".into(),
                bytes: b"hello".to_vec(),
            }],
        };
        snapshot.record.messages = vec![serde_json::json!({"role": "user", "content": "hi"})];
        let err = place_snapshot(
            &snapshot,
            |record| {
                twanagent_service::bots::write_record(root.path(), record).map_err(Error::from)
            },
            |path, bytes| {
                twanagent_service::bots::put_file(root.path(), "bot-1", path, bytes)?;
                Ok(())
            },
            || twanagent_service::bots::read_record(root.path(), "bot-1").map_err(Error::from),
            || Ok(Vec::new()),
            || twanagent_service::bots::delete_home(root.path(), "bot-1").map_err(Error::from),
        );
        assert!(err.unwrap_err().to_string().contains("do not match"));
        assert!(twanagent_service::bots::read_record(root.path(), "bot-1").is_err());
        assert!(!twanagent_service::bots::notes_dir(root.path(), "bot-1")
            .unwrap()
            .exists());
    }

    #[test]
    fn a_checked_copy_keeps_the_notes() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = Snapshot {
            record: sample("bot-1"),
            files: vec![NoteFile {
                path: "notes.md".into(),
                bytes: b"hello".to_vec(),
            }],
        };
        place_local(root.path(), &snapshot).unwrap();
        assert_eq!(
            twanagent_service::bots::read_note(root.path(), "bot-1", "notes.md").unwrap(),
            b"hello"
        );
        assert_eq!(
            twanagent_service::bots::read_record(root.path(), "bot-1")
                .unwrap()
                .title,
            "Ada"
        );
    }

    #[test]
    fn a_running_task_is_not_a_move() {
        assert!(task_is_running("running"));
        assert!(task_is_running(""));
        assert!(!task_is_running("done"));
        assert!(!task_is_running("failed"));
    }

    #[test]
    fn listing_lifts_a_project_bot_once_and_keeps_its_task() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let store = data.join("dev").join("proj");
        fs::create_dir_all(&store).unwrap();
        let bot = crate::workspace::Conversation {
            id: "bot-1".into(),
            title: "Ada".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-02T00:00:00Z".into(),
            kind: "bot".into(),
            messages: vec![serde_json::json!({"role": "user", "content": "hello"})],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 0,
            effort: None,
            model: Some("grok-4".into()),
            models_used: Vec::new(),
            context_window: None,
            permission: None,
            archived: false,
            instructions: "Be brief.".into(),
            parent_id: None,
        };
        let task = crate::workspace::Conversation {
            id: "task-1".into(),
            title: "Fix".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "chat".into(),
            messages: vec![serde_json::json!({"role": "user", "content": "do it"})],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 1,
            effort: None,
            model: None,
            models_used: Vec::new(),
            context_window: None,
            permission: None,
            archived: false,
            instructions: String::new(),
            parent_id: Some("bot-1".into()),
        };
        crate::store::with_conn(&store, |conn| {
            crate::store::save_conversation(conn, &bot)?;
            crate::store::save_conversation(conn, &task)
        })
        .unwrap();
        let removed = lift_project(&data, "/work/app", &store).unwrap();
        assert_eq!(removed, vec!["bot-1".to_string()]);
        crate::store::with_conn(&store, |conn| {
            assert!(crate::store::get_conversation(conn, "bot-1").is_err());
            assert_eq!(
                crate::store::get_conversation(conn, "task-1")
                    .unwrap()
                    .parent_id
                    .as_deref(),
                Some("bot-1")
            );
            Ok(())
        })
        .unwrap();
        let record = twanagent_service::bots::read_record(&data, "bot-1").unwrap();
        assert_eq!(record.instructions, "Be brief.");
        assert_eq!(record.tasks[0].id, "task-1");
        assert_eq!(record.tasks[0].project, "/work/app");
        let mut changed = record.clone();
        changed.title = "Changed".into();
        twanagent_service::bots::write_record(&data, &changed).unwrap();
        crate::store::with_conn(&store, |conn| crate::store::save_conversation(conn, &bot))
            .unwrap();
        lift_project(&data, "/work/app", &store).unwrap();
        assert_eq!(
            twanagent_service::bots::read_record(&data, "bot-1")
                .unwrap()
                .title,
            "Changed"
        );
    }
}
