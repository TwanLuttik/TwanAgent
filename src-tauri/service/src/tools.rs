use std::path::PathBuf;

use serde_json::Value;

use crate::error::{Error, Result};
use crate::files;
use crate::search::{self, GlobQuery, GrepQuery};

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
    fn list(&self, path: &str) -> Result<String>;
    fn grep(&self, pattern: &str, path: &str, glob: &str) -> Result<String>;
    fn glob(&self, pattern: &str, path: &str) -> Result<String>;
    fn run(&self, command: &str) -> Result<String>;
    /// `run` with the sentence the model gave for it. Hosts that show commands use that.
    fn run_described(&self, command: &str, _description: &str) -> Result<String> {
        self.run(command)
    }
}

pub trait ToolHost: Sync {
    fn allow_shell(&self, command: &str) -> bool;
    /// A tool this process runs itself. `None` leaves the workspace tools in charge.
    /// Git, plan, subagents, journey notes, and web search use this on the desktop.
    fn extra(&self, _name: &str, _arguments: &str) -> Option<String> {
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
        files::edit_file(&self.root, path, old, new)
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
        || args
            .get("old_string")
            .and_then(Value::as_str)
            .map(str::is_empty)
            .unwrap_or(true)
}

pub fn dispatch(
    workspace: &dyn Workspace,
    host: &dyn ToolHost,
    permission: &str,
    name: &str,
    arguments: &str,
) -> Result<String> {
    let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| serde_json::json!({}));
    let text = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    if let Some(text) = host.extra(name, arguments) {
        return Ok(text);
    }
    if permission == "read-only" && matches!(name, "write_file" | "edit_file" | "run_command") {
        return Ok(format!("Error: {name} is blocked in read-only mode."));
    }
    match name {
        "read_file" => {
            let text = workspace.read(&text("path"))?;
            files::numbered_lines(&text, read_int(&args, "offset"), read_int(&args, "limit"))
        }
        "list_dir" => workspace.list(&text("path")),
        "grep" => workspace.grep(&text("pattern"), &text("path"), &text("glob")),
        "glob" => workspace.glob(&text("pattern"), &text("path")),
        "write_file" => {
            if replayed_write(&args) {
                return Err(Error::Other(
                    "This write_file call has no file text. Earlier write_file calls keep only the path. Send the full contents. Do not copy a previous write_file call.".into(),
                ));
            }
            let path = text("path");
            workspace.write(&path, &text("contents"))?;
            Ok(format!("Wrote {path}"))
        }
        "edit_file" => {
            if replayed_edit(&args) {
                return Err(Error::Other(
                    "This edit_file call has no file text. Earlier edit_file calls keep only the path. Read the file and send old_string and new_string. Do not copy a previous edit_file call.".into(),
                ));
            }
            let path = text("path");
            workspace.edit(&path, &text("old_string"), &text("new_string"))?;
            Ok(format!("Edited {path}"))
        }
        "run_command" => {
            let command = text("command");
            if command.trim().is_empty() {
                return Err(Error::Other("command is empty".into()));
            }
            if permission == "ask" && !host.allow_shell(&command) {
                return Ok("User skipped this command.".into());
            }
            workspace.run_described(&command, &text("description"))
        }
        other => Ok(format!("Unknown tool: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
