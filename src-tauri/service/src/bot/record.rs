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
