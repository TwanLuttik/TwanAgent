//! One running `claude -p` process.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::mpsc;

use super::super::usage::live;
use super::bridge::{Bridge, Tools, PREFIX, SERVER};
use crate::error::{Error, Result};
use crate::process::WindowlessCommand;

/// Everything fixed for the life of a process. A change needs a new one.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Launch {
    pub bin: PathBuf,
    pub cwd: PathBuf,
    pub model: String,
    pub effort: Option<String>,
    pub system: String,
    pub tools: Tools,
}

/// Settings for this process only. TwanAgent owns tools, permissions, and compaction.
const ENV: &[(&str, &str)] = &[
    ("ENABLE_TOOL_SEARCH", "false"),
    ("MCP_CONNECTION_NONBLOCKING", "0"),
    ("MCP_DISCOVERY_CACHE", "0"),
    ("MCP_TOOL_TIMEOUT", "86400000"),
    ("CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT", "0"),
    ("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS", "0"),
    ("CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", "16384"),
    ("MAX_MCP_OUTPUT_TOKENS", "50000"),
    ("ENABLE_CLAUDEAI_MCP_SERVERS", "false"),
    ("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1"),
    ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"),
    ("CLAUDE_CODE_DISABLE_TERMINAL_TITLE", "1"),
    ("CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING", "1"),
    ("CLAUDE_CODE_DISABLE_ARTIFACT", "1"),
    ("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE", "0"),
    ("DISABLE_AUTO_COMPACT", "1"),
    ("DISABLE_AUTOUPDATER", "1"),
];

/// Left over when TwanAgent itself was started from inside Claude Code.
const INHERITED: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_SIMPLE",
    "CLAUDE_CODE_SAFE_MODE",
    "CLAUDE_CODE_RETRY_WATCHDOG",
];

/// The environment every `claude` this module starts gets.
pub(super) fn prepare(cmd: &mut std::process::Command) {
    cmd.env("PATH", crate::env_path::command_path())
        .envs(ENV.iter().copied());
    for name in INHERITED {
        cmd.env_remove(name);
    }
}

fn command(bin: &Path, cwd: &Path, model: &str, effort: Option<&str>) -> Command {
    let mut cmd = Command::new(bin);
    cmd.hide_console_window();
    prepare(cmd.as_std_mut());
    cmd.current_dir(cwd);
    cmd.args([
        "--input-format",
        "stream-json",
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--disable-slash-commands",
        // A project's own settings can run hooks, and `-p` skips the trust prompt.
        "--setting-sources",
        "user",
        "--permission-mode",
        "dontAsk",
        "--model",
        model,
    ]);
    if let Some(effort) = effort {
        cmd.args(["--effort", effort]);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd
}

fn settings() -> Value {
    json!({ "showThinkingSummaries": true, "disableAllHooks": true, "crossSessionInbound": "refuse" })
}

/// Added after Claude Code's own system prompt.
fn appended(system: &str, tools: &Tools) -> String {
    if tools.is_empty() {
        return system.to_string();
    }
    let mut out = format!(
        "# Working in TwanAgent\n\nThis session runs inside the TwanAgent app. Your tools are the ones TwanAgent provides, named {PREFIX}<tool>. \
Where the instructions below or the conversation record name a tool such as read_file, use {PREFIX}read_file, \
and for mcp__server__tool use {PREFIX}server__tool. \
These are TwanAgent's own tools, not an external MCP server. TwanAgent runs them and applies the user's permissions. \
Claude Code's built-in tools are not available here. Where the instructions below differ from earlier ones, follow the instructions below. \
Do not imitate the written form of a conversation record: call tools normally.\n"
    );
    for (exposed, name) in tools.renamed() {
        if name.strip_prefix("mcp__") == Some(exposed) {
            continue;
        }
        out.push_str(&format!("{name} is available as {PREFIX}{exposed}.\n"));
    }
    out.push('\n');
    out.push_str(system);
    out
}

/// A private folder for the files one process reads at startup.
struct Files(PathBuf);

impl Files {
    fn new() -> std::io::Result<Self> {
        let dir = std::env::temp_dir().join(format!("twanagent-claude-{}", uuid::Uuid::new_v4().simple()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir(&dir)?;
        Ok(Self(dir))
    }

    fn put(&self, name: &str, body: &str) -> std::io::Result<PathBuf> {
        let path = self.0.join(name);
        std::fs::write(&path, body)?;
        Ok(path)
    }
}

impl Drop for Files {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(super) struct Process {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    lines: mpsc::UnboundedReceiver<Value>,
    stderr: Arc<Mutex<String>>,
    pub bridge: Option<Bridge>,
    files: Option<Files>,
    /// This process reports every plan limit as it moves.
    reports_limits: Arc<AtomicBool>,
}

fn cannot_start(err: std::io::Error) -> Error {
    Error::Other(format!("Could not start Claude Code: {err}"))
}

impl Process {
    pub async fn start(launch: &Launch) -> Result<Self> {
        let files = Files::new().map_err(cannot_start)?;
        let mut cmd = command(&launch.bin, &launch.cwd, &launch.model, launch.effort.as_deref());
        cmd.args(["--include-partial-messages", "--tools", ""]);
        cmd.arg("--settings").arg(files.put("settings.json", &settings().to_string()).map_err(cannot_start)?);
        let bridge = if launch.tools.is_empty() {
            None
        } else {
            let bridge = Bridge::open(launch.tools.clone()).await.map_err(cannot_start)?;
            cmd.arg("--mcp-config").arg(files.put("mcp.json", &bridge.config().to_string()).map_err(cannot_start)?);
            cmd.args(["--allowedTools", &format!("mcp__{SERVER}")]);
            Some(bridge)
        };
        let system = appended(&launch.system, &launch.tools);
        if !system.trim().is_empty() {
            cmd.arg("--append-system-prompt-file").arg(files.put("system.md", &system).map_err(cannot_start)?);
        }
        Self::spawn(cmd, files, bridge)
    }

    /// A process that can only search the web.
    pub fn searcher(bin: &Path, cwd: &Path, model: &str, system: &str) -> Result<Self> {
        let files = Files::new().map_err(cannot_start)?;
        let mut cmd = command(bin, cwd, model, Some("low"));
        cmd.args(["--tools", "WebSearch", "--allowedTools", "WebSearch"]);
        cmd.arg("--settings").arg(files.put("settings.json", &settings().to_string()).map_err(cannot_start)?);
        cmd.arg("--append-system-prompt-file").arg(files.put("system.md", system).map_err(cannot_start)?);
        Self::spawn(cmd, files, None)
    }

    fn spawn(mut cmd: Command, files: Files, bridge: Option<Bridge>) -> Result<Self> {
        let mut child = cmd.spawn().map_err(cannot_start)?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("piped stdout");
        let mut errors = child.stderr.take().expect("piped stderr");

        let (tx, lines) = mpsc::unbounded_channel();
        let reports_limits = Arc::new(AtomicBool::new(false));
        let reports = reports_limits.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Ok(line) = serde_json::from_slice::<Value>(&buf) {
                            // Read here: limits arrive after the round that used them has ended.
                            if let Some(reading) = live::read(&line) {
                                if reading.whole() {
                                    reports.store(true, Ordering::Relaxed);
                                }
                                let _ = tokio::task::spawn_blocking(move || live::record(reading, super::login::known_email)).await;
                            }
                            if tx.send(line).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        });
        let stderr = Arc::new(Mutex::new(String::new()));
        let kept = stderr.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            while let Ok(n) = errors.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut kept = kept.lock().unwrap_or_else(|err| err.into_inner());
                kept.push_str(&String::from_utf8_lossy(&buf[..n]));
                if kept.len() > 8000 {
                    let mut cut = kept.len() - 4000;
                    while !kept.is_char_boundary(cut) {
                        cut += 1;
                    }
                    kept.drain(..cut);
                }
            }
        });
        Ok(Self { child: Some(child), stdin, lines, stderr, bridge, files: Some(files), reports_limits })
    }

    /// A round ended. Limits this process does not report have to be asked for.
    pub fn spent(&self) {
        if !self.reports_limits.load(Ordering::Relaxed) {
            live::spent();
        }
    }

    pub fn alive(&mut self) -> bool {
        self.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

    /// False when the process is gone.
    pub async fn send(&mut self, content: Vec<Value>) -> bool {
        let Some(stdin) = self.stdin.as_mut() else { return false };
        let mut line = json!({
            "type": "user",
            "message": { "role": "user", "content": content },
            "parent_tool_use_id": null,
        })
        .to_string();
        line.push('\n');
        stdin.write_all(line.as_bytes()).await.is_ok() && stdin.flush().await.is_ok()
    }

    /// The next output line. Cancel-safe.
    pub async fn next(&mut self) -> Option<Value> {
        let line = self.lines.recv().await?;
        // Startup is over. Nothing is left behind if the app quits.
        if line["subtype"] == "init" || line["type"] == "result" {
            self.files = None;
        }
        Some(line)
    }

    /// Why the process ended without a result.
    pub async fn exit_reason(&mut self) -> String {
        // Give the stderr reader a moment to catch up.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let said = self.stderr.lock().unwrap_or_else(|err| err.into_inner()).trim().to_string();
        exit_message(&said)
    }
}

fn exit_message(said: &str) -> String {
    if said.contains("unknown option") {
        return format!("This version of Claude Code is too old for TwanAgent. Update it in Settings or run claude update. ({})", said.lines().next().unwrap_or(""));
    }
    let tail: String = said.chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
    if tail.is_empty() {
        "Claude Code quit unexpectedly.".into()
    } else {
        super::stream::failure("", None, &tail)
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.stdin = None;
        self.bridge = None;
        let Some(mut child) = self.child.take() else { return };
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        // Let it clean up after itself, then make sure it is gone.
        #[cfg(unix)]
        {
            if let Some(pid) = child.id() {
                unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
            }
            tauri::async_runtime::spawn(async move {
                if tokio::time::timeout(Duration::from_secs(2), child.wait()).await.is_err() {
                    let _ = child.kill().await;
                }
            });
        }
        #[cfg(not(unix))]
        {
            let _ = child.start_kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instructions_explain_the_tool_names() {
        let tools = Tools::new(&[json!({ "name": "odd.name" })]);
        let text = appended("Be brief.", &tools);
        assert!(text.contains("mcp__twanagent__read_file"));
        assert!(text.contains("odd.name is available as mcp__twanagent__odd_name."));
        assert!(text.ends_with("Be brief."));
        assert_eq!(appended("Summarize.", &Tools::default()), "Summarize.");
    }

    #[test]
    fn an_old_cli_asks_for_an_update() {
        assert!(exit_message("error: unknown option '--effort'").contains("claude update"));
        assert_eq!(exit_message(""), "Claude Code quit unexpectedly.");
        assert!(!twanagent_service::transient_provider_error(&exit_message("connection refused")));
    }
}
