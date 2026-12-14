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
