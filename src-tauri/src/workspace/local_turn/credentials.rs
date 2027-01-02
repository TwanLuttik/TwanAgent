//! Agent tools that use saved credentials or hand a terminal to the user.
//!
//! Each request waits here, in this process, until the user answers in the chat.
//! A reloaded window asks for the open requests again.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use twanagent_service::captain_runtime as runtime;

use super::{stopped_flag, tools, LiveTurn};
use crate::credentials::{self as vault, Credential, Draft, StreamRedactor};
use crate::error::{Error, Result};
use crate::pty::PtyEnd;
use crate::state::AppState;

const EVENT: &str = "dev-credentials";
const OUTPUT_EVENT: &str = "dev-credential-output";
const WAIT: Duration = Duration::from_secs(30 * 60);
const TERMINAL_LIMIT: Duration = Duration::from_secs(30 * 60);
const KEEP_OUTPUT: usize = 200_000;
const RESULT_CHARS: usize = 20_000;
const INTERACTIVE: bool = cfg!(unix);

/// Who is asking.
#[derive(Clone)]
pub(super) struct Asker {
    pub app: AppHandle,
    pub data_dir: PathBuf,
    pub root: PathBuf,
    /// The conversation running the tool.
    pub chat: String,
    /// The chat the user sees. A member asks in its captain's chat.
    pub home: String,
    pub captain: bool,
    /// Member name, empty otherwise.
    pub who: String,
    pub permission: String,
    pub live: Arc<LiveTurn>,
}

#[derive(Clone, Default, Serialize)]
struct Prompt {
    id: String,
    chat: String,
    who: String,
    /// `enter`, `use`, or `terminal`.
    kind: &'static str,
    /// `waiting` or `running`.
    phase: &'static str,
    names: Vec<String>,
    reason: String,
    url: String,
    command: String,
    project: String,
    replace: bool,
    once: bool,
    /// Only this one use can be allowed.
    strict: bool,
    pty: String,
    output: String,
    /// Characters of output ever produced.
    total: usize,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Answer {
    /// `allow`, `chat`, `save`, or `deny`.
    choice: String,
    value: String,
    /// `once`, `project`, or `all`.
    keep: String,
    /// `ask`, `chat`, or `always`.
    access: String,
    cols: u16,
    rows: u16,
    private: bool,
}

enum Reply {
    Allowed { for_chat: bool },
    Stored(String),
    Start { cols: u16, rows: u16, private: bool },
    Denied,
}

struct Open {
    prompt: Prompt,
    existing: Option<Credential>,
    reply: Sender<Reply>,
    stop: Arc<AtomicBool>,
    private: Arc<AtomicBool>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn open() -> MutexGuard<'static, Vec<Open>> {
    static OPEN: Mutex<Vec<Open>> = Mutex::new(Vec::new());
    lock(&OPEN)
}

fn err(text: impl Into<String>) -> Error {
    Error::Other(text.into())
}

fn changed(app: &AppHandle) {
    twanagent_service::mobile::live::touch();
    let _ = app.emit(EVENT, ());
}

/// Requests waiting in this chat, as (id, tool). Only the desktop can answer them.
pub(crate) fn waiting_in(chat: &str) -> Vec<(String, String)> {
    open()
        .iter()
        .filter(|r| r.prompt.chat == chat && r.prompt.phase != "answered")
        .map(|r| (r.prompt.id.clone(), if r.prompt.kind == "terminal" { "run_interactive" } else { "request_credential" }.to_string()))
        .collect()
}

fn field(args: &Value, key: &str) -> String {
    args.get(key).and_then(Value::as_str).unwrap_or("").trim().to_string()
}

fn flag(args: &Value, key: &str) -> bool {
    args.get(key).is_some_and(|v| v.as_bool() == Some(true) || v.as_str() == Some("true"))
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn listed(args: &Value) -> Vec<String> {
    let parse = |v: &Value| -> Vec<String> {
        v.as_array().map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default()
    };
    match args.get("credentials") {
        // Some models send the list as text.
        Some(Value::String(text)) => match serde_json::from_str::<Value>(text) {
            Ok(v) if v.is_array() => parse(&v),
            _ => text.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        },
        Some(v) => parse(v),
        None => Vec::new(),
    }
}

fn var(name: &str) -> String {
    if cfg!(windows) {
        format!("%{name}%")
    } else {
        format!("${name}")
    }
}

// ---------- What the model sees ----------

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({ "type": "function", "function": { "name": name, "description": description,
        "parameters": { "type": "object", "properties": properties, "required": required } } })
}

const LIST_HELP: &str = "Names of saved credentials to pass to this command as environment variables, such as [\"NPM_TOKEN\"]. A credential referenced as $NAME in the command is included automatically.";

pub(super) fn tool_defs(permission: &str) -> Vec<Value> {
    if permission == "read-only" {
        return Vec::new();
    }
    let s = |d: &str| json!({ "type": "string", "description": d });
    let b = |d: &str| json!({ "type": "boolean", "description": d });
    let mut defs = vec![tool(
        "request_credential",
        "Ask the user for an API key, token, password, or one-time code through a secure input in the chat. TwanAgent stores the value and passes it to commands as an environment variable. You never see the value. Use this instead of asking the user to paste a secret into the chat.",
        json!({
            "name": s("Environment variable name, such as NPM_TOKEN or STRIPE_API_KEY. Use the name the CLI expects."),
            "reason": s("One sentence on what it is for and which permissions it needs."),
            "url": s("Optional https page where the user can create or find it."),
            "one_time": b("True for a value used by a single command, such as a one-time code. It is not saved."),
            "replace": b("True to ask again for a saved credential that turned out to be wrong or expired.")
        }),
        &["name", "reason"],
    )];
    if INTERACTIVE {
        defs.push(tool(
            "run_interactive",
            "Run a command in a real terminal inside the chat, where the user can answer its prompts. Use this for logins, two-factor or browser approval, password prompts, and confirmations, such as npm login, npm publish, gh auth login, or ssh. The user starts it, and you get the output and exit code when it ends. It may run up to 30 minutes. Use run_command for everything else.",
            json!({
                "command": { "type": "string" },
                "description": s("One short sentence shown to the user, such as \"Publish version 1.2.0 to npm\"."),
                "credentials": { "type": "array", "items": { "type": "string" }, "description": LIST_HELP }
            }),
            &["command", "description"],
        ));
    }
    defs.push(json!({ MARKER: true }));
    defs
}

const MARKER: &str = "credential_scope";

/// Adds `credentials` to `run_command` on rounds that offer these tools.
pub(crate) fn extend_run_command(tools: &mut [Value], extra: &[Value]) {
    if !extra.iter().any(|t| t.get(MARKER).is_some()) {
        return;
    }
    for t in tools.iter_mut().filter(|t| t["function"]["name"] == "run_command") {
        t["function"]["parameters"]["properties"]["credentials"] =
            json!({ "type": "array", "items": { "type": "string" }, "description": LIST_HELP });
    }
}

pub(super) fn prompt_block(data_dir: &Path, root: &Path, home: &str, permission: &str) -> String {
    if permission == "read-only" {
        return String::new();
    }
    let mut text = String::from("Credentials: TwanAgent can hold API keys, tokens, and passwords for commands. Never ask the user to paste a secret into the chat; call request_credential. To use one, list its name in the credentials argument of run_command and read it as an environment variable. Values are hidden from output. Never try to print, encode, or store them.");
    if INTERACTIVE {
        text.push_str(" When a command needs the user at a terminal (login, two-factor approval, password prompt), use run_interactive instead of telling them to run it themselves.");
    }
    let rows = vault::available(data_dir, root);
    if !rows.is_empty() {
        text.push_str("\nSaved credentials:");
        for row in rows {
            text.push_str(&format!("\n- {}", row.name));
            if !row.note.is_empty() {
                text.push_str(&format!(": {}", row.note));
            }
        }
    }
    let once = vault::once_names(home);
    if !once.is_empty() {
        text.push_str(&format!("\nOne-time values ready for one command: {}.", once.join(", ")));
    }
    text
}

// ---------- Waiting ----------

struct Waiting {
    app: AppHandle,
    id: String,
    rx: std::sync::mpsc::Receiver<Reply>,
    stop: Arc<AtomicBool>,
    private: Arc<AtomicBool>,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        lock_remove(&self.id);
        changed(&self.app);
    }
}

fn lock_remove(id: &str) {
    open().retain(|row| row.prompt.id != id);
}

impl Asker {
    fn show(&self, mut prompt: Prompt, existing: Option<Credential>, news: &str) -> Waiting {
        let (tx, rx) = channel();
        let id = uuid::Uuid::new_v4().simple().to_string();
        prompt.id = id.clone();
        prompt.chat = self.home.clone();
        prompt.who = self.who.clone();
        prompt.phase = "waiting";
        prompt.project = vault::project_scope(&self.root);
        let (stop, private) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        open().push(Open { prompt, existing, reply: tx, stop: stop.clone(), private: private.clone() });
        changed(&self.app);
        if self.captain {
            runtime::needs_user(&self.data_dir, &self.home, news);
        }
        Waiting { app: self.app.clone(), id, rx, stop, private }
    }

    fn wait(&self, waiting: &Waiting) -> std::result::Result<Reply, String> {
        let begun = Instant::now();
        loop {
            match waiting.rx.recv_timeout(Duration::from_millis(150)) {
                Ok(reply) => return Ok(reply),
                Err(RecvTimeoutError::Disconnected) => return Ok(Reply::Denied),
                Err(RecvTimeoutError::Timeout) => {}
            }
            if stopped_flag(&self.live.cancel) {
                return Err("Skipped: stopped.".into());
            }
            if begun.elapsed() > WAIT {
                return Err("The user did not answer within 30 minutes. Tell them what is needed and stop waiting.".into());
            }
        }
    }
}

// ---------- Tools ----------

pub(super) fn handles(name: &str) -> bool {
    name == "request_credential" || (INTERACTIVE && name == "run_interactive")
}

pub(super) fn call(asker: &Asker, name: &str, arguments: &str) -> String {
    if asker.permission == "read-only" {
        return format!("Error: {name} is blocked in read-only mode.");
    }
    let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
    let result = if name == "request_credential" { request(asker, &args) } else { interactive(asker, &args) };
    vault::redact_seen(result.unwrap_or_else(|e| format!("Error: {e}")))
}

fn how_to_use(name: &str) -> String {
    format!("Pass credentials: [\"{name}\"] to run_command and read it as {}.", var(name))
}

fn safe_url(raw: &str) -> String {
    match tauri::Url::parse(raw) {
        Ok(url) if url.scheme() == "https" && url.host_str().is_some() && url.username().is_empty() => url.to_string(),
        _ => String::new(),
    }
}

fn request(asker: &Asker, args: &Value) -> Result<String> {
    let name = vault::clean_name(&field(args, "name"))?;
    let once = flag(args, "one_time");
    let existing = if once { None } else { vault::available(&asker.data_dir, &asker.root).into_iter().find(|row| row.name == name) };
    if existing.is_some() && !flag(args, "replace") {
        return Ok(format!("{name} is already saved. {} If it was rejected, call again with replace: true.", how_to_use(&name)));
    }
    let reason = clip(&field(args, "reason"), 400);
    let news = format!("Needs {name}. {reason}");
    let prompt = Prompt {
        kind: "enter",
        names: vec![name.clone()],
        reason,
        url: safe_url(&field(args, "url")),
        replace: existing.is_some(),
        once,
        ..Prompt::default()
    };
    let waiting = asker.show(prompt, existing, news.trim());
    Ok(match asker.wait(&waiting) {
        Ok(Reply::Stored(text)) => text,
        Ok(_) => format!("The user declined to provide {name}. Do not ask for it again unless they bring it up."),
        Err(text) => text,
    })
}

/// The credentials one command wants, before any value is read.
struct Wanted {
    saved: Vec<Credential>,
    once: Vec<String>,
}

impl Wanted {
    fn find(asker: &Asker, command: &str, args: &Value) -> Result<Self> {
        let saved = vault::available(&asker.data_dir, &asker.root);
        let once = vault::once_names(&asker.home);
        let mut known: Vec<String> = saved.iter().map(|row| row.name.clone()).collect();
        known.extend(once.iter().filter(|n| !saved.iter().any(|row| &row.name == *n)).cloned());
        let names = vault::wanted(command, &listed(args), &known)?;
        Ok(Self {
            saved: saved.into_iter().filter(|row| names.contains(&row.name) && !once.contains(&row.name)).collect(),
            once: once.into_iter().filter(|n| names.contains(n)).collect(),
        })
    }

    fn names(&self) -> Vec<String> {
        self.saved.iter().map(|row| row.name.clone()).chain(self.once.iter().cloned()).collect()
    }

    fn is_empty(&self) -> bool {
        self.saved.is_empty() && self.once.is_empty()
    }

    fn load(self, asker: &Asker) -> Result<Vec<(String, String)>> {
        let mut env = Vec::new();
        // The user may have edited or deleted one while the prompt was open.
        let current = vault::available(&asker.data_dir, &asker.root);
        for row in &self.saved {
            if !current.iter().any(|now| now.id == row.id && now.name == row.name) {
                return Err(err(format!("{} changed while waiting. Try again.", row.name)));
            }
            env.push((row.name.clone(), vault::reveal_for_command(&asker.data_dir, row)?));
        }
        for name in self.once {
            let value = vault::take_once(&asker.home, &name).ok_or_else(|| err(format!("{name} was already used.")))?;
            env.push((name, value));
        }
        Ok(env)
    }
}

/// The same guard `run_shell` applies, before the user is asked.
fn refuse_edit(asker: &Asker, command: &str) -> Result<()> {
    twanagent_service::tool_paths::with_scratch(&asker.chat, || tools::refuse_shell_edit(&asker.root, command))
}

/// `run_command`, with any credentials it asks for.
pub(super) fn run(asker: &Asker, command: &str, description: &str, args: &Value) -> Result<String> {
    let wanted = Wanted::find(asker, command, args)?;
    if wanted.is_empty() {
        return tools::run_shell(&asker.app, &asker.chat, &asker.root, command, description, "approve-all", &asker.live);
    }
    refuse_edit(asker, command)?;
    // Work another captain handed over never rides on standing permission.
    let foreign = asker.captain && runtime::handed_off(&asker.data_dir, &asker.home);
    let asking: Vec<&Credential> =
        wanted.saved.iter().filter(|row| foreign || (row.asks() && !vault::granted(&asker.home, &row.id))).collect();
    if !asking.is_empty() {
        let names: Vec<String> = asking.iter().map(|row| row.name.clone()).collect();
        let news = format!("Wants to use {} for: {}", names.join(", "), if description.is_empty() { command } else { description });
        let prompt = Prompt {
            kind: "use",
            names: names.clone(),
            reason: clip(description, 200),
            command: command.trim().into(),
            strict: foreign,
            ..Prompt::default()
        };
        let waiting = asker.show(prompt, None, &clip(&news, 300));
        match asker.wait(&waiting) {
            Ok(Reply::Allowed { for_chat }) => {
                if for_chat && !foreign {
                    for row in &asking {
                        vault::grant(&asker.home, &row.id);
                    }
                }
            }
            Ok(_) => return Ok(format!("The user did not allow this command to use {}. Do not retry it.", names.join(", "))),
            Err(text) => return Ok(text),
        }
    }
    let env = wanted.load(asker)?;
    tools::run_shell_env(&asker.app, &asker.chat, &asker.root, command, description, "approve-all", &asker.live, &env)
}

fn update(id: &str, edit: impl FnOnce(&mut Prompt)) {
    if let Some(row) = open().iter_mut().find(|row| row.prompt.id == id) {
        edit(&mut row.prompt);
    }
}

fn interactive(asker: &Asker, args: &Value) -> Result<String> {
    let command = field(args, "command");
    if command.is_empty() {
        return Err(err("command is empty"));
    }
    refuse_edit(asker, &command)?;
    let description = clip(&field(args, "description"), 200);
    let wanted = Wanted::find(asker, &command, args)?;
    let news = format!("Needs you in the terminal: {}", if description.is_empty() { &command } else { &description });
    let prompt = Prompt { kind: "terminal", names: wanted.names(), reason: description, command: command.clone(), ..Prompt::default() };
    let waiting = asker.show(prompt, None, &clip(&news, 300));
    let (cols, rows) = match asker.wait(&waiting) {
        Ok(Reply::Start { cols, rows, private }) => {
            waiting.private.store(private, Ordering::Relaxed);
            (cols, rows)
        }
        Ok(_) => return Ok("The user skipped this command. Do not retry it.".into()),
        Err(text) => return Ok(text),
    };
    let env = wanted.load(asker)?;
    let redactor = vault::seen_redactor();
    let (app, id) = (asker.app.clone(), waiting.id.clone());
    let stream = Mutex::new(StreamRedactor::default());
    let hide = redactor.clone();
    let emit = move |text: String| {
        if text.is_empty() {
            return;
        }
        let mut total = 0;
        update(&id, |p| {
            total = p.total;
            p.total += text.encode_utf16().count();
            p.output.push_str(&text);
            if p.output.len() > KEEP_OUTPUT {
                let mut cut = p.output.len() - KEEP_OUTPUT;
                while !p.output.is_char_boundary(cut) {
                    cut += 1;
                }
                p.output.drain(..cut);
            }
        });
        let _ = app.emit(OUTPUT_EVENT, json!({ "id": id, "at": total, "data": text }));
    };
    let emit = Arc::new(emit);
    let stream = Arc::new(stream);
    let (send, held) = (emit.clone(), stream.clone());
    let end = twanagent_service::tool_paths::with_scratch(&asker.chat, || {
        crate::pty::run_in_pty(
            &asker.root,
            &command,
            &env,
            (cols, rows),
            TERMINAL_LIMIT,
            |pty| {
                update(&waiting.id, |p| {
                    p.phase = "running";
                    p.pty = pty.into();
                });
                changed(&asker.app);
            },
            move |data| {
                let mut held = lock(&held);
                send(held.push(&hide, data));
            },
            || stopped_flag(&asker.live.cancel) || waiting.stop.load(Ordering::Relaxed),
        )
    })?;
    emit(lock(&stream).finish(&redactor));
    let ending = match end {
        PtyEnd::Exited(code) => format!("exit {code}"),
        PtyEnd::Stopped if stopped_flag(&asker.live.cancel) => return Ok("Skipped: stopped.".into()),
        PtyEnd::Stopped => "The user stopped this command.".into(),
        PtyEnd::TimedOut => "The command was stopped after 30 minutes.".into(),
    };
    if waiting.private.load(Ordering::Relaxed) {
        return Ok(format!("(The user kept the output private.)\n{ending}"));
    }
    let mut raw = String::new();
    update(&waiting.id, |p| raw = std::mem::take(&mut p.output));
    let text = redactor.apply(&plain_terminal(&raw));
    let count = text.chars().count();
    let text = if count > RESULT_CHARS {
        format!("…{}", text.chars().skip(count - RESULT_CHARS).collect::<String>())
    } else if text.is_empty() {
        "(no output)".into()
    } else {
        text
    };
    Ok(format!("{text}\n{ending}"))
}

/// Terminal output as plain lines: no escape codes, and redrawn lines keep their last state.
fn plain_terminal(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    let mut param = String::new();
                    for n in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&n) {
                            // Erasing the line or returning to its start begins a redraw.
                            if (n == 'K' && param == "2") || (n == 'G' && matches!(param.as_str(), "" | "1")) {
                                out.push('\r');
                            }
                            break;
                        }
                        param.push(n);
                    }
                }
                Some(']' | 'P' | '_' | '^') => {
                    while let Some(n) = chars.next() {
                        if n == '\u{7}' {
                            break;
                        }
                        if n == '\u{1b}' {
                            chars.next();
                            break;
                        }
                    }
                }
                Some('(' | ')' | '#') => {
                    chars.next();
                }
                _ => {}
            },
            '\u{8}' => {
                if !out.ends_with(['\n', '\r']) {
                    out.pop();
                }
            }
            '\n' | '\r' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    let mut lines: Vec<&str> = Vec::new();
    for line in out.split('\n') {
        let shown = line.split('\r').rev().find(|part| !part.trim().is_empty()).unwrap_or("").trim_end();
        if shown.is_empty() && lines.last().is_none_or(|l| l.is_empty()) {
            continue;
        }
        lines.push(shown);
    }
    lines.join("\n").trim().to_string()
}

// ---------- From the window ----------

fn answer(data_dir: &Path, id: &str, a: Answer) -> Result<()> {
    let mut rows = open();
    let row = rows.iter_mut().find(|row| row.prompt.id == id).ok_or_else(|| Error::NotFound("This request is no longer open.".into()))?;
    if row.prompt.phase == "answered" {
        return Err(Error::NotFound("This request was already answered.".into()));
    }
    if row.prompt.phase == "running" {
        match a.choice.as_str() {
            "private" => row.private.store(a.private, Ordering::Relaxed),
            _ => row.stop.store(true, Ordering::Relaxed),
        }
        return Ok(());
    }
    let reply = match (row.prompt.kind, a.choice.as_str()) {
        (_, "deny") => Reply::Denied,
        ("use", "allow" | "chat") => Reply::Allowed { for_chat: a.choice == "chat" },
        ("terminal", "allow") => Reply::Start { cols: a.cols.max(40), rows: a.rows.max(8), private: a.private },
        ("enter", "save") => Reply::Stored(store(data_dir, &row.prompt, row.existing.as_ref(), &a)?),
        _ => return Err(err("That answer doesn't fit this request.")),
    };
    row.prompt.phase = "answered";
    let _ = row.reply.send(reply);
    Ok(())
}

fn store(data_dir: &Path, prompt: &Prompt, existing: Option<&Credential>, a: &Answer) -> Result<String> {
    let name = prompt.names.first().cloned().unwrap_or_default();
    if a.value.trim().is_empty() {
        return Err(err("Enter a value."));
    }
    if a.keep == "once" {
        vault::hold_once(&prompt.chat, &name, &a.value)?;
        return Ok(format!("The user provided {name} for one command. {}", how_to_use(&name)));
    }
    let mut draft = match existing {
        Some(row) => Draft { id: row.id.clone(), name: name.clone(), note: row.note.clone(), project: row.project.clone(), ..Draft::default() },
        None => Draft {
            name: name.clone(),
            note: prompt.reason.clone(),
            project: if a.keep == "all" { String::new() } else { prompt.project.clone() },
            ..Draft::default()
        },
    };
    draft.access = if a.access == "always" { "always".into() } else { "ask".into() };
    draft.value = a.value.clone();
    let saved = vault::save(data_dir, draft)?;
    if a.access == "chat" {
        vault::grant(&prompt.chat, &saved.id);
    }
    Ok(format!("The user saved {name}. {}", how_to_use(&name)))
}

/// Every credential action from the window. Nothing here returns a value.
#[tauri::command(rename_all = "snake_case")]
pub async fn credential_control(app: AppHandle, webview: tauri::Webview, request: Value) -> Result<Value> {
    if webview.label() != "main" {
        return Err(err("Credentials are only available in the main window."));
    }
    crate::state::run_blocking(move || {
        let dir = app.state::<AppState>().data_dir.clone();
        let id = field(&request, "id");
        let body = |key: &str| request.get(key).cloned().unwrap_or(Value::Null);
        match field(&request, "op").as_str() {
            "list" => return Ok(json!({ "credentials": vault::list(&dir)? })),
            "prompts" => {
                let rows: Vec<Prompt> = open().iter().filter(|r| r.prompt.phase != "answered").map(|r| r.prompt.clone()).collect();
                return Ok(json!({ "prompts": rows }));
            }
            "save" => {
                vault::save(&dir, serde_json::from_value(body("credential"))?)?;
            }
            "delete" => vault::remove(&dir, &id)?,
            "answer" => answer(&dir, &id, serde_json::from_value(body("answer"))?)?,
            other => return Err(err(format!("unknown credential action {other}"))),
        }
        changed(&app);
        Ok(json!({ "ok": true }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_output_becomes_plain_text() {
        let raw = "\u{1b}[32m+ pkg@1.0.0\u{1b}[0m\r\n\u{1b}]0;title\u{7}spin |\rspin /\rdone  \r\n\r\n\r\nab\u{8}c\r\n";
        assert_eq!(plain_terminal(raw), "+ pkg@1.0.0\ndone\n\nac");
    }

    #[test]
    fn credential_lists_accept_text() {
        assert_eq!(listed(&json!({ "credentials": ["A"] })), ["A"]);
        assert_eq!(listed(&json!({ "credentials": "[\"A\",\"B\"]" })), ["A", "B"]);
        assert_eq!(listed(&json!({ "credentials": "A, B" })), ["A", "B"]);
        assert!(listed(&json!({})).is_empty());
    }

    #[test]
    fn only_plain_https_links_are_offered() {
        assert_eq!(safe_url("https://example.com/tokens"), "https://example.com/tokens");
        assert_eq!(safe_url("http://example.com"), "");
        assert_eq!(safe_url("file:///etc/passwd"), "");
        assert_eq!(safe_url("https://good.com@evil.com"), "");
    }

    #[test]
    fn answers_reach_the_waiting_turn() {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = channel();
        let prompt = Prompt { id: "t1".into(), chat: "answer-chat".into(), kind: "enter", phase: "waiting", names: vec!["OTP".into()], ..Prompt::default() };
        open().push(Open { prompt, existing: None, reply: tx, stop: Default::default(), private: Default::default() });
        let give = |value: &str| Answer { choice: "save".into(), value: value.into(), keep: "once".into(), ..Answer::default() };
        assert!(answer(dir.path(), "t1", give("x")).is_err());
        answer(dir.path(), "t1", give("otp-secret-77")).unwrap();
        let Ok(Reply::Stored(text)) = rx.try_recv() else { panic!("no reply") };
        assert!(text.contains("OTP") && !text.contains("otp-secret-77"));
        lock_remove("t1");
    }

    #[test]
    fn run_command_offers_credentials_only_where_supported() {
        let base = || vec![json!({ "function": { "name": "run_command", "parameters": { "properties": {} } } })];
        let mut tools = base();
        extend_run_command(&mut tools, &[]);
        assert!(tools[0]["function"]["parameters"]["properties"]["credentials"].is_null());
        extend_run_command(&mut tools, &tool_defs("ask"));
        assert!(tools[0]["function"]["parameters"]["properties"]["credentials"].is_object());
        assert!(tool_defs("read-only").is_empty());
    }
}
