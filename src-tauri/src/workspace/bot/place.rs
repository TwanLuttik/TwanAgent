// A bot has one home: this Mac, or one paired server.
// Moving copies the record and the notes, checks them, then removes the source.
// Task conversations stay in their project stores.

use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{Error, Result};
use crate::state::AppState;
use twanagent_service::bot::{BotFile, BotRecord, BotSummary, BotTask};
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

pub(crate) use twanagent_service::bot::task_is_running;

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
