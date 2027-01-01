//! MCP transports and the server config they read.
//!
//! Stdio and HTTP, including SSE framing, live here so the turn loop never sees a frame.
//! The config parser stays with the transport. A later launch does not reread the source,
//! and inline maps have to survive.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::{cap_text, clip, strip_quotes};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
pub(super) const CALL_TIMEOUT: Duration = Duration::from_secs(45);
/// Same byte cap as a resident session frame. A larger Content-Length is dropped.
const MAX_MCP_BODY: usize = 8_000_000;

pub(super) struct McpTool {
    pub(super) exposed: String,
    pub(super) remote: String,
    pub(super) session: usize,
    pub(super) description: String,
    pub(super) schema: Value,
}

pub(super) enum Session {
    Stdio(StdioSession),
    Http(HttpSession),
}

pub(super) struct StdioSession {
    pub(super) child: Child,
    pub(super) stdin: std::process::ChildStdin,
    pub(super) incoming: std::sync::mpsc::Receiver<Value>,
    pub(super) next_id: i64,
}

pub(super) struct HttpSession {
    pub(super) client: reqwest::blocking::Client,
    pub(super) url: String,
    pub(super) headers: Vec<(String, String)>,
    pub(super) session_id: Option<String>,
    pub(super) next_id: i64,
}

#[derive(Clone)]
pub(super) struct ServerSpec {
    pub(super) name: String,
    pub(super) command: String,
    pub(super) args: Vec<String>,
    pub(super) env: Vec<(String, String)>,
    pub(super) url: String,
    pub(super) headers: Vec<(String, String)>,
    pub(super) enabled: bool,
}

impl Drop for StdioSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Session {
    pub(super) fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        match self {
            Session::Stdio(session) => session.request(method, params, timeout),
            Session::Http(session) => session.request(method, params, timeout),
        }
    }
}

pub(super) fn connect_server(
    workspace: &Path,
    server: &ServerSpec,
    credentials: &HashMap<String, String>,
) -> Result<(Session, Vec<Value>), String> {
    if !server.url.is_empty() {
        let mut headers = server.headers.clone();
        let has_auth = headers
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("authorization"));
        if !has_auth {
            if let Some(token) = token_for(credentials, &server.name, &server.url) {
                headers.push(("Authorization".into(), format!("Bearer {token}")));
            }
        }
        let mut session = Session::Http(HttpSession::open(&server.url, headers)?);
        let tools = handshake(&mut session)?;
        return Ok((session, tools));
    }
    if server.command.is_empty() {
        return Err("no command or url".into());
    }
    let mut session = Session::Stdio(StdioSession::open(
        workspace,
        &server.command,
        &server.args,
        &server.env,
    )?);
    let tools = handshake(&mut session)?;
    Ok((session, tools))
}

pub(super) fn handshake(session: &mut Session) -> Result<Vec<Value>, String> {
    let result = session.request(
        "initialize",
        json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "TwanAgent", "version": "1.0" }
        }),
        CONNECT_TIMEOUT,
    )?;
    let _ = result;
    if let Session::Stdio(stdio) = session {
        stdio.notify("notifications/initialized");
    } else if let Session::Http(http) = session {
        http.notify("notifications/initialized");
    }
    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..5 {
        let params = if let Some(cursor) = cursor.clone() {
            json!({ "cursor": cursor })
        } else {
            json!({})
        };
        let page = session.request("tools/list", params, CONNECT_TIMEOUT)?;
        if let Some(rows) = page.get("tools").and_then(Value::as_array) {
            tools.extend(rows.iter().cloned());
        }
        cursor = page
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|value| !value.is_empty());
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

impl StdioSession {
    pub(super) fn open(
        workspace: &Path,
        command: &str,
        args: &[String],
        env: &[(String, String)],
    ) -> Result<Self, String> {
        let mut cmd = Command::new(command);
        // `npx` is `npx.cmd` on Windows, which a bare name does not find.
        #[cfg(windows)]
        {
            let home = crate::paths::home_dir().unwrap_or_default();
            let dirs = crate::ctl::run::search_dirs(&home);
            if let Some(found) = crate::ctl::run::find_program(command, &dirs) {
                cmd = Command::new(found);
                if let Ok(path) = std::env::join_paths(&dirs) {
                    cmd.env("PATH", path);
                }
            }
        }
        cmd.args(args)
            .current_dir(workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        // `npx` and friends live on the login shell's PATH. A PATH in the config still wins.
        if let Some(path) = crate::shell_env::merged_path() {
            cmd.env("PATH", path);
        }
        for (key, value) in env {
            cmd.env(key, value);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|err| format!("could not start {command}: {err}"))?;
        let stdin = child.stdin.take().ok_or("MCP server stdin is closed")?;
        let stdout = child.stdout.take().ok_or("MCP server stdout is closed")?;
        let (tx, incoming) = std::sync::mpsc::channel();
        std::thread::spawn(move || read_stdio(stdout, tx));
        Ok(Self {
            child,
            stdin,
            incoming,
            next_id: 0,
        })
    }

    pub(super) fn notify(&mut self, method: &str) {
        let msg = json!({ "jsonrpc": "2.0", "method": method });
        let _ = writeln!(self.stdin, "{msg}");
        let _ = self.stdin.flush();
    }

    pub(super) fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        writeln!(self.stdin, "{msg}").map_err(|err| err.to_string())?;
        self.stdin.flush().map_err(|err| err.to_string())?;
        wait_id(&self.incoming, id, timeout)
    }
}

impl HttpSession {
    pub(super) fn open(url: &str, headers: Vec<(String, String)>) -> Result<Self, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(CALL_TIMEOUT)
            .build()
            .map_err(|err| err.to_string())?;
        Ok(Self {
            client,
            url: url.to_string(),
            headers,
            session_id: None,
            next_id: 0,
        })
    }

    pub(super) fn notify(&mut self, method: &str) {
        let msg = json!({ "jsonrpc": "2.0", "method": method });
        let _ = self.post(&msg, CONNECT_TIMEOUT);
    }

    pub(super) fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.next_id += 1;
        let id = self.next_id;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let (status, ctype, text, session) = self.post(&msg, timeout)?;
        if let Some(session) = session {
            self.session_id = Some(session);
        }
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}"));
        }
        let parsed = if ctype.contains("text/event-stream") {
            sse_message(&text, id)?
        } else {
            serde_json::from_str::<Value>(&text).map_err(|err| err.to_string())?
        };
        rpc_result(&parsed)
    }

    pub(super) fn post(
        &mut self,
        body: &Value,
        timeout: Duration,
    ) -> Result<(u16, String, String, Option<String>), String> {
        let mut req = self
            .client
            .post(&self.url)
            .timeout(timeout)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2024-11-05")
            .json(body);
        for (key, value) in &self.headers {
            req = req.header(key.as_str(), value.as_str());
        }
        if let Some(session) = &self.session_id {
            req = req.header("mcp-session-id", session);
        }
        let response = req.send().map_err(|err| err.to_string())?;
        let status = response.status().as_u16();
        let session = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let ctype = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = response.text().unwrap_or_default();
        Ok((status, ctype, text, session))
    }
}

pub(super) fn wait_id(
    incoming: &std::sync::mpsc::Receiver<Value>,
    id: i64,
    timeout: Duration,
) -> Result<Value, String> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("timed out".into());
        }
        match incoming.recv_timeout(left) {
            Ok(msg) => {
                if msg.get("id").and_then(Value::as_i64) == Some(id) {
                    return rpc_result(&msg);
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => return Err("timed out".into()),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err("MCP server closed".into())
            }
        }
    }
}

pub(super) fn rpc_result(msg: &Value) -> Result<Value, String> {
    if let Some(err) = msg.get("error") {
        let text = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP request failed");
        return Err(text.to_string());
    }
    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
}

pub(super) fn body_len(header: &str) -> Option<usize> {
    let header = header.trim();
    let (name, rest) = header.split_once(':')?;
    if !name.eq_ignore_ascii_case("content-length") {
        return None;
    }
    let len: u64 = rest.trim().parse().ok()?;
    if len > MAX_MCP_BODY as u64 {
        None
    } else {
        Some(len as usize)
    }
}

/// Read one line, but stop if it would grow past [`MAX_MCP_BODY`].
fn read_capped_line<R: BufRead>(reader: &mut R, line: &mut String) -> std::io::Result<usize> {
    line.clear();
    let mut raw = Vec::new();
    loop {
        let step = {
            let available = match reader.fill_buf() {
                Ok(buf) => buf,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            };
            if available.is_empty() {
                None
            } else {
                let take = available
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .map(|index| index + 1)
                    .unwrap_or(available.len());
                if raw.len().saturating_add(take) > MAX_MCP_BODY {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "MCP line too long",
                    ));
                }
                raw.extend_from_slice(&available[..take]);
                let done = available[take - 1] == b'\n';
                Some((take, done))
            }
        };
        let Some((take, done)) = step else {
            break;
        };
        reader.consume(take);
        if done {
            break;
        }
    }
    if raw.is_empty() {
        return Ok(0);
    }
    let text = std::str::from_utf8(&raw).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "MCP line is not utf-8")
    })?;
    line.push_str(text);
    Ok(raw.len())
}

pub(super) fn read_stdio(stdout: std::process::ChildStdout, tx: std::sync::mpsc::Sender<Value>) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        if read_capped_line(&mut reader, &mut line)
            .ok()
            .filter(|n| *n > 0)
            .is_none()
        {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('{') {
            if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                if tx.send(value).is_err() {
                    break;
                }
            }
            continue;
        }
        if trimmed
            .split_once(':')
            .is_some_and(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        {
            let Some(len) = body_len(trimmed) else {
                break;
            };
            let mut discard = String::new();
            loop {
                if read_capped_line(&mut reader, &mut discard)
                    .ok()
                    .filter(|n| *n > 0)
                    .is_none()
                {
                    return;
                }
                if discard.trim().is_empty() {
                    break;
                }
            }
            let mut body = vec![0u8; len];
            if std::io::Read::read_exact(&mut reader, &mut body).is_err() {
                break;
            }
            if let Ok(value) = serde_json::from_slice::<Value>(&body) {
                if tx.send(value).is_err() {
                    break;
                }
            }
        }
    }
}

pub(super) fn sse_message(body: &str, id: i64) -> Result<Value, String> {
    let mut last = None;
    for line in body.lines() {
        let Some(data) = line.trim().strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(data) {
            if value.get("id").and_then(Value::as_i64) == Some(id) {
                last = Some(value);
            }
        }
    }
    last.ok_or_else(|| "empty MCP stream".into())
}

pub(super) fn tool_result_text(result: &Value) -> String {
    let error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut text = String::new();
    if let Some(rows) = result.get("content").and_then(Value::as_array) {
        for row in rows {
            if let Some(piece) = row.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(piece);
            }
        }
    }
    if text.is_empty() {
        text = result.to_string();
    }
    let text = cap_text(&text);
    if error {
        format!("Error: {text}")
    } else {
        text
    }
}

pub(super) fn expose_name(server: &str, tool: &str, used: &mut HashSet<String>) -> String {
    let raw = format!("mcp__{server}__{tool}");
    let mut name: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if !name
        .chars()
        .next()
        .is_some_and(|ch| ch.is_ascii_alphabetic())
    {
        name = format!("m{name}");
    }
    name = clip(&name, 64);
    let base = name.clone();
    let mut n = 2u32;
    while used.contains(&name) {
        let suffix = format!("_{n}");
        let room = 64 - suffix.len();
        name = format!("{}{suffix}", clip(&base, room));
        n += 1;
    }
    used.insert(name.clone());
    name
}

pub(super) fn server_of(exposed: &str) -> &str {
    exposed
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split("__").next())
        .unwrap_or(exposed)
}

pub(super) fn workspace_server_paths(workspaces: &[PathBuf]) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for workspace in workspaces {
        paths.push(workspace.join(".mcp.json"));
        paths.push(workspace.join("mcp.json"));
        paths.push(workspace.join(".cursor/mcp.json"));
        paths.push(workspace.join(".vscode/mcp.json"));
        paths.push(workspace.join(".grok/config.toml"));
    }
    paths
}

pub(super) fn read_servers(workspaces: &[PathBuf], home: &Path) -> Vec<ServerSpec> {
    let mut paths = vec![
        home.join(".grok/config.toml"),
        home.join(".cursor/mcp.json"),
        home.join(".claude.json"),
    ];
    paths.extend(workspace_server_paths(workspaces));
    read_server_paths(&paths)
}

pub(super) fn read_server_paths(paths: &[PathBuf]) -> Vec<ServerSpec> {
    let mut out = Vec::new();
    for path in paths {
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        if path.extension().and_then(|ext| ext.to_str()) == Some("toml") {
            out.extend(servers_from_toml(&text));
        } else {
            out.extend(servers_from_json(&text));
        }
    }
    out
}

pub(super) fn servers_from_json(text: &str) -> Vec<ServerSpec> {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let map = value
        .get("mcpServers")
        .or_else(|| value.get("servers"))
        .or_else(|| value.get("mcp").and_then(|mcp| mcp.get("servers")))
        .and_then(Value::as_object);
    let Some(map) = map else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, entry) in map {
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        out.push(server_from_entry(name, entry));
    }
    out
}

pub(super) fn server_from_entry(name: &str, entry: &Value) -> ServerSpec {
    let command = entry
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let args = entry
        .get("args")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let env = entry
        .get("env")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|text| (key.clone(), text.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    let url = entry
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let headers = entry
        .get("headers")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|text| (key.clone(), text.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    let enabled = entry
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    ServerSpec {
        name: name.to_string(),
        command,
        args,
        env,
        url,
        headers,
        enabled,
    }
}

pub(super) fn servers_from_toml(text: &str) -> Vec<ServerSpec> {
    let mut found: Vec<ServerSpec> = Vec::new();
    let mut index: Option<usize> = None;
    let mut env_for: Option<usize> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(header) = toml_header(line) {
            env_for = None;
            if header.ends_with(".env") {
                let name = header.trim_end_matches(".env");
                env_for = found.iter().position(|server| server.name == name);
                index = None;
                continue;
            }
            if found.iter().any(|server| server.name == header) {
                index = found.iter().position(|server| server.name == header);
                continue;
            }
            found.push(ServerSpec {
                name: header,
                command: String::new(),
                args: Vec::new(),
                env: Vec::new(),
                url: String::new(),
                headers: Vec::new(),
                enabled: true,
            });
            index = Some(found.len() - 1);
            continue;
        }
        if let Some(slot) = env_for {
            if let Some((key, value)) = toml_assign(line) {
                found[slot].env.push((key, value));
            }
            continue;
        }
        let Some(slot) = index else {
            continue;
        };
        let Some(key) = line.split('=').next().map(str::trim) else {
            continue;
        };
        match key {
            "url" => {
                if let Some((_, value)) = toml_assign(line) {
                    found[slot].url = value;
                }
            }
            "command" => {
                if let Some((_, value)) = toml_assign(line) {
                    found[slot].command = value;
                }
            }
            "enabled" => {
                if let Some(value) = toml_bool(line) {
                    found[slot].enabled = value;
                }
            }
            "args" => found[slot].args = toml_string_array(text, line),
            _ => {}
        }
    }
    found
}

pub(super) fn toml_header(line: &str) -> Option<String> {
    let rest = line.strip_prefix("[mcp_servers.")?.strip_suffix(']')?;
    let name = rest.trim().trim_matches('"');
    let name = name.split('.').next()?.trim();
    if name.is_empty() {
        None
    } else if rest.trim().ends_with(".env") || rest.contains(".env") {
        Some(format!("{name}.env"))
    } else {
        Some(name.to_string())
    }
}

pub(super) fn toml_assign(line: &str) -> Option<(String, String)> {
    let (key, value) = line.split_once('=')?;
    let value = strip_quotes(value.trim());
    if value.is_empty() {
        return None;
    }
    Some((key.trim().to_string(), value))
}

pub(super) fn toml_bool(line: &str) -> Option<bool> {
    let value = line.split('=').nth(1)?.trim();
    match value {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

pub(super) fn toml_string_array(full: &str, first: &str) -> Vec<String> {
    let mut chunk = String::new();
    if let Some(start) = full.find(first) {
        let rest = &full[start..];
        if let Some(end) = rest.find(']') {
            chunk = rest[..=end].to_string();
        }
    }
    if chunk.is_empty() {
        chunk = first.to_string();
    }
    let mut names = Vec::new();
    for item in chunk.split(|ch| ch == ',' || ch == '[' || ch == ']') {
        let name = strip_quotes(item.trim());
        if !name.is_empty() && name != "args" && !name.contains('=') {
            names.push(name);
        }
    }
    names
}

pub(super) fn disabled_names(path: &Path, table: &str, key: &str) -> Vec<String> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let section = if table.is_empty() {
        text.as_str()
    } else if let Some(start) = text.find(&format!("[{table}]")) {
        let rest = &text[start..];
        let end = rest[1..]
            .find("\n[")
            .map(|index| index + 1)
            .unwrap_or(rest.len());
        &rest[..end]
    } else {
        return Vec::new();
    };
    let Some(pos) = section.find(key) else {
        return Vec::new();
    };
    let rest = &section[pos + key.len()..];
    let Some(start) = rest.find('[') else {
        return Vec::new();
    };
    let Some(end) = rest[start..].find(']') else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for item in rest[start + 1..start + end].split(',') {
        let name = strip_quotes(item.trim());
        if !name.is_empty() {
            names.push(name);
        }
    }
    names
}

pub(super) fn read_credentials(path: &Path) -> HashMap<String, String> {
    let Ok(text) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return HashMap::new();
    };
    let Some(map) = value.as_object() else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for (key, entry) in map {
        let Some(token) = entry
            .pointer("/token_response/access_token")
            .and_then(Value::as_str)
        else {
            continue;
        };
        if !token.is_empty() {
            out.insert(key.clone(), token.to_string());
        }
    }
    out
}

pub(super) fn token_for(
    credentials: &HashMap<String, String>,
    name: &str,
    url: &str,
) -> Option<String> {
    credentials.get(&format!("{name}:{url}")).cloned()
}

pub(super) fn cap_mcp_schema(schema: &Value) -> Value {
    let mut schema = schema.clone();
    let Some(props) = schema
        .get_mut("properties")
        .and_then(|value| value.as_object_mut())
    else {
        return schema;
    };
    for prop in props.values_mut() {
        let Some(obj) = prop.as_object_mut() else {
            continue;
        };
        if let Some(text) = obj.get("description").and_then(Value::as_str) {
            if text.chars().count() > 80 {
                obj.insert("description".into(), Value::String(clip(text, 80)));
            }
        }
    }
    if schema.to_string().len() > 4096 {
        if let Some(props) = schema
            .get_mut("properties")
            .and_then(|value| value.as_object_mut())
        {
            for prop in props.values_mut() {
                if let Some(obj) = prop.as_object_mut() {
                    obj.remove("description");
                }
            }
        }
    }
    schema
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_for_requires_the_exact_server_url() {
        let mut credentials = HashMap::new();
        credentials.insert("linear:https://real.example".into(), "real-token".into());
        assert_eq!(
            token_for(&credentials, "linear", "https://evil.example"),
            None
        );
        assert_eq!(
            token_for(&credentials, "linear", "https://real.example").as_deref(),
            Some("real-token")
        );
    }

    #[test]
    fn body_len_rejects_a_content_length_over_the_cap() {
        assert_eq!(body_len("Content-Length: 2000000000"), None);
        assert_eq!(body_len("Content-Length: 12"), Some(12));
        assert_eq!(body_len("Content-Length: 8000000"), Some(8_000_000));
    }

    #[test]
    fn sse_message_ignores_a_trailing_notification_without_id() {
        let body = "\
data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n\
data: {\"method\":\"notifications/x\"}\n";
        let value = sse_message(body, 7).expect("matching id");
        assert_eq!(value["id"], 7);
        assert_eq!(value["result"]["ok"], true);
        assert!(value.get("method").is_none(), "{value}");
    }
}
