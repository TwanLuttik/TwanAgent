//! A bot lives in the machine data directory, not in a project.
//!
//! The notes folder is `bots/<id>/`. The record is `bot-records/<id>.json`,
//! outside that folder, so file tools cannot edit it. Task transcripts stay
//! in the project store. The record only keeps an index.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::codec::{ClientFrame, ServerFrame};
use crate::error::{Error, Result};
use crate::keys::ProviderKeys;
use crate::store::{self, Conversation};
use crate::tools::{dispatch, LocalWorkspace, ToolHost};
use crate::turn::{ModelStep, ScriptedModel};
use crate::TurnEvent;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotTask {
    pub id: String,
    pub project: String,
    pub title: String,
    /// `running`, `done`, or `failed`. A missing value is still running.
    #[serde(default = "running_status")]
    pub status: String,
    /// Folder this app opens. Empty means `project` is already that folder.
    #[serde(default)]
    pub desktop_path: String,
}

fn running_status() -> String {
    "running".into()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BotRecord {
    pub id: String,
    pub title: String,
    pub instructions: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub messages: Vec<Value>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub permission: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub tasks: Vec<BotTask>,
    #[serde(default)]
    pub archived: bool,
    /// A copy that is not the home yet. Listing keeps the source until this is cleared.
    #[serde(default)]
    pub placing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotSummary {
    pub id: String,
    pub title: String,
    pub instructions: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub permission: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub tasks: Vec<BotTask>,
    #[serde(default)]
    pub archived: bool,
    /// A copy that is not the home yet. The list hides it while the source is still there.
    #[serde(default)]
    pub placing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// One project the bot is allowed to start work in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogProject {
    pub name: String,
    pub path: String,
    /// True when this path is on the machine that is running the bot.
    pub on_bot_machine: bool,
    /// Folder this app opens. Empty means `path` is already that folder.
    #[serde(default)]
    pub desktop_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskAnswer {
    pub ok: bool,
    pub conversation_id: String,
    pub title: String,
    pub error: String,
}

#[derive(Debug, Clone)]
pub struct BotTurn {
    pub id: String,
    pub prompt: String,
    pub model: String,
    pub effort: String,
    pub permission: String,
    pub context_window: Option<u64>,
    pub catalog: Vec<CatalogProject>,
}

pub fn bot_id(id: &str) -> Result<&str> {
    let id = id.trim();
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") || id == "." {
        return Err(Error::Other("invalid bot id".into()));
    }
    Ok(id)
}

pub fn notes_dir(data_dir: &Path, id: &str) -> Result<PathBuf> {
    Ok(data_dir.join("bots").join(bot_id(id)?))
}

pub fn record_path(data_dir: &Path, id: &str) -> Result<PathBuf> {
    Ok(data_dir
        .join("bot-records")
        .join(format!("{}.json", bot_id(id)?)))
}

pub fn read_record(data_dir: &Path, id: &str) -> Result<BotRecord> {
    let path = record_path(data_dir, id)?;
    let bytes = fs::read(&path).map_err(|_| Error::NotFound("bot not found".into()))?;
    serde_json::from_slice(&bytes).map_err(|err| Error::Other(err.to_string()))
}

/// The home record. A copy that is still being placed is not the home.
pub fn read_home(data_dir: &Path, id: &str) -> Result<BotRecord> {
    let record = read_record(data_dir, id)?;
    if record.placing {
        return Err(Error::NotFound("bot not found".into()));
    }
    Ok(record)
}

pub fn clear_placing(data_dir: &Path, id: &str) -> Result<()> {
    let mut record = read_record(data_dir, id)?;
    if !record.placing {
        return Ok(());
    }
    record.placing = false;
    write_record(data_dir, &record)
}

pub fn bot_busy(id: &str) -> bool {
    crate::session::turn_busy(id)
}

pub fn write_record(data_dir: &Path, record: &BotRecord) -> Result<()> {
    let path = record_path(data_dir, &record.id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_vec_pretty(record)?;
    let tmp = path.with_extension("json.tmp");
    {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&body)?;
        file.sync_all()?;
    }
    fs::rename(&tmp, &path)?;
    Ok(())
}

pub fn list_records(data_dir: &Path) -> Result<Vec<BotSummary>> {
    let dir = data_dir.join("bot-records");
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut rows = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if let Ok(record) = read_record(data_dir, id) {
            if record.placing {
                continue;
            }
            rows.push(summary_of(&record));
        }
    }
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.title.cmp(&b.title)));
    Ok(rows)
}

/// Copies that are not the home yet. A list hides these while the source is still there.
pub fn list_placing(data_dir: &Path) -> Result<Vec<BotRecord>> {
    let dir = data_dir.join("bot-records");
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut rows = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if let Ok(record) = read_record(data_dir, id) {
            if record.placing {
                rows.push(record);
            }
        }
    }
    Ok(rows)
}

pub fn as_conversation(record: &BotRecord) -> Conversation {
    Conversation {
        id: record.id.clone(),
        title: record.title.clone(),
        created_at: record.created_at.clone(),
        updated_at: record.updated_at.clone(),
        kind: "bot".into(),
        messages: record.messages.clone(),
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: nonempty(&record.effort),
        model: nonempty(&record.model),
        models_used: Vec::new(),
        context_window: record.context_window,
        permission: nonempty(&record.permission),
        archived: record.archived,
        instructions: record.instructions.clone(),
        parent_id: None,
    }
}

fn summary_of(record: &BotRecord) -> BotSummary {
    BotSummary {
        id: record.id.clone(),
        title: record.title.clone(),
        instructions: record.instructions.clone(),
        created_at: record.created_at.clone(),
        updated_at: record.updated_at.clone(),
        model: record.model.clone(),
        effort: record.effort.clone(),
        permission: record.permission.clone(),
        context_window: record.context_window,
        tasks: record.tasks.clone(),
        archived: record.archived,
        placing: record.placing,
    }
}

/// Remove the record and the notes. A missing home is already gone.
pub fn delete_home(data_dir: &Path, id: &str) -> Result<()> {
    let record = record_path(data_dir, id)?;
    if record.exists() {
        fs::remove_file(&record)?;
    }
    let notes = notes_dir(data_dir, id)?;
    if notes.exists() {
        fs::remove_dir_all(&notes)?;
    }
    Ok(())
}

pub fn catalog_lines(catalog: &[CatalogProject]) -> String {
    if catalog.is_empty() {
        return "None.".into();
    }
    catalog
        .iter()
        .map(|row| {
            let place = if row.on_bot_machine {
                "this machine"
            } else {
                "another machine"
            };
            format!("- {} — {} ({place})", row.name, row.path)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn task_lines(tasks: &[BotTask]) -> String {
    if tasks.is_empty() {
        return "None.".into();
    }
    tasks
        .iter()
        .map(|task| {
            let state = match task.status.trim() {
                "" | "running" => "running",
                other => other,
            };
            format!(
                "- {} ({}) {state} project {}",
                task.title, task.id, task.project
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// System text for a bot turn. The coding prompt is not used.
pub fn prompt(instructions: &str, folder: &Path, tasks: &str, catalog: &str) -> String {
    let instructions = instructions.trim();
    let tasks = if tasks.trim().is_empty() {
        "None."
    } else {
        tasks.trim()
    };
    let catalog = if catalog.trim().is_empty() {
        "None."
    } else {
        catalog.trim()
    };
    format!(
        "You are a bot in TwanAgent.\n\
         Instructions:\n{instructions}\n\n\
         Your notes folder is {folder}.\n\
         You may keep notes there with list_dir, read_file, write_file, and edit_file. \
         Paths must stay inside that folder. You cannot edit the project, run a shell, or use git from this thread.\n\
         The user sees your text and one row per task. Tool calls stay hidden.\n\
         Answer questions and small talk yourself. When the request needs work in a project, call start_task \
         with a title, a prompt, and a project path from the list below. Copy any notes the task needs into that prompt. \
         Do not steer a task that is already running. A new request starts another task.\n\
         A message that starts with [[bot-status]] is a hidden note, not the user. \
         It names a task that finished or failed. Tell the user in one sentence. \
         Do not start a task just to report that.\n\
         Projects you can start work in:\n{catalog}\n\
         Tasks already started:\n{tasks}",
        folder = folder.display(),
    )
}

pub fn tool_defs() -> Vec<Value> {
    json!([
        {
            "type": "function",
            "function": {
                "name": "list_dir",
                "description": "List files and folders inside this bot's notes folder.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative folder path. Empty for the notes folder itself." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a UTF-8 text file inside this bot's notes folder.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "offset": { "type": "integer" },
                        "limit": { "type": "integer" }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Create or overwrite a UTF-8 text file inside this bot's notes folder.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "contents": { "type": "string" }
                    },
                    "required": ["path", "contents"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "edit_file",
                "description": "Replace one unique occurrence of old_string with new_string inside this bot's notes folder.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "old_string": { "type": "string" },
                        "new_string": { "type": "string" }
                    },
                    "required": ["path", "old_string", "new_string"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "start_task",
                "description": "Start project work in a background chat. title is the row label. prompt is the full task. project is a path from the catalog. Does not change a task that is already running.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string" },
                        "prompt": { "type": "string" },
                        "project": { "type": "string", "description": "A project path from the catalog." }
                    },
                    "required": ["title", "prompt", "project"]
                }
            }
        }
    ])
    .as_array()
    .cloned()
    .unwrap_or_default()
}

pub fn find_catalog<'a>(
    catalog: &'a [CatalogProject],
    project: &str,
) -> Result<&'a CatalogProject> {
    let project = normalize_path(project);
    if project.is_empty() {
        return Err(Error::Other("unknown project".into()));
    }
    catalog
        .iter()
        .find(|row| normalize_path(&row.path) == project)
        .ok_or_else(|| Error::Other("unknown project".into()))
}

fn normalize_path(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).to_string()
}

/// Refuse the move before any file is copied.
pub fn refuse_move(task_running: bool, dest_ready: bool) -> Result<()> {
    if task_running {
        return Err(Error::Other("a task is still running".into()));
    }
    if !dest_ready {
        return Err(Error::Other("that server is offline or not paired".into()));
    }
    Ok(())
}

pub fn put_file(data_dir: &Path, id: &str, rel: &str, bytes: &[u8]) -> Result<BotFile> {
    let notes = ensure_notes(data_dir, id)?;
    let path = crate::files::resolve(&notes, rel)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&path, bytes)?;
    Ok(file_row(&notes, &path)?)
}

pub fn read_note(data_dir: &Path, id: &str, rel: &str) -> Result<Vec<u8>> {
    let notes = notes_dir(data_dir, id)?;
    let path = crate::files::resolve(&notes, rel)?;
    Ok(fs::read(path)?)
}

pub fn list_files(data_dir: &Path, id: &str) -> Result<Vec<BotFile>> {
    let notes = notes_dir(data_dir, id)?;
    if !notes.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    walk_files(&notes, &notes, &mut files)?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn ensure_notes(data_dir: &Path, id: &str) -> Result<PathBuf> {
    let notes = notes_dir(data_dir, id)?;
    fs::create_dir_all(&notes)?;
    Ok(notes)
}

fn walk_files(root: &Path, dir: &Path, out: &mut Vec<BotFile>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = entry.metadata()?;
        if meta.is_dir() {
            walk_files(root, &path, out)?;
            continue;
        }
        if meta.is_file() {
            out.push(file_row(root, &path)?);
        }
    }
    Ok(())
}

fn file_row(root: &Path, path: &Path) -> Result<BotFile> {
    let rel = relative_note(root, path)?;
    let bytes = fs::read(path)?;
    Ok(BotFile {
        path: rel,
        size: bytes.len() as u64,
        sha256: sha256_hex(&bytes),
    })
}

/// `resolve` returns a canonical path. The notes folder may still be the symlink tempfile uses.
fn relative_note(root: &Path, path: &Path) -> Result<String> {
    let rel = fs::canonicalize(root)
        .ok()
        .zip(fs::canonicalize(path).ok())
        .and_then(|(root, path)| path.strip_prefix(&root).ok().map(|rel| rel.to_path_buf()))
        .or_else(|| path.strip_prefix(root).ok().map(|rel| rel.to_path_buf()))
        .ok_or_else(|| Error::Other("path is outside the bot folder".into()))?;
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn files_match(left: &[BotFile], right: &[BotFile]) -> Result<()> {
    if left.len() != right.len() {
        return Err(Error::Other("the copied notes do not match".into()));
    }
    for file in left {
        let Some(other) = right.iter().find(|row| row.path == file.path) else {
            return Err(Error::Other("the copied notes do not match".into()));
        };
        if other.size != file.size || other.sha256 != file.sha256 {
            return Err(Error::Other("the copied notes do not match".into()));
        }
    }
    Ok(())
}

/// One project bot, already loaded. The store schemas differ, so each caller reads its own rows.
pub struct LiftSource {
    pub id: String,
    pub title: String,
    pub instructions: String,
    pub created_at: String,
    pub updated_at: String,
    pub messages: Vec<Value>,
    pub model: String,
    pub effort: String,
    pub permission: String,
    pub context_window: Option<u64>,
    pub archived: bool,
    /// Task id and title. The project path is the store this row came from.
    pub tasks: Vec<(String, String)>,
}

/// Write the home record once. A record that is already there is left alone.
pub fn lift_bot(
    data_dir: &Path,
    project: &str,
    source: LiftSource,
    running: &dyn Fn(&str) -> bool,
) -> Result<()> {
    if read_record(data_dir, &source.id).is_ok() {
        return Ok(());
    }
    let tasks = source
        .tasks
        .into_iter()
        .map(|(id, title)| BotTask {
            status: if running(&id) {
                running_status()
            } else {
                "done".into()
            },
            id,
            project: project.to_string(),
            title,
            desktop_path: project.to_string(),
        })
        .collect();
    write_record(
        data_dir,
        &BotRecord {
            id: source.id,
            title: source.title,
            instructions: source.instructions,
            created_at: source.created_at,
            updated_at: source.updated_at,
            messages: source.messages,
            model: source.model,
            effort: source.effort,
            permission: source.permission,
            context_window: source.context_window,
            tasks,
            archived: source.archived,
            placing: false,
        },
    )
}

/// Write a record for a project-scoped bot row, once. The caller deletes the project row.
pub fn lift_store(data_dir: &Path, project: &str, store_dir: &Path) -> Result<Vec<String>> {
    let summaries = store::with_conn(store_dir, store::list_conversation_summaries)?;
    let mut removed = Vec::new();
    for row in &summaries {
        if row.kind != "bot" {
            continue;
        }
        let full = store::with_conn(store_dir, |conn| store::get_conversation(conn, &row.id))?;
        let tasks = summaries
            .iter()
            .filter(|task| task.parent_id.as_deref() == Some(row.id.as_str()))
            .map(|task| (task.id.clone(), task.title.clone()))
            .collect();
        lift_bot(
            data_dir,
            project,
            LiftSource {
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
            &|id| crate::session::turn_busy(id),
        )?;
        store::with_conn(store_dir, |conn| store::delete_conversation(conn, &row.id))?;
        removed.push(row.id.clone());
    }
    Ok(removed)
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
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err(Error::Other("prompt is empty".into()));
    }
    let bot_id = bot_id.trim();
    if bot_id.is_empty() {
        return Err(Error::Other("bot id is empty".into()));
    }
    let title = task_title(title, prompt);
    let now = now();
    let conversation = Conversation {
        id: new_id(),
        title,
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
    };
    let service = crate::open_server(project, data_dir)?;
    service.save_conversation(&conversation)?;
    Ok(conversation)
}

fn task_title(title: &str, prompt: &str) -> String {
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

fn nonempty(value: &str) -> Option<String> {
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
    lower.contains("unknown variant") || lower.contains("list_bots") || lower.contains("submit_bot")
}

pub fn update_server_message() -> &'static str {
    "Update this server before using it for a bot."
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::turn::ModelStep;

    struct TaskThenText;

    impl ScriptedModel for TaskThenText {
        fn steps(&self) -> Vec<ModelStep> {
            vec![
                ModelStep::Tool {
                    id: "t1".into(),
                    name: "start_task".into(),
                    arguments: r#"{"title":"Fix","prompt":"do the work","project":"/other"}"#
                        .into(),
                },
                ModelStep::Text("Started.".into()),
            ]
        }
    }

    fn sample(id: &str) -> BotRecord {
        BotRecord {
            id: id.into(),
            title: "Ada".into(),
            instructions: "Be brief.".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            messages: Vec::new(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            context_window: None,
            tasks: Vec::new(),
            archived: false,
            placing: false,
        }
    }

    fn save_task(
        entry: &CatalogProject,
        title: &str,
        prompt: &str,
        record: &BotRecord,
        root: &Path,
    ) -> Result<TaskAnswer> {
        let conversation = create_project_task(
            root,
            Path::new(&entry.path),
            &record.id,
            title,
            prompt,
            &record.model,
            &record.effort,
            &record.permission,
            record.context_window,
        )?;
        Ok(TaskAnswer {
            ok: true,
            conversation_id: conversation.id,
            title: conversation.title,
            error: String::new(),
        })
    }

    #[test]
    fn task_lines_print_the_saved_status_not_this_process() {
        let tasks = vec![
            BotTask {
                id: "run".into(),
                project: "/work".into(),
                title: "Fix".into(),
                status: "running".into(),
                desktop_path: String::new(),
            },
            BotTask {
                id: "done".into(),
                project: "/work".into(),
                title: "Ship".into(),
                status: "done".into(),
                desktop_path: String::new(),
            },
            BotTask {
                id: "bad".into(),
                project: "/other".into(),
                title: "Break".into(),
                status: "failed".into(),
                desktop_path: String::new(),
            },
        ];
        let lines = task_lines(&tasks);
        assert!(lines.contains("Fix (run) running"), "{lines}");
        assert!(lines.contains("Ship (done) done"), "{lines}");
        assert!(lines.contains("Break (bad) failed"), "{lines}");
        assert!(!lines.contains("idle"), "{lines}");
        let blank = task_lines(&[BotTask {
            id: "w".into(),
            project: "/work".into(),
            title: "Wait".into(),
            status: String::new(),
            desktop_path: String::new(),
        }]);
        assert!(blank.contains("Wait (w) running"), "{blank}");
    }

    #[test]
    fn a_notes_path_outside_the_folder_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let err = put_file(root.path(), "bot-1", "../secret.txt", b"no").unwrap_err();
        assert!(
            err.to_string().contains("outside") || err.to_string().contains("relative"),
            "{err}"
        );
        assert!(!root.path().join("secret.txt").exists());
        let secret = root.path().join("secret.txt");
        let abs = put_file(root.path(), "bot-1", &secret.to_string_lossy(), b"no").unwrap_err();
        assert!(abs.to_string().contains("path must be relative"), "{abs}");
        assert!(!secret.exists());
        put_file(root.path(), "bot-1", "notes.md", b"hi").unwrap();
        assert_eq!(
            fs::read(root.path().join("bots/bot-1/notes.md")).unwrap(),
            b"hi"
        );
    }

    #[test]
    fn start_task_accepts_a_catalog_path_and_refuses_any_other() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        let mut record = sample("bot-1");
        write_record(root.path(), &record).unwrap();
        let catalog = vec![CatalogProject {
            name: "Proj".into(),
            path: project.to_string_lossy().into_owned(),
            on_bot_machine: true,
            desktop_path: String::new(),
        }];
        let gate = crate::turn::TurnGate::new();
        let root_path = root.path().to_path_buf();
        let bad = start_task_tool(
            root.path(),
            &mut record,
            &catalog,
            r#"{"title":"X","prompt":"go","project":"/nope"}"#,
            &AtomicBool::new(false),
            &gate,
            &mut |entry, title, prompt, bot| save_task(entry, title, prompt, bot, &root_path),
            &mut |_| {},
        );
        assert!(bad.contains("unknown project"), "{bad}");
        assert!(record.tasks.is_empty());
        let started = AtomicBool::new(false);
        let good = start_task_tool(
            root.path(),
            &mut record,
            &catalog,
            &format!(
                r#"{{"title":"Fix","prompt":"go","project":"{}"}}"#,
                project.display()
            ),
            &AtomicBool::new(false),
            &gate,
            &mut |entry, title, prompt, bot| {
                started.store(true, Ordering::Relaxed);
                save_task(entry, title, prompt, bot, &root_path)
            },
            &mut |frame| {
                if matches!(frame, ServerFrame::TaskStarted { .. }) {
                    assert!(
                        started.load(Ordering::Relaxed),
                        "the project turn starts before the desktop is told"
                    );
                }
            },
        );
        assert!(good.contains("running"), "{good}");
        assert_eq!(record.tasks.len(), 1);
        let opened = crate::open_server(&project, root.path()).unwrap();
        let saved = opened.get_conversation(&record.tasks[0].id).unwrap();
        assert_eq!(saved.parent_id.as_deref(), Some("bot-1"));
    }

    #[test]
    fn a_cross_machine_start_waits_for_the_result() {
        let root = tempfile::tempdir().unwrap();
        let record = sample("bot-1");
        write_record(root.path(), &record).unwrap();
        let turn = BotTurn {
            id: "bot-1".into(),
            prompt: "fix it".into(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            context_window: None,
            catalog: vec![CatalogProject {
                name: "Other".into(),
                path: "/other".into(),
                on_bot_machine: false,
                desktop_path: String::new(),
            }],
        };
        let gate = crate::turn::TurnGate::new();
        let saved = run_scripted(
            root.path(),
            &turn,
            &TaskThenText,
            &gate,
            &mut |_, _, _, _| {
                Err(Error::Other(
                    "this project is not on the bot machine".into(),
                ))
            },
            &mut |frame| {
                let ServerFrame::StartTask { nonce, title, .. } = frame else {
                    return;
                };
                gate.answer_task(
                    *nonce,
                    TaskAnswer {
                        ok: true,
                        conversation_id: "c-9".into(),
                        title: title.clone(),
                        error: String::new(),
                    },
                );
            },
        )
        .unwrap();
        let tool = saved
            .messages
            .iter()
            .find(|row| row["role"] == "tool")
            .unwrap();
        assert!(tool["content"].as_str().unwrap().contains("c-9"));
        assert_eq!(saved.messages.last().unwrap()["content"], "Started.");
        assert_eq!(saved.tasks[0].id, "c-9");
        assert_eq!(saved.tasks[0].project, "/other");
    }

    #[test]
    fn a_placing_copy_is_not_the_home_until_it_is_cleared() {
        let root = tempfile::tempdir().unwrap();
        let mut record = sample("bot-1");
        record.placing = true;
        write_record(root.path(), &record).unwrap();
        put_file(root.path(), "bot-1", "notes.md", b"hello").unwrap();
        assert!(list_records(root.path()).unwrap().is_empty());
        assert!(read_home(root.path(), "bot-1").is_err());
        assert_eq!(list_placing(root.path()).unwrap().len(), 1);
        clear_placing(root.path(), "bot-1").unwrap();
        let home = read_home(root.path(), "bot-1").unwrap();
        assert!(!home.placing);
        assert_eq!(list_records(root.path()).unwrap()[0].id, "bot-1");
        assert_eq!(
            fs::read(notes_dir(root.path(), "bot-1").unwrap().join("notes.md")).unwrap(),
            b"hello"
        );
    }

    #[test]
    fn a_late_task_result_does_not_fill_the_next_wait() {
        let gate = crate::turn::TurnGate::new();
        let (first, _older) = gate.arm_task();
        let (second, current) = gate.arm_task();
        assert!(!gate.answer_task(
            first,
            TaskAnswer {
                ok: true,
                conversation_id: "old".into(),
                title: "Old".into(),
                error: String::new(),
            }
        ));
        assert!(gate.answer_task(
            second,
            TaskAnswer {
                ok: true,
                conversation_id: "new".into(),
                title: "New".into(),
                error: String::new(),
            }
        ));
        let answer = current
            .wait(&AtomicBool::new(false), Duration::from_secs(1))
            .unwrap();
        assert_eq!(answer.conversation_id, "new");
    }

    #[test]
    fn a_running_task_refuses_the_move() {
        let err = refuse_move(true, true).unwrap_err();
        assert!(err.to_string().contains("running"), "{err}");
        assert!(refuse_move(false, false)
            .unwrap_err()
            .to_string()
            .contains("paired"));
        assert!(refuse_move(false, true).is_ok());
    }

    #[test]
    fn listing_lifts_a_project_bot_once_and_keeps_its_tasks() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        let data = root.path().join("data");
        let service = crate::open_server(&project, &data).unwrap();
        let bot = Conversation {
            id: "bot-1".into(),
            title: "Ada".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-02T00:00:00Z".into(),
            kind: "bot".into(),
            messages: vec![json!({"role":"user","content":"hello"})],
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
        let task = Conversation {
            id: "task-1".into(),
            title: "Fix".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "chat".into(),
            messages: vec![json!({"role":"user","content":"do it"})],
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
        service.save_conversation(&bot).unwrap();
        service.save_conversation(&task).unwrap();
        let removed = lift_store(&data, &project.to_string_lossy(), &service.store_dir).unwrap();
        assert_eq!(removed, vec!["bot-1".to_string()]);
        assert!(service.get_conversation("bot-1").is_err());
        assert_eq!(
            service
                .get_conversation("task-1")
                .unwrap()
                .parent_id
                .as_deref(),
            Some("bot-1")
        );
        let record = read_record(&data, "bot-1").unwrap();
        assert_eq!(record.messages[0]["content"], "hello");
        assert_eq!(record.tasks[0].id, "task-1");
        assert_eq!(record.instructions, "Be brief.");
        let mut changed = record.clone();
        changed.title = "Changed".into();
        write_record(&data, &changed).unwrap();
        service.save_conversation(&bot).unwrap();
        lift_store(&data, &project.to_string_lossy(), &service.store_dir).unwrap();
        assert_eq!(read_record(&data, "bot-1").unwrap().title, "Changed");
        assert!(service.get_conversation("task-1").is_ok());
    }

    #[test]
    fn local_task_model_uses_the_catalog_path() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("app");
        fs::create_dir_all(&project).unwrap();
        write_record(root.path(), &sample("bot-1")).unwrap();
        let path = project.to_string_lossy().into_owned();
        let turn = BotTurn {
            id: "bot-1".into(),
            prompt: "work".into(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            context_window: None,
            catalog: vec![CatalogProject {
                name: "App".into(),
                path: path.clone(),
                on_bot_machine: true,
                desktop_path: String::new(),
            }],
        };
        let mut record = read_record(root.path(), "bot-1").unwrap();
        let gate = crate::turn::TurnGate::new();
        let text = start_task_tool(
            root.path(),
            &mut record,
            &turn.catalog,
            &format!(r#"{{"title":"Ship","prompt":"ship it","project":"{path}"}}"#),
            &AtomicBool::new(false),
            &gate,
            &mut |entry, title, prompt, bot| save_task(entry, title, prompt, bot, root.path()),
            &mut |_| {},
        );
        assert!(text.contains("running"), "{text}");
        let opened = crate::open_server(&project, root.path()).unwrap();
        let saved = opened.get_conversation(&record.tasks[0].id).unwrap();
        assert_eq!(saved.parent_id.as_deref(), Some("bot-1"));
        assert_eq!(saved.messages[0]["content"], "ship it");
    }

    #[test]
    fn get_bot_file_reads_a_note_and_refuses_a_path_outside() {
        let root = tempfile::tempdir().unwrap();
        write_record(root.path(), &sample("bot-1")).unwrap();
        put_file(root.path(), "bot-1", "notes.md", b"hello").unwrap();
        let outside = handle_store(
            root.path(),
            ClientFrame::GetBotFile {
                id: "bot-1".into(),
                path: "../secret".into(),
            },
        );
        assert!(matches!(outside, ServerFrame::Error { .. }), "{outside:?}");
        let frame = handle_store(
            root.path(),
            ClientFrame::GetBotFile {
                id: "bot-1".into(),
                path: "notes.md".into(),
            },
        );
        let ServerFrame::BotFileBytes { bytes, path } = frame else {
            panic!("{frame:?}");
        };
        assert_eq!(path, "notes.md");
        let decoded =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, bytes).unwrap();
        assert_eq!(decoded, b"hello");
    }
}
