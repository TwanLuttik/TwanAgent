use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::edit::{self, FileEdit};
use crate::error::{Error, Result};
use crate::files;
use crate::tool_paths::{self, Target};
use crate::search::{self, GlobQuery, GrepQuery};

/// Description of a file tool's `path`, shared by the server and desktop schemas.
pub const PATH_HELP: &str = "Path relative to the workspace, or an absolute path inside it. Use scratch://<name> for a temporary file in this chat's scratch folder.";

/// Schema for `edit_file`, shared by the server and the desktop.
pub fn edit_file_def() -> Value {
    let replace_all = serde_json::json!({ "type": "boolean", "description": "Replace every occurrence of old_string. Defaults to false, where old_string must match once." });
    serde_json::json!({
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": "Replace exact text in a file. Send old_string and new_string for one change, or edits for several changes to the same file. old_string must match once unless replace_all is true.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": PATH_HELP },
                    "old_string": { "type": "string", "description": "Exact text to replace. Required unless edits is set." },
                    "new_string": { "type": "string", "description": "Replacement text. Required unless edits is set." },
                    "replace_all": replace_all,
                    "edits": {
                        "type": "array",
                        "description": "Several changes, applied in order instead of old_string and new_string. If one fails, none are applied.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_string": { "type": "string" },
                                "new_string": { "type": "string" },
                                "replace_all": replace_all
                            },
                            "required": ["old_string", "new_string"]
                        }
                    }
                },
                "required": ["path"]
            }
        }
    })
}

/// Schema for `load_skill`, shared by the server and the desktop.
pub fn load_skill_def() -> Value {
    serde_json::json!({
        "type": "function",
        "function": {
            "name": "load_skill",
            "description": "Read one enabled skill's instructions. Call this before following a skill named in the system prompt. Pass file to read a companion file the skill refers to.",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Skill name from the system prompt." },
                    "file": { "type": "string", "description": "Optional companion file, relative to the skill folder, such as references/api.md." },
                    "offset": { "type": "integer", "description": "Optional 1-based line to continue a long file from." }
                },
                "required": ["name"]
            }
        }
    })
}

pub fn tool_status(name: &str, arguments: &str) -> String {
    let args: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
    let path = args
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    match name {
        "read_file" => {
            let range = read_range_label(&args);
            if range.is_empty() {
                format!("Reading {}", label(path))
            } else {
                format!("Reading {} {range}", label(path))
            }
        }
        "write_file" => format!("Writing {}", label(path)),
        "edit_file" => format!("Editing {}", label(path)),
        "list_dir" => format!("Listing {}", if path.is_empty() { "." } else { path }),
        "grep" => {
            let pattern = args
                .get("pattern")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if pattern.is_empty() {
                "Searching".into()
            } else {
                format!("Searching for {pattern}")
            }
        }
        "glob" => {
            let pattern = args
                .get("pattern")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if pattern.is_empty() {
                "Finding files".into()
            } else {
                format!("Finding {pattern}")
            }
        }
        "run_command" => {
            let description = args
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if description.is_empty() {
                "Running a command".into()
            } else {
                format!("Running {description}")
            }
        }
        "browser_screenshot" => {
            let url = args.get("url").and_then(Value::as_str).unwrap_or("").trim();
            let host = page_host(url);
            if host.is_empty() {
                "Opening a page".into()
            } else {
                format!("Opening {host}")
            }
        }
        "load_skill" => {
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if name.is_empty() {
                "Loading a skill".into()
            } else {
                format!("Loading {name}")
            }
        }
        "request_credential" => "Waiting for a credential".into(),
        "run_interactive" => "Waiting for you in the terminal".into(),
        other if other.starts_with("mcp__") => {
            format!(
                "MCP {}",
                other.trim_start_matches("mcp__").replace("__", " ")
            )
        }
        other => format!("Using {other}"),
    }
}

fn page_host(raw: &str) -> String {
    let rest = raw
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    rest.split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_end_matches('.')
        .to_string()
}

fn label(path: &str) -> &str {
    if path.is_empty() {
        "a file"
    } else {
        path
    }
}

fn read_int(args: &Value, key: &str) -> Option<u32> {
    args.get(key).and_then(files::parse_line_int)
}

fn read_range_label(args: &Value) -> String {
    let offset = read_int(args, "offset");
    let limit = read_int(args, "limit");
    match (offset, limit) {
        (None, None) => String::new(),
        (Some(start), Some(count)) if count > 0 => format!("({start} - {})", start + count - 1),
        (None, Some(count)) if count > 0 => format!("(1 - {count})"),
        (Some(start), _) => format!("({start}+)"),
        _ => String::new(),
    }
}

pub trait Workspace: Sync {
    fn read(&self, path: &str) -> Result<String>;
    fn write(&self, path: &str, contents: &str) -> Result<()>;
    fn edit(&self, path: &str, old: &str, new: &str) -> Result<()>;
    /// Several edits, or `replace_all`, in one write. Returns the number of replacements.
    fn edit_many(&self, path: &str, edits: &[FileEdit]) -> Result<usize> {
        let (next, count) = edit::apply_edits(&self.read(path)?, edits)?;
        self.write(path, &next)?;
        Ok(count)
    }
    /// The folder on this machine. `None` leaves absolute paths to the workspace itself.
    fn root(&self) -> Option<&Path> {
        None
    }
    fn list(&self, path: &str) -> Result<String>;
    fn grep(&self, pattern: &str, path: &str, glob: &str) -> Result<String>;
    fn glob(&self, pattern: &str, path: &str) -> Result<String>;
    fn run(&self, command: &str) -> Result<String>;
    /// `run` with the sentence the model gave for it. Hosts that show commands use that.
    fn run_described(&self, command: &str, _description: &str) -> Result<String> {
        self.run(command)
    }
    /// `run_described` with every argument of the call.
    fn run_call(&self, command: &str, description: &str, _args: &Value) -> Result<String> {
        self.run_described(command, description)
    }
    /// Hides secrets in a tool result before it is stored.
    fn redact(&self, text: String) -> String {
        text
    }
}

pub trait ToolHost: Sync {
    fn allow_shell(&self, command: &str) -> bool;
    /// A tool this process runs itself. `None` leaves the workspace tools in charge.
    /// Git, plan, subagents, journey notes, and web search use this on the desktop.
    fn extra(&self, _name: &str, _arguments: &str) -> Option<String> {
        None
    }
    /// The chat these tools run for. It owns a scratch folder.
    fn conversation(&self) -> Option<&str> {
        None
    }
}

pub struct LocalWorkspace {
    pub root: PathBuf,
}

impl Workspace for LocalWorkspace {
    fn read(&self, path: &str) -> Result<String> {
        files::read_file(&self.root, path)
    }
    fn write(&self, path: &str, contents: &str) -> Result<()> {
        files::write_file(&self.root, path, contents)
    }
    fn edit(&self, path: &str, old: &str, new: &str) -> Result<()> {
        edit::edit_file(&self.root, path, old, new)
    }
    fn edit_many(&self, path: &str, edits: &[FileEdit]) -> Result<usize> {
        edit::edit_file_many(&self.root, path, edits)
    }
    fn root(&self) -> Option<&Path> {
        Some(&self.root)
    }
    fn list(&self, path: &str) -> Result<String> {
        Ok(files::list_dir(&self.root, path)?
            .into_iter()
            .map(|(name, dir)| format!("{}\t{name}", if dir { "dir" } else { "file" }))
            .collect::<Vec<_>>()
            .join("\n"))
    }
    fn grep(&self, pattern: &str, path: &str, glob: &str) -> Result<String> {
        search::grep(
            &self.root,
            &GrepQuery {
                pattern: pattern.to_string(),
                path: path.to_string(),
                glob: glob.to_string(),
            },
        )
    }
    fn glob(&self, pattern: &str, path: &str) -> Result<String> {
        search::glob(
            &self.root,
            &GlobQuery {
                pattern: pattern.to_string(),
                path: path.to_string(),
            },
        )
    }
    fn run(&self, command: &str) -> Result<String> {
        files::run_command(&self.root, command)
    }
}

/// History keeps only the path of an earlier write. A copied call has no contents,
/// or it still carries the old `omitted` marker. Either one must not touch the file.
fn replayed_write(args: &Value) -> bool {
    args.get("omitted").is_some() || args.get("contents").and_then(Value::as_str).is_none()
}

/// Same for edits. `omitted` is not a parameter, so a call that includes it is a replay
/// even when it also carries text.
fn replayed_edit(args: &Value) -> bool {
    args.get("omitted").is_some()
        || (arg(args, "old_string").is_empty() && edit_list(args).is_none())
}

fn arg<'a>(args: &'a Value, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or("")
}

fn flag(args: &Value, key: &str) -> bool {
    match args.get(key) {
        Some(Value::Bool(on)) => *on,
        Some(Value::String(text)) => text.trim().eq_ignore_ascii_case("true"),
        _ => false,
    }
}

/// The `edits` argument. Some models send an array as a JSON string.
fn edit_list(args: &Value) -> Option<Value> {
    let list = match args.get("edits")? {
        Value::Null => return None,
        Value::String(text) if text.trim().is_empty() => return None,
        Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Bool(false)),
        other => other.clone(),
    };
    match &list {
        Value::Array(rows) if rows.is_empty() => None,
        _ => Some(list),
    }
}

fn one_edit(args: &Value) -> FileEdit {
    FileEdit {
        old: arg(args, "old_string").into(),
        new: arg(args, "new_string").into(),
        replace_all: flag(args, "replace_all"),
    }
}

/// The replacements an `edit_file` call asks for.
pub(crate) fn edits_of(args: &Value) -> Result<Vec<FileEdit>> {
    parse_edits(args)
}

fn parse_edits(args: &Value) -> Result<Vec<FileEdit>> {
    let mut edits = Vec::new();
    if !arg(args, "old_string").is_empty() {
        edits.push(one_edit(args));
    }
    if let Some(list) = edit_list(args) {
        let Value::Array(rows) = list else {
            return Err(Error::Other(
                "edits must be an array of {old_string, new_string} objects".into(),
            ));
        };
        for (i, row) in rows.iter().enumerate() {
            if row.get("new_string").and_then(Value::as_str).is_none() {
                return Err(Error::Other(format!(
                    "edits[{i}] has no new_string. Send \"\" to delete the text."
                )));
            }
            edits.push(one_edit(row));
        }
    }
    Ok(edits)
}

fn is_file_tool(name: &str) -> bool {
    matches!(
        name,
        "read_file" | "list_dir" | "grep" | "glob" | "write_file" | "edit_file"
    )
}

pub fn dispatch(
    workspace: &dyn Workspace,
    host: &dyn ToolHost,
    permission: &str,
    name: &str,
    arguments: &str,
) -> Result<String> {
    let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| serde_json::json!({}));
    let text = |key: &str| arg(&args, key).to_string();
    let chat = host.conversation().filter(|id| !id.trim().is_empty());
    if let Some(text) = host.extra(name, arguments) {
        return Ok(text);
    }
    if permission == "read-only" && matches!(name, "write_file" | "edit_file" | "run_command") {
        return Ok(format!("Error: {name} is blocked in read-only mode."));
    }
    if is_file_tool(name) {
        let given = arg(&args, "path");
        if let Some(root) = workspace.root().filter(|_| tool_paths::needs_route(given)) {
            return match tool_paths::route(root, chat, name, given)? {
                Target::Workspace(rel) => file_tool(workspace, name, &args, &rel, &rel),
                Target::Outside { root, rel } => {
                    let shown = tool_paths::shown(&root, &rel);
                    let outside = LocalWorkspace { root };
                    let out = file_tool(&outside, name, &args, &rel, &shown)?;
                    Ok(if matches!(name, "grep" | "glob") {
                        tool_paths::prefix_hits(&out, &outside.root)
                    } else {
                        out
                    })
                }
            };
        }
        return file_tool(workspace, name, &args, given, given);
    }
    match name {
        "run_command" => {
            let command = text("command");
            if command.trim().is_empty() {
                return Err(Error::Other("command is empty".into()));
            }
            if permission == "ask" && !host.allow_shell(&command) {
                return Ok("User skipped this command.".into());
            }
            let run = || workspace.run_call(&command, &text("description"), &args);
            match chat {
                Some(id) => tool_paths::with_scratch(id, run),
                None => run(),
            }
        }
        other => Ok(format!("Unknown tool: {other}")),
    }
}

/// `path` is relative to `workspace`. `shown` is how the result names it.
fn file_tool(
    workspace: &dyn Workspace,
    name: &str,
    args: &Value,
    path: &str,
    shown: &str,
) -> Result<String> {
    let text = |key: &str| arg(args, key);
    match name {
        "read_file" => {
            let body = workspace.read(path)?;
            files::numbered_lines(&body, read_int(args, "offset"), read_int(args, "limit"))
        }
        "list_dir" => workspace.list(path),
        "grep" => workspace.grep(text("pattern"), path, text("glob")),
        "glob" => workspace.glob(text("pattern"), path),
        "write_file" => {
            if replayed_write(args) {
                return Err(Error::Other(
                    "This write_file call has no file text. Send the full contents. Do not copy a previous write_file call.".into(),
                ));
            }
            workspace.write(path, text("contents"))?;
            Ok(format!("Wrote {shown}"))
        }
        "edit_file" => {
            if replayed_edit(args) {
                return Err(Error::Other(
                    "This edit_file call has no file text. Read the file and send old_string and new_string. Do not copy a previous edit_file call.".into(),
                ));
            }
            let edits = parse_edits(args)?;
            if let [only] = edits.as_slice() {
                if !only.replace_all {
                    workspace.edit(path, &only.old, &only.new)?;
                    return Ok(format!("Edited {shown}"));
                }
            }
            let count = workspace.edit_many(path, &edits)?;
            let noun = if count == 1 { "replacement" } else { "replacements" };
            Ok(format!("Edited {shown} ({count} {noun})"))
        }
        other => Ok(format!("Unknown tool: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Chat(String);
    impl ToolHost for Chat {
        fn allow_shell(&self, _command: &str) -> bool {
            true
        }
        fn conversation(&self) -> Option<&str> {
            Some(&self.0)
        }
    }

    #[test]
    fn file_tools_take_absolute_and_scratch_paths() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = LocalWorkspace { root: dir.path().to_path_buf() };
        let host = Chat(uuid::Uuid::new_v4().to_string());
        let call = |name: &str, args: Value| dispatch(&workspace, &host, "approve-all", name, &args.to_string());
        let abs = dir.path().join("a.txt").to_string_lossy().into_owned();
        assert_eq!(call("write_file", json!({ "path": abs, "contents": "hi" })).unwrap(), "Wrote a.txt");
        assert_eq!(call("read_file", json!({ "path": abs })).unwrap(), "hi");

        let wrote = call("write_file", json!({ "path": "scratch://n.md", "contents": "note" })).unwrap();
        let shown = wrote.strip_prefix("Wrote ").unwrap().to_string();
        assert!(!dir.path().join("n.md").exists());
        assert_eq!(call("read_file", json!({ "path": shown })).unwrap(), "note");
        let hit = call("grep", json!({ "pattern": "note", "path": "scratch://" })).unwrap();
        let hit_path = hit.split(":1:").next().unwrap();
        assert_eq!(call("read_file", json!({ "path": hit_path })).unwrap(), "note");
        let blocked = dispatch(&workspace, &host, "read-only", "write_file", r#"{"path":"scratch://n.md","contents":"x"}"#).unwrap();
        assert!(blocked.contains("read-only"));
        #[cfg(unix)]
        {
            let out = call("run_command", json!({ "command": "echo shell > \"$SCRATCH/n.md\"; cat \"$SCRATCH/n.md\"" })).unwrap();
            assert!(out.contains("shell"), "{out}");
        }
        let _ = std::fs::remove_dir_all(tool_paths::scratch_dir(&host.0));
    }

    #[test]
    fn edit_file_takes_several_edits_and_replace_all() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "a b b c").unwrap();
        let workspace = LocalWorkspace { root: dir.path().to_path_buf() };
        let host = Chat(String::new());
        let call = |args: Value| dispatch(&workspace, &host, "approve-all", "edit_file", &args.to_string());
        let edits = json!([
            { "old_string": "a", "new_string": "A" },
            { "old_string": "b", "new_string": "B", "replace_all": true }
        ]);
        let out = call(json!({ "path": "a.txt", "edits": edits })).unwrap();
        assert_eq!(out, "Edited a.txt (3 replacements)");
        let as_text = json!([{ "old_string": "c", "new_string": "C" }]).to_string();
        assert_eq!(call(json!({ "path": "a.txt", "edits": as_text })).unwrap(), "Edited a.txt");
        assert_eq!(std::fs::read_to_string(dir.path().join("a.txt")).unwrap(), "A B B C");
        assert!(call(json!({ "path": "a.txt", "edits": "nope" })).is_err());
        assert!(call(json!({ "path": "a.txt", "edits": [{ "old_string": "A" }] })).is_err());
        assert!(call(json!({ "path": "a.txt", "edits": [] })).unwrap_err().to_string().contains("no file text"));
    }

    #[test]
    fn ask_mode_does_not_run_a_skipped_command() {
        let dir = tempfile::tempdir().unwrap();
        struct Skip;
        impl ToolHost for Skip {
            fn allow_shell(&self, _command: &str) -> bool {
                false
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let result = dispatch(
            &workspace,
            &Skip,
            "ask",
            "run_command",
            r#"{"command":"echo ran"}"#,
        )
        .unwrap();
        assert_eq!(result, "User skipped this command.");
    }

    #[test]
    fn grep_and_glob_run_inside_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/app.rs"), "fn answer() {}\n").unwrap();
        struct Allow;
        impl ToolHost for Allow {
            fn allow_shell(&self, _command: &str) -> bool {
                true
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let found = dispatch(
            &workspace,
            &Allow,
            "read-only",
            "grep",
            r#"{"pattern":"answer","glob":"*.rs"}"#,
        )
        .unwrap();
        assert!(found.contains("src/app.rs:1:"));
        let paths = dispatch(
            &workspace,
            &Allow,
            "read-only",
            "glob",
            r#"{"pattern":"**/*.rs"}"#,
        )
        .unwrap();
        assert!(paths.contains("src/app.rs"));
    }

    #[test]
    fn read_file_can_return_a_numbered_line_range() {
        let dir = tempfile::tempdir().unwrap();
        let body = (1..=60)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        std::fs::write(dir.path().join("src.rs"), body).unwrap();
        struct Allow;
        impl ToolHost for Allow {
            fn allow_shell(&self, _command: &str) -> bool {
                true
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let whole = dispatch(
            &workspace,
            &Allow,
            "read-only",
            "read_file",
            r#"{"path":"src.rs"}"#,
        )
        .unwrap();
        assert_eq!(whole.lines().next(), Some("line 1"));
        let ranged = dispatch(
            &workspace,
            &Allow,
            "read-only",
            "read_file",
            r#"{"path":"src.rs","offset":10,"limit":51}"#,
        )
        .unwrap();
        let rows: Vec<&str> = ranged.lines().collect();
        assert_eq!(rows[0], "    10|line 10");
        assert_eq!(rows[50], "    60|line 60");
        assert_eq!(
            tool_status("read_file", r#"{"path":"src.rs","offset":10,"limit":51}"#),
            "Reading src.rs (10 - 60)",
        );
        assert_eq!(
            tool_status("read_file", r#"{"path":"src.rs"}"#),
            "Reading src.rs"
        );
    }

    #[test]
    fn any_model_dispatch_rejects_placeholder_edits_and_shell_rewrites() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("ticket.rs"), "fn checked_in() {}\n").unwrap();
        struct Allow;
        impl ToolHost for Allow {
            fn allow_shell(&self, _command: &str) -> bool {
                true
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let edit = dispatch(
            &workspace,
            &Allow,
            "approve-all",
            "edit_file",
            r#"{"path":"ticket.rs","old_string":"[16 characters]","new_string":"fn checked_in() { true }\n"}"#,
        )
        .unwrap_err()
        .to_string();
        assert!(edit.contains("history placeholder"), "{edit}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("ticket.rs")).unwrap(),
            "fn checked_in() {}\n"
        );
        let write = dispatch(
            &workspace,
            &Allow,
            "approve-all",
            "write_file",
            r#"{"path":"fresh.rs","contents":"[163 characters]"}"#,
        )
        .unwrap_err()
        .to_string();
        assert!(write.contains("history placeholder"), "{write}");
        assert!(!dir.path().join("fresh.rs").exists());
        let shell = dispatch(
            &workspace,
            &Allow,
            "approve-all",
            "run_command",
            r#"{"command":"python3 -c 'open(\"ticket.rs\",\"w\").write(\"x\")'","description":"rewrite"}"#,
        )
        .unwrap_err()
        .to_string();
        assert!(shell.contains("edit_file"), "{shell}");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("ticket.rs")).unwrap(),
            "fn checked_in() {}\n"
        );
        dispatch(
            &workspace,
            &Allow,
            "approve-all",
            "edit_file",
            r#"{"path":"ticket.rs","old_string":"fn checked_in() {}\n","new_string":"fn checked_in() { true }\n"}"#,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("ticket.rs")).unwrap(),
            "fn checked_in() { true }\n"
        );
    }

    #[test]
    fn an_omitted_write_does_not_truncate_the_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("events.rs"), "fn main() {}\n").unwrap();
        struct Allow;
        impl ToolHost for Allow {
            fn allow_shell(&self, _command: &str) -> bool {
                true
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let kept = "fn main() {}\n";
        for arguments in [
            r#"{"path":"events.rs","omitted":true}"#,
            r#"{"path":"events.rs","omitted":"true"}"#,
            r#"{"path":"events.rs"}"#,
            r#"{"path":"events.rs","omitted":true,"contents":"fn wiped() {}\n"}"#,
        ] {
            let error = dispatch(&workspace, &Allow, "approve-all", "write_file", arguments)
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("Do not copy a previous write_file call"),
                "{arguments} {error}"
            );
            assert_eq!(
                std::fs::read_to_string(dir.path().join("events.rs")).unwrap(),
                kept,
                "{arguments}"
            );
        }
        let created = dispatch(
            &workspace,
            &Allow,
            "approve-all",
            "write_file",
            r#"{"path":"fresh.rs","omitted":"true"}"#,
        )
        .unwrap_err()
        .to_string();
        assert!(
            created.contains("Do not copy a previous write_file call"),
            "{created}"
        );
        assert!(!dir.path().join("fresh.rs").exists());
        dispatch(
            &workspace,
            &Allow,
            "approve-all",
            "write_file",
            r#"{"path":"empty.rs","contents":""}"#,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("empty.rs")).unwrap(),
            ""
        );
    }

    #[test]
    fn a_replayed_edit_does_not_change_the_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("ticket.rs"), "fn checked_in() {}\n").unwrap();
        struct Allow;
        impl ToolHost for Allow {
            fn allow_shell(&self, _command: &str) -> bool {
                true
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let kept = "fn checked_in() {}\n";
        for arguments in [
            r#"{"path":"ticket.rs","omitted":true}"#,
            r#"{"path":"ticket.rs","omitted":"true"}"#,
            r#"{"path":"ticket.rs"}"#,
            r#"{"path":"ticket.rs","omitted":true,"old_string":"fn checked_in() {}\n","new_string":"fn wiped() {}\n"}"#,
        ] {
            let error = dispatch(&workspace, &Allow, "approve-all", "edit_file", arguments)
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("Do not copy a previous edit_file call"),
                "{arguments} {error}"
            );
            assert_eq!(
                std::fs::read_to_string(dir.path().join("ticket.rs")).unwrap(),
                kept,
                "{arguments}"
            );
        }
    }

    #[test]
    fn an_extra_tool_answers_before_the_unknown_tool_message() {
        let dir = tempfile::tempdir().unwrap();
        struct Extra;
        impl ToolHost for Extra {
            fn allow_shell(&self, _command: &str) -> bool {
                false
            }
            fn extra(&self, name: &str, _arguments: &str) -> Option<String> {
                (name == "git_status").then(|| "clean".into())
            }
        }
        let workspace = LocalWorkspace {
            root: dir.path().to_path_buf(),
        };
        let found = dispatch(&workspace, &Extra, "approve-all", "git_status", "{}").unwrap();
        assert_eq!(found, "clean");
        let missing = dispatch(&workspace, &Extra, "approve-all", "not_a_tool", "{}").unwrap();
        assert_eq!(missing, "Unknown tool: not_a_tool");
    }
}
