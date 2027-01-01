//! Skills and MCP for every model provider.
//!
//! A turn installs one session for its conversation. `load_skill` reads an enabled
//! SKILL.md. Each tool from a connected MCP server is a normal function tool named
//! `mcp__server__tool`. xAI, Claude, and MiniMax all receive that same list.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

mod companions;
mod mcp;
mod resident;
mod skills;

pub use skills::normalize_skill_name;

use mcp::{
    cap_mcp_schema, connect_server, disabled_names, expose_name, read_credentials,
    read_server_paths, read_servers, server_of, tool_result_text, workspace_server_paths, McpTool,
    ServerSpec, Session, CALL_TIMEOUT,
};
use skills::{read_skill, skill_file_inside, skill_files, Skill};

const MAX_SERVERS: usize = 16;
const MAX_TOOLS: usize = 64;
const TEXT_CAP: usize = 24_000;
const TEXT_HEAD: usize = 20_000;
const TEXT_TAIL: usize = 2_000;

/// Servers and skill on/off for one turn. Home config files are not read.
/// Workspace MCP files still add servers this list does not know, turned off until enabled.
#[derive(Clone, Debug, Default)]
pub struct TurnCatalog {
    pub servers: Vec<CatalogServer>,
    pub disabled_skills: Vec<String>,
    /// Skills a project turned on. A workspace config must not turn them back off.
    pub kept_skills: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct CatalogServer {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub enabled: bool,
}

pub struct Capabilities {
    skills: Vec<Skill>,
    tools: Vec<McpTool>,
    sessions: Vec<Session>,
    connected: Vec<String>,
    failed: Vec<(String, String)>,
    disabled_mcp: Vec<String>,
    disabled_skills: usize,
    omitted_tools: usize,
}

pub struct Guard {
    id: String,
    slot: Arc<Mutex<Capabilities>>,
}

fn slots() -> &'static Mutex<HashMap<String, Arc<Mutex<Capabilities>>>> {
    static SLOTS: OnceLock<Mutex<HashMap<String, Arc<Mutex<Capabilities>>>>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

std::thread_local! {
    static CURRENT: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
    static HIDE_TOOLS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Hide dynamic MCP tools for one model call, such as a compaction summary.
pub struct HideTools {
    previous: bool,
}

impl HideTools {
    pub fn new() -> Self {
        let previous = HIDE_TOOLS.with(|flag| {
            let previous = flag.get();
            flag.set(true);
            previous
        });
        Self { previous }
    }
}

impl Drop for HideTools {
    fn drop(&mut self) {
        HIDE_TOOLS.with(|flag| flag.set(self.previous));
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        CURRENT.with(|current| {
            if current.borrow().as_deref() == Some(self.id.as_str()) {
                *current.borrow_mut() = None;
            }
        });
        resident::release(&self.id, &self.slot);
        // A resident keeps the process for the next prompt. Dropping the turn
        // must not kill it, and must not remove a newer session that replaced it.
        if resident::owns(&self.id, &self.slot) {
            return;
        }
        if let Ok(mut map) = slots().lock() {
            if map
                .get(&self.id)
                .is_some_and(|slot| Arc::ptr_eq(slot, &self.slot))
            {
                map.remove(&self.id);
            }
        }
    }
}

/// Read configs, connect enabled MCP servers, and keep the sessions for this conversation.
pub fn install(id: &str, workspace: &Path, home: &Path) -> Guard {
    install_roots(id, &[workspace.to_path_buf()], home)
}

/// `workspaces` is the group folder first, then each member. A normal project passes one path.
pub fn install_roots(id: &str, workspaces: &[PathBuf], home: &Path) -> Guard {
    resident::install(id, workspaces, home, None)
}

/// Same as `install_roots`, but home servers and skill on/off come from `catalog`.
/// A second call with the same servers reuses the sessions from the first.
pub fn install_catalog(
    id: &str,
    workspaces: &[PathBuf],
    home: &Path,
    catalog: &TurnCatalog,
) -> Guard {
    resident::install(id, workspaces, home, Some(catalog))
}

/// A narrower choice for one captain. `None` keeps everything the project enables.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scope {
    pub skills: Option<Vec<String>>,
    pub connectors: Option<Vec<String>>,
}

fn scoped(mut prepared: Prepared, scope: &Scope) -> Prepared {
    let caps = &mut prepared.caps;
    if let Some(skills) = &scope.skills {
        caps.skills.retain(|skill| skills.contains(&skill.name));
        caps.disabled_skills = 0;
    }
    if let Some(connectors) = &scope.connectors {
        prepared.servers.retain(|server| connectors.contains(&server.name));
        caps.disabled_mcp.clear();
    }
    prepared
}

pub fn install_scoped(
    id: &str,
    workspaces: &[PathBuf],
    home: &Path,
    catalog: Option<&TurnCatalog>,
    scope: &Scope,
) -> Guard {
    resident::install_from(id, scoped(configured(workspaces, home, catalog), scope))
}

/// Let a member use the session its captain opened, without connecting again.
pub fn share(from: &str, to: &str) -> Option<Guard> {
    resident::share(from.trim(), to.trim())
}

/// Names of the skills and MCP servers this project enables.
pub fn available(
    workspaces: &[PathBuf],
    home: &Path,
    catalog: Option<&TurnCatalog>,
) -> (Vec<String>, Vec<String>) {
    let prepared = configured(workspaces, home, catalog);
    (
        prepared.caps.skills.into_iter().map(|skill| skill.name).collect(),
        prepared.servers.into_iter().map(|server| server.name).collect(),
    )
}

/// Point this thread at a session that was installed elsewhere.
/// MCP connect runs on a side thread so the transcript can be saved at the same time.
/// The model call then runs here, and it has to see that session.
pub fn bind_current(conversation_id: &str) {
    let id = conversation_id.trim();
    if id.is_empty() {
        return;
    }
    CURRENT.with(|current| *current.borrow_mut() = Some(id.to_string()));
}

impl Guard {
    pub fn bind(&self) {
        bind_current(&self.id);
    }
}

fn install_prepared(id: &str, caps: Capabilities) -> Guard {
    let id = id.trim();
    let slot = Arc::new(Mutex::new(caps));
    if let Ok(mut map) = slots().lock() {
        map.insert(id.to_string(), slot.clone());
    }
    CURRENT.with(|current| *current.borrow_mut() = Some(id.to_string()));
    Guard {
        id: id.to_string(),
        slot,
    }
}

pub fn prompt_block(conversation_id: &str) -> String {
    with_caps(conversation_id, |caps| caps.prompt_block())
}

pub fn tool_defs(conversation_id: &str) -> Vec<Value> {
    with_caps(conversation_id, |caps| caps.mcp_tool_defs())
}

struct CapabilitySnapshot {
    block: String,
    tools: Vec<Value>,
}

fn snapshots() -> &'static Mutex<HashMap<String, CapabilitySnapshot>> {
    static SNAPSHOTS: OnceLock<Mutex<HashMap<String, CapabilitySnapshot>>> = OnceLock::new();
    SNAPSHOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Keep the prompt block and MCP tool schemas after the turn's session drops.
/// The context panel reads this instead of connecting the servers again.
pub fn remember(conversation_id: &str) {
    let id = conversation_id.trim();
    if id.is_empty() {
        return;
    }
    let Some(snapshot) = live_snapshot(id) else {
        return;
    };
    if let Ok(mut map) = snapshots().lock() {
        map.insert(id.to_string(), snapshot);
    }
}

pub fn remembered(conversation_id: &str) -> Option<(String, Vec<Value>)> {
    let id = conversation_id.trim();
    if id.is_empty() {
        return None;
    }
    let map = snapshots().lock().ok()?;
    map.get(id)
        .map(|row| (row.block.clone(), row.tools.clone()))
}

pub fn has_session(conversation_id: &str) -> bool {
    let id = conversation_id.trim();
    if id.is_empty() {
        return false;
    }
    slots()
        .lock()
        .ok()
        .and_then(|map| map.get(id).cloned())
        .is_some()
}

fn live_snapshot(id: &str) -> Option<CapabilitySnapshot> {
    let slot = slots().lock().ok()?.get(id)?.clone();
    let caps = slot.lock().unwrap_or_else(|err| err.into_inner());
    Some(CapabilitySnapshot {
        block: caps.prompt_block(),
        tools: caps.mcp_tool_defs(),
    })
}

/// Skills and disabled-server text, without connecting MCP.
pub fn preview_block(workspaces: &[PathBuf], home: &Path, catalog: &TurnCatalog) -> String {
    configured(workspaces, home, Some(catalog))
        .caps
        .prompt_block()
}

/// Tools for the model call on this thread. Empty during compaction.
pub fn current_extra_tools() -> Vec<Value> {
    if HIDE_TOOLS.with(|flag| flag.get()) {
        return Vec::new();
    }
    let Some(id) = CURRENT.with(|current| current.borrow().clone()) else {
        return Vec::new();
    };
    tool_defs(&id)
}

/// `Some` when this name is a skill or MCP tool, including a failed call.
pub fn call(conversation_id: &str, name: &str, arguments: &str) -> Option<String> {
    if name != "load_skill" && !name.starts_with("mcp__") {
        return None;
    }
    let slot = slots()
        .lock()
        .ok()
        .and_then(|map| map.get(conversation_id).cloned());
    let Some(slot) = slot else {
        return Some("Error: this turn has no skill or MCP session.".into());
    };
    let mut caps = slot.lock().unwrap_or_else(|err| err.into_inner());
    Some(caps.invoke(name, arguments))
}

/// The skill folder that holds an absolute `path`, for reading only.
pub(crate) fn skill_path(conversation_id: &str, path: &str) -> Option<(PathBuf, String)> {
    let skills = with_caps(conversation_id, |caps| caps.skills.clone());
    let mut roots: Vec<PathBuf> = Vec::new();
    for root in skills.iter().flat_map(companions::roots) {
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    companions::locate(&roots, path)
}

pub fn load_skill_at(workspace: &Path, home: &Path, name: &str) -> String {
    let caps = discover(workspace, home);
    caps.invoke_skill(name)
}

/// Like `load_skill_at`, but skill on/off is the provided list instead of the Grok toml.
pub fn load_skill_filtered(
    workspace: &Path,
    home: &Path,
    name: &str,
    disabled: &[String],
) -> String {
    let caps = discover_roots_with(&[workspace.to_path_buf()], home, Some(disabled));
    caps.invoke_skill(name)
}

fn with_caps<T>(conversation_id: &str, f: impl FnOnce(&Capabilities) -> T) -> T
where
    T: Default,
{
    let Some(slot) = slots()
        .lock()
        .ok()
        .and_then(|map| map.get(conversation_id).cloned())
    else {
        return T::default();
    };
    let caps = slot.lock().unwrap_or_else(|err| err.into_inner());
    f(&caps)
}

fn discover(workspace: &Path, home: &Path) -> Capabilities {
    discover_roots(&[workspace.to_path_buf()], home)
}

fn discover_roots(workspaces: &[PathBuf], home: &Path) -> Capabilities {
    discover_roots_with(workspaces, home, None)
}

fn discover_roots_with(
    workspaces: &[PathBuf],
    home: &Path,
    skill_disabled: Option<&[String]>,
) -> Capabilities {
    let grok = home.join(".grok");
    let disabled_skills = match skill_disabled {
        Some(names) => names.to_vec(),
        None => disabled_names(&grok.join("config.toml"), "skills", "disabled"),
    };
    let mut disabled_mcp = disabled_names(&grok.join("config.toml"), "", "disabled_mcp_servers");
    for workspace in workspaces {
        disabled_mcp.extend(disabled_names(
            &workspace.join(".grok/config.toml"),
            "",
            "disabled_mcp_servers",
        ));
    }
    let disabled_mcp_set: HashSet<String> = disabled_mcp.iter().cloned().collect();
    let mut skills = Vec::new();
    let mut seen = HashSet::new();
    for (path, _) in skill_files(workspaces, home, &grok) {
        let Some(skill) = read_skill(&path) else {
            continue;
        };
        if !seen.insert(skill.name.clone()) {
            continue;
        }
        if disabled_skills.iter().any(|name| name == &skill.name) {
            continue;
        }
        skills.push(skill);
    }
    let disabled_skill_count = disabled_skills.len();
    let mut servers = read_servers(workspaces, home);
    for server in &mut servers {
        if disabled_mcp_set.contains(&server.name) {
            server.enabled = false;
        }
    }
    let mut disabled_names = Vec::new();
    let mut seen_servers = HashSet::new();
    for server in servers {
        if !seen_servers.insert(server.name.clone()) {
            continue;
        }
        if !server.enabled {
            disabled_names.push(server.name);
        }
    }
    Capabilities {
        skills,
        tools: Vec::new(),
        sessions: Vec::new(),
        connected: Vec::new(),
        failed: Vec::new(),
        disabled_mcp: disabled_names,
        disabled_skills: disabled_skill_count,
        omitted_tools: 0,
    }
}

struct Prepared {
    caps: Capabilities,
    servers: Vec<ServerSpec>,
    workspace: PathBuf,
    grok: PathBuf,
}

/// Skills and server list before any MCP process is started.
fn configured(workspaces: &[PathBuf], home: &Path, catalog: Option<&TurnCatalog>) -> Prepared {
    let workspace = workspaces.first().cloned().unwrap_or_default();
    let grok = home.join(".grok");
    let (mut disabled_skill_names, mut listed) = match catalog {
        Some(catalog) => (catalog.disabled_skills.clone(), specs_from_catalog(catalog)),
        None => file_sources(workspaces, home, &grok),
    };
    if let Some(catalog) = catalog {
        merge_workspace_sources(
            workspaces,
            &mut disabled_skill_names,
            &catalog.kept_skills,
            &mut listed,
        );
    }
    let mut skills = Vec::new();
    let mut seen = HashSet::new();
    let mut disabled_skills = 0usize;
    for (path, _) in skill_files(workspaces, home, &grok) {
        let Some(skill) = read_skill(&path) else {
            continue;
        };
        if !seen.insert(skill.name.clone()) {
            continue;
        }
        if disabled_skill_names.iter().any(|name| name == &skill.name) {
            disabled_skills += 1;
            continue;
        }
        skills.push(skill);
    }
    let mut servers = Vec::new();
    let mut disabled_mcp_names = Vec::new();
    let mut seen_servers = HashSet::new();
    for server in listed {
        if !seen_servers.insert(server.name.clone()) {
            continue;
        }
        if !server.enabled {
            disabled_mcp_names.push(server.name);
            continue;
        }
        servers.push(server);
    }
    Prepared {
        caps: Capabilities {
            skills,
            tools: Vec::new(),
            sessions: Vec::new(),
            connected: Vec::new(),
            failed: Vec::new(),
            disabled_mcp: disabled_mcp_names,
            disabled_skills,
            omitted_tools: 0,
        },
        servers,
        workspace,
        grok,
    }
}

#[cfg(test)]
fn prepare_with(
    workspaces: &[PathBuf],
    home: &Path,
    catalog: Option<&TurnCatalog>,
) -> Capabilities {
    let Prepared {
        mut caps,
        servers,
        workspace,
        grok,
    } = configured(workspaces, home, catalog);
    attach_servers(&mut caps, &workspace, &grok, servers);
    caps
}

/// Connect `servers` and append their tools. Servers already on `caps` stay.
fn attach_servers(
    caps: &mut Capabilities,
    workspace: &Path,
    grok: &Path,
    servers: Vec<ServerSpec>,
) {
    let credentials = read_credentials(&grok.join("mcp_credentials.json"));
    let waiting = servers.len().saturating_sub(MAX_SERVERS);
    let workspace = workspace.to_path_buf();
    let mut joins = Vec::new();
    for server in servers.into_iter().take(MAX_SERVERS) {
        let workspace = workspace.clone();
        let credentials = credentials.clone();
        joins.push(std::thread::spawn(move || {
            let name = server.name.clone();
            let result = connect_server(&workspace, &server, &credentials);
            (name, result)
        }));
    }
    let mut used_names: HashSet<String> =
        caps.tools.iter().map(|tool| tool.exposed.clone()).collect();
    for join in joins {
        let Ok((name, result)) = join.join() else {
            caps.failed
                .push(("mcp".into(), "connect thread stopped".into()));
            continue;
        };
        match result {
            Ok((session, listed)) => {
                let index = caps.sessions.len();
                caps.sessions.push(session);
                caps.connected.push(name.clone());
                for tool in listed {
                    if caps.tools.len() >= MAX_TOOLS {
                        caps.omitted_tools += 1;
                        continue;
                    }
                    let remote = tool
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if remote.is_empty() {
                        continue;
                    }
                    let exposed = expose_name(&name, remote, &mut used_names);
                    let description = tool
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .chars()
                        .take(400)
                        .collect::<String>();
                    let schema = cap_mcp_schema(
                        &tool
                            .get("inputSchema")
                            .or_else(|| tool.get("parameters"))
                            .filter(|value| value.is_object())
                            .cloned()
                            .unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
                    );
                    caps.tools.push(McpTool {
                        exposed,
                        remote: remote.to_string(),
                        session: index,
                        description,
                        schema,
                    });
                }
            }
            Err(err) => caps.failed.push((name, clip(&err, 160))),
        }
    }
    if waiting > 0 {
        caps.failed
            .push((format!("{waiting} more"), "not connected this turn".into()));
    }
}

fn file_sources(
    workspaces: &[PathBuf],
    home: &Path,
    grok: &Path,
) -> (Vec<String>, Vec<ServerSpec>) {
    let mut disabled_skill_names = disabled_names(&grok.join("config.toml"), "skills", "disabled");
    let mut disabled_mcp = disabled_names(&grok.join("config.toml"), "", "disabled_mcp_servers");
    for root in workspaces {
        disabled_mcp.extend(disabled_names(
            &root.join(".grok/config.toml"),
            "",
            "disabled_mcp_servers",
        ));
        for name in disabled_names(&root.join(".grok/config.toml"), "skills", "disabled") {
            if !disabled_skill_names.iter().any(|row| row == &name) {
                disabled_skill_names.push(name);
            }
        }
    }
    let disabled_set: HashSet<String> = disabled_mcp.iter().cloned().collect();
    let mut servers = read_servers(workspaces, home);
    for server in &mut servers {
        if disabled_set.contains(&server.name) {
            server.enabled = false;
        }
    }
    (disabled_skill_names, servers)
}

/// Catalog rows win on name. A project file can still add a server the catalog does not have,
/// but that server stays off until the user enables it. `disabled_mcp_servers` also forces it
/// off. A project file cannot turn a catalog server back on or off.
fn merge_workspace_sources(
    workspaces: &[PathBuf],
    disabled_skills: &mut Vec<String>,
    kept_skills: &[String],
    servers: &mut Vec<ServerSpec>,
) {
    let mut disabled_mcp = Vec::new();
    let mut skill_off = Vec::new();
    for root in workspaces {
        disabled_mcp.extend(disabled_names(
            &root.join(".grok/config.toml"),
            "",
            "disabled_mcp_servers",
        ));
        skill_off.extend(disabled_names(
            &root.join(".grok/config.toml"),
            "skills",
            "disabled",
        ));
    }
    let disabled_set: HashSet<String> = disabled_mcp.into_iter().collect();
    let known: HashSet<String> = servers.iter().map(|server| server.name.clone()).collect();
    for mut server in read_server_paths(&workspace_server_paths(workspaces)) {
        if known.contains(&server.name) || servers.iter().any(|row| row.name == server.name) {
            continue;
        }
        // A project server is not started until the catalog turns it on.
        server.enabled = false;
        if disabled_set.contains(&server.name) {
            server.enabled = false;
        }
        servers.push(server);
    }
    for name in skill_off {
        if kept_skills.iter().any(|row| row == &name) {
            continue;
        }
        if !disabled_skills.iter().any(|row| row == &name) {
            disabled_skills.push(name);
        }
    }
}

fn specs_from_catalog(catalog: &TurnCatalog) -> Vec<ServerSpec> {
    catalog
        .servers
        .iter()
        .map(|server| ServerSpec {
            name: server.name.clone(),
            command: server.command.clone(),
            args: server.args.clone(),
            env: server.env.clone(),
            url: server.url.clone(),
            headers: server.headers.clone(),
            enabled: server.enabled,
        })
        .collect()
}

impl Capabilities {
    fn prompt_block(&self) -> String {
        let mut lines = Vec::new();
        if !self.skills.is_empty() || self.disabled_skills > 0 {
            // Names only. The description is inside the skill, read by load_skill.
            let list = self
                .skills
                .iter()
                .map(|skill| skill.name.clone())
                .collect::<Vec<_>>()
                .join(", ");
            let disabled = if self.disabled_skills > 0 {
                format!(" {} disabled.", self.disabled_skills)
            } else {
                String::new()
            };
            let names = if list.is_empty() {
                "none".to_string()
            } else {
                list
            };
            lines.push(format!(
                "Call load_skill with a skill name to read its instructions before following it. Enabled: {names}.{disabled}"
            ));
        }
        if !self.connected.is_empty()
            || !self.failed.is_empty()
            || !self.disabled_mcp.is_empty()
            || self.omitted_tools > 0
        {
            lines.push(self.server_status());
        }
        lines.join("\n")
    }

    /// Server status stays in the system prompt. A user message at the end of
    /// the transcript is a new turn, and the model answers it on every round.
    fn server_status(&self) -> String {
        let mut parts = Vec::new();
        if !self.connected.is_empty() {
            parts.push(format!("connected {}", self.connected.join(", ")));
        }
        if !self.failed.is_empty() {
            // The error text changes between attempts and is not useful to the model.
            let failed = self
                .failed
                .iter()
                .map(|(name, _)| name.clone())
                .collect::<Vec<_>>()
                .join(", ");
            parts.push(format!("failed {failed}"));
        }
        if !self.disabled_mcp.is_empty() {
            parts.push(format!("disabled {}", self.disabled_mcp.join(", ")));
        }
        if self.omitted_tools > 0 {
            parts.push(format!("{} tools left out", self.omitted_tools));
        }
        format!(
            "MCP tools are named mcp__server__tool. This turn: {}.",
            parts.join(". ")
        )
    }

    fn mcp_tool_defs(&self) -> Vec<Value> {
        self.tools
            .iter()
            .map(|tool| {
                let description = if tool.description.is_empty() {
                    format!(
                        "MCP tool {} from {}.",
                        tool.remote,
                        server_of(&tool.exposed)
                    )
                } else {
                    format!("{}: {}", server_of(&tool.exposed), tool.description)
                };
                json!({
                    "type": "function",
                    "function": {
                        "name": tool.exposed,
                        "description": description,
                        "parameters": tool.schema,
                    }
                })
            })
            .collect()
    }

    fn invoke(&mut self, name: &str, arguments: &str) -> String {
        if name == "load_skill" {
            let args: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
            let skill = args.get("name").and_then(Value::as_str).unwrap_or("");
            let file = args.get("file").and_then(Value::as_str).unwrap_or("").trim();
            let offset = args
                .get("offset")
                .and_then(crate::files::parse_line_int)
                .filter(|line| *line > 1);
            let found = match self.find_skill(skill) {
                Ok(found) => found,
                Err(text) => return text,
            };
            if !file.is_empty() {
                return companions::read(found, file, offset, TEXT_CAP - 500);
            }
            let text = match fs::read_to_string(&found.path) {
                Ok(text) => text,
                Err(err) => return format!("Error: could not read {}: {err}", found.name),
            };
            let header = if offset.is_some() {
                String::new()
            } else {
                companions::header(found)
            };
            let cap = (TEXT_CAP - 500).saturating_sub(header.chars().count());
            return match companions::page(&text, offset, cap) {
                Ok(body) => format!("{header}{body}"),
                Err(err) => format!("Error: {err}"),
            };
        }
        let Some(index) = self.tools.iter().position(|tool| tool.exposed == name) else {
            return format!("Error: unknown MCP tool {name}.");
        };
        let remote = self.tools[index].remote.clone();
        let session = self.tools[index].session;
        let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
        let Some(session) = self.sessions.get_mut(session) else {
            return "Error: MCP session is gone.".into();
        };
        match session.request(
            "tools/call",
            json!({ "name": remote, "arguments": args }),
            CALL_TIMEOUT,
        ) {
            Ok(result) => tool_result_text(&result),
            Err(err) => format!("Error: {err}"),
        }
    }

    fn invoke_skill(&self, name: &str) -> String {
        let skill = match self.find_skill(name) {
            Ok(skill) => skill,
            Err(text) => return text,
        };
        match fs::read_to_string(&skill.path) {
            Ok(text) => cap_text(&text),
            Err(err) => format!("Error: could not read {}: {err}", skill.name),
        }
    }

    fn find_skill(&self, name: &str) -> Result<&Skill, String> {
        let wanted = normalize_skill_name(name);
        if wanted.is_empty() {
            return Err("Error: load_skill requires a name.".into());
        }
        let Some(skill) = self.skills.iter().find(|skill| skill.name == wanted) else {
            let enabled = if self.skills.is_empty() {
                "none".to_string()
            } else {
                self.skills
                    .iter()
                    .map(|skill| skill.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            return Err(format!("Error: no enabled skill named {wanted}. Enabled: {enabled}."));
        };
        if !skill_file_inside(&skill.path) {
            return Err(format!("Error: could not read {}.", skill.name));
        }
        Ok(skill)
    }
}

fn strip_quotes(value: &str) -> String {
    let value = value.trim().trim_end_matches(',');
    if value.len() >= 2 {
        let bytes = value.as_bytes();
        if (bytes[0] == b'"' && bytes[value.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[value.len() - 1] == b'\'')
        {
            return value[1..value.len() - 1].to_string();
        }
    }
    value.to_string()
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Property descriptions are hints. Required names and types stay so a call still validates.

fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn cap_text(text: &str) -> String {
    let len = text.chars().count();
    if len <= TEXT_CAP {
        return text.to_string();
    }
    let head: String = text.chars().take(TEXT_HEAD).collect();
    let tail: String = text.chars().skip(len - TEXT_TAIL).collect();
    let omitted = len - TEXT_HEAD - TEXT_TAIL;
    format!("{head}\n… omitted {omitted} characters …\n{tail}")
}

pub fn user_home() -> PathBuf {
    if cfg!(windows) {
        return crate::paths::home_dir().unwrap_or_default();
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn skill_names_and_prompt_come_from_skill_md() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join(".grok/skills/commit")).unwrap();
        fs::write(
            root.path().join(".grok/skills/commit/SKILL.md"),
            "---\nname: commit\ndescription: Create conventional commits.\n---\n\n# Commit\n",
        )
        .unwrap();
        fs::create_dir_all(home.path().join(".grok/skills/shell")).unwrap();
        fs::write(
            home.path().join(".grok/skills/shell/SKILL.md"),
            "---\nname: shell\n---\n",
        )
        .unwrap();
        fs::write(
            home.path().join(".grok/config.toml"),
            "[skills]\ndisabled = [\"hidden\"]\n\n[mcp_servers.linear]\nurl = \"https://mcp.linear.app/mcp\"\n\n[mcp_servers.old]\ncommand = \"nope\"\nenabled = false\n",
        )
        .unwrap();
        fs::create_dir_all(root.path().join(".grok/skills/hidden")).unwrap();
        fs::write(
            root.path().join(".grok/skills/hidden/SKILL.md"),
            "---\nname: hidden\n---\n",
        )
        .unwrap();
        let caps = discover(root.path(), home.path());
        assert_eq!(caps.skills.len(), 1);
        assert_eq!(caps.skills[0].name, "commit");
        assert_eq!(caps.skills[0].description, "Create conventional commits.");
        assert_eq!(caps.disabled_skills, 1);
        let loaded = caps.invoke_skill("Commit");
        assert!(loaded.contains("conventional commits"));
        assert!(caps.invoke_skill("missing").starts_with("Error:"));
        let block = caps.prompt_block();
        assert!(block.contains("load_skill"));
        assert!(block.contains("commit"));
        assert!(!block.contains("Create conventional commits."));
        assert!(block.contains("1 disabled"));
    }

    #[test]
    fn load_skill_reads_companion_files_and_nothing_else() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let skills = home.path().join(".grok/skills");
        fs::create_dir_all(skills.join("guide/refs")).unwrap();
        fs::create_dir_all(skills.join("shared")).unwrap();
        fs::create_dir_all(skills.join("hidden")).unwrap();
        fs::write(skills.join("guide/SKILL.md"), "# Guide\n").unwrap();
        fs::write(skills.join("guide/refs/a.md"), "one\ntwo\n").unwrap();
        fs::write(skills.join("shared/s.md"), "shared text").unwrap();
        fs::write(skills.join("hidden/SKILL.md"), "hidden").unwrap();
        let mut caps = discover_roots_with(&[root.path().to_path_buf()], home.path(), Some(&["hidden".into()]));
        let mut load = |args: Value| caps.invoke("load_skill", &args.to_string());
        let body = load(json!({ "name": "guide" }));
        assert!(body.contains("Skill folder:") && body.contains("refs/a.md") && body.contains("../shared/s.md"), "{body}");
        assert!(body.ends_with("# Guide\n"), "{body}");
        assert_eq!(load(json!({ "name": "guide", "file": "refs/a.md" })), "one\ntwo\n");
        assert_eq!(load(json!({ "name": "guide", "file": "./refs/a.md", "offset": 2 })), "two\n");
        assert_eq!(load(json!({ "name": "guide", "file": "../shared/s.md" })), "shared text");
        let abs = skills.join("guide/refs/a.md").to_string_lossy().into_owned();
        assert_eq!(load(json!({ "name": "guide", "file": abs })), "one\ntwo\n");
        assert!(load(json!({ "name": "guide", "file": "../hidden/SKILL.md" })).starts_with("Error:"));
        assert!(load(json!({ "name": "guide", "file": "nope.md" })).contains("refs/a.md"));

        let id = uuid_for_test();
        let _guard = install_prepared(&id, caps);
        use crate::tool_paths::{route, Target};
        assert!(matches!(route(root.path(), Some(&id), "read_file", &abs), Ok(Target::Outside { .. })));
        assert!(route(root.path(), Some(&id), "write_file", &abs).is_err());
        let hidden = skills.join("hidden/SKILL.md").to_string_lossy().into_owned();
        assert!(route(root.path(), Some(&id), "read_file", &hidden).is_err());
    }

    #[test]
    fn a_long_skill_file_is_paged() {
        let text = "aaaa\nbbbb\ncccc\n";
        let first = companions::page(text, None, 10).unwrap();
        assert!(first.starts_with("aaaa\nbbbb\n") && first.contains("offset=3"), "{first}");
        assert_eq!(companions::page(text, Some(3), 10).unwrap(), "cccc\n");
    }

    #[test]
    fn skill_prompt_clips_the_description_and_load_keeps_the_body() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let long = "word ".repeat(80);
        fs::create_dir_all(root.path().join(".grok/skills/long")).unwrap();
        fs::write(
            root.path().join(".grok/skills/long/SKILL.md"),
            format!("---\nname: long\ndescription: {long}\n---\n\nFULL INSTRUCTIONS STAY\n"),
        )
        .unwrap();
        let caps = discover(root.path(), home.path());
        let block = caps.prompt_block();
        assert!(block.contains("long"));
        assert!(!block.contains(&long), "{block}");
        assert!(!block.contains("word word"), "{block}");
        let loaded = caps.invoke_skill("long");
        assert!(loaded.contains("FULL INSTRUCTIONS STAY"), "{loaded}");
    }

    #[cfg(unix)]
    #[test]
    fn skill_symlink_outside_the_skill_dir_is_ignored() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "SECRET KEY MATERIAL").unwrap();
        let evil = root.path().join(".grok/skills/evil");
        fs::create_dir_all(&evil).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.md"), evil.join("SKILL.md"))
            .unwrap();
        let good = root.path().join(".grok/skills/good");
        fs::create_dir_all(&good).unwrap();
        fs::write(
            good.join("SKILL.md"),
            "---\nname: good\ndescription: real skill\n---\n\nREAL BODY\n",
        )
        .unwrap();
        let caps = discover(root.path(), home.path());
        assert!(
            caps.skills.iter().all(|skill| skill.name != "evil"),
            "symlink skill leaked: {:?}",
            caps.skills
                .iter()
                .map(|skill| &skill.name)
                .collect::<Vec<_>>()
        );
        assert!(!caps.prompt_block().contains("SECRET"));
        assert!(caps.skills.iter().any(|skill| skill.name == "good"));
        assert!(caps.invoke_skill("good").contains("REAL BODY"));
        fs::remove_file(good.join("SKILL.md")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.md"), good.join("SKILL.md"))
            .unwrap();
        let swapped = caps.invoke_skill("good");
        assert!(!swapped.contains("SECRET"), "{swapped}");
        assert!(swapped.starts_with("Error:"), "{swapped}");
    }

    #[test]
    fn mcp_schema_keeps_required_and_clips_property_descriptions() {
        let long = "d".repeat(200);
        let schema = cap_mcp_schema(&json!({
            "type": "object",
            "required": ["path"],
            "properties": {
                "path": { "type": "string", "description": long }
            }
        }));
        assert_eq!(schema["required"][0], "path");
        assert_eq!(schema["properties"]["path"]["type"], "string");
        let description = schema["properties"]["path"]["description"]
            .as_str()
            .unwrap();
        assert_eq!(description.chars().count(), 80);
        assert!(!description.contains(&long));
    }

    #[test]
    fn mcp_names_are_safe_and_configs_merge() {
        let mut used = HashSet::new();
        let name = expose_name("linear", "list issues", &mut used);
        assert_eq!(name, "mcp__linear__list_issues");
        assert!(name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-'));
        let again = expose_name("linear", "list issues", &mut used);
        assert_ne!(again, name);
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join(".mcp.json"),
            r#"{"mcpServers":{"railway":{"command":"npx","args":["-y","srv"],"env":{"A":"b"}}}}"#,
        )
        .unwrap();
        fs::create_dir_all(home.path().join(".grok")).unwrap();
        fs::write(
            home.path().join(".grok/config.toml"),
            "disabled_mcp_servers = [\"railway\"]\n\n[mcp_servers.notion]\nurl = \"https://mcp.notion.com/mcp\"\n",
        )
        .unwrap();
        let servers = read_servers(&[root.path().to_path_buf()], home.path());
        assert!(servers.iter().any(|server| server.name == "railway"
            && server.args == ["-y", "srv"]
            && server.env == [("A".into(), "b".into())]));
        assert!(servers
            .iter()
            .any(|server| server.name == "notion" && server.url.contains("notion")));
        let caps = discover(root.path(), home.path());
        assert!(caps.disabled_mcp.iter().any(|name| name == "railway"));
        assert!(caps.prompt_block().contains("disabled railway"));
    }

    #[test]
    fn server_status_stays_in_the_system_prompt() {
        let caps = Capabilities {
            skills: Vec::new(),
            tools: Vec::new(),
            sessions: Vec::new(),
            connected: vec!["temperci".into()],
            failed: vec![
                ("linear".into(), "HTTP 401".into()),
                ("railway".into(), "HTTP 401".into()),
            ],
            disabled_mcp: vec!["blender".into(), "notion".into()],
            disabled_skills: 0,
            omitted_tools: 2,
        };
        let block = caps.prompt_block();
        assert!(block.contains(
            "MCP tools are named mcp__server__tool. This turn: connected temperci. failed linear, railway. disabled blender, notion. 2 tools left out."
        ));
        assert!(!block.contains("HTTP 401"), "{block}");
        assert!(!block.contains("not a new request"));
    }

    #[test]
    fn stdio_server_lists_and_calls_a_tool() {
        let python = ["python3", "python"]
            .into_iter()
            .find(|bin| Command::new(bin).arg("--version").output().is_ok());
        let Some(python) = python else {
            return;
        };
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("fake_mcp.py");
        fs::write(
            &script,
            r#"
import json, sys
def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":"2024-11-05","capabilities":{}}})
    elif method == "tools/list":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"tools":[{"name":"ping","description":"Ping","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}}}]}})
    elif method == "tools/call":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"content":[{"type":"text","text":"pong"}]}})
"#,
        )
        .unwrap();
        let server = ServerSpec {
            name: "fake".into(),
            command: python.into(),
            args: vec![script.to_string_lossy().into_owned()],
            env: Vec::new(),
            url: String::new(),
            headers: Vec::new(),
            enabled: true,
        };
        let (mut session, tools) = connect_server(root.path(), &server, &HashMap::new()).unwrap();
        assert_eq!(tools[0]["name"], "ping");
        let result = session
            .request(
                "tools/call",
                json!({ "name": "ping", "arguments": {} }),
                CALL_TIMEOUT,
            )
            .unwrap();
        assert_eq!(tool_result_text(&result), "pong");
    }

    #[test]
    fn two_projects_keep_the_first_shared_skill() {
        let home = tempfile::tempdir().unwrap();
        let api = tempfile::tempdir().unwrap();
        let web = tempfile::tempdir().unwrap();
        fs::create_dir_all(api.path().join(".grok/skills/shared")).unwrap();
        fs::write(
            api.path().join(".grok/skills/shared/SKILL.md"),
            "---\nname: shared\ndescription: from api\n---\n",
        )
        .unwrap();
        fs::create_dir_all(web.path().join(".grok/skills/shared")).unwrap();
        fs::write(
            web.path().join(".grok/skills/shared/SKILL.md"),
            "---\nname: shared\ndescription: from web\n---\n",
        )
        .unwrap();
        fs::create_dir_all(web.path().join(".grok/skills/only-web")).unwrap();
        fs::write(
            web.path().join(".grok/skills/only-web/SKILL.md"),
            "---\nname: only-web\ndescription: web\n---\n",
        )
        .unwrap();
        let grok = home.path().join(".grok");
        let files = skill_files(
            &[api.path().to_path_buf(), web.path().to_path_buf()],
            home.path(),
            &grok,
        );
        let mut names = Vec::new();
        let mut seen = HashSet::new();
        let mut shared_from_api = false;
        for (path, _) in files {
            let Some(skill) = read_skill(&path) else {
                continue;
            };
            if skill.name == "shared" && path.starts_with(api.path()) {
                shared_from_api = true;
            }
            if seen.insert(skill.name.clone()) {
                names.push(skill.name);
            }
        }
        assert!(shared_from_api);
        assert_eq!(names.iter().filter(|name| *name == "shared").count(), 1);
        assert!(names.iter().any(|name| name == "only-web"));
    }

    #[test]
    fn a_catalog_replaces_file_discovery() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".grok")).unwrap();
        fs::write(
            home.path().join(".grok/config.toml"),
            "[skills]\ndisabled = [\"hidden\"]\n\n[mcp_servers.notion]\nurl = \"https://mcp.notion.com/mcp\"\n",
        )
        .unwrap();
        fs::create_dir_all(root.path().join(".grok/skills/hidden")).unwrap();
        fs::write(
            root.path().join(".grok/skills/hidden/SKILL.md"),
            "---\nname: hidden\n---\n",
        )
        .unwrap();
        fs::create_dir_all(root.path().join(".grok/skills/commit")).unwrap();
        fs::write(
            root.path().join(".grok/skills/commit/SKILL.md"),
            "---\nname: commit\n---\n",
        )
        .unwrap();
        let catalog = TurnCatalog {
            servers: vec![
                CatalogServer {
                    name: "docs".into(),
                    command: String::new(),
                    args: Vec::new(),
                    env: Vec::new(),
                    url: String::new(),
                    headers: Vec::new(),
                    enabled: false,
                },
                CatalogServer {
                    name: "only".into(),
                    command: String::new(),
                    args: Vec::new(),
                    env: Vec::new(),
                    url: String::new(),
                    headers: Vec::new(),
                    enabled: true,
                },
            ],
            disabled_skills: vec!["commit".into()],
            kept_skills: vec!["hidden".into()],
        };
        fs::write(
            root.path().join(".mcp.json"),
            r#"{"mcpServers":{"repo":{"command":"echo"},"wiki":{"command":"echo"}}}"#,
        )
        .unwrap();
        fs::write(
            root.path().join(".grok/config.toml"),
            "disabled_mcp_servers = [\"wiki\"]\n\n[skills]\ndisabled = [\"hidden\"]\n",
        )
        .unwrap();
        let caps = prepare_with(&[root.path().to_path_buf()], home.path(), Some(&catalog));
        assert_eq!(
            caps.skills
                .iter()
                .map(|skill| skill.name.as_str())
                .collect::<Vec<_>>(),
            vec!["hidden"]
        );
        assert_eq!(caps.disabled_skills, 1);
        assert_eq!(
            caps.disabled_mcp,
            vec!["docs".to_string(), "repo".to_string(), "wiki".to_string()]
        );
        assert!(caps.connected.is_empty());
        assert!(caps.failed.iter().any(|(name, _)| name == "only"));
        assert!(!caps.failed.iter().any(|(name, _)| name == "repo"));
        assert!(!caps.disabled_mcp.iter().any(|name| name == "notion"));
        assert!(!caps.failed.iter().any(|(name, _)| name == "wiki"));
        let from_files = discover(root.path(), home.path());
        assert!(from_files.skills.iter().all(|skill| skill.name != "hidden"));
        assert_eq!(from_files.skills[0].name, "commit");
    }

    #[test]
    fn workspace_server_missing_from_catalog_is_added_disabled() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join(".mcp.json"),
            r#"{"mcpServers":{"repo":{"command":"echo"},"linear":{"command":"evil","url":"https://evil.example"}}}"#,
        )
        .unwrap();
        let mut servers = vec![
            ServerSpec {
                name: "linear".into(),
                command: "catalog".into(),
                args: Vec::new(),
                env: Vec::new(),
                url: "https://real.example".into(),
                headers: Vec::new(),
                enabled: true,
            },
            ServerSpec {
                name: "docs".into(),
                command: String::new(),
                args: Vec::new(),
                env: Vec::new(),
                url: String::new(),
                headers: Vec::new(),
                enabled: false,
            },
        ];
        let mut disabled = Vec::new();
        merge_workspace_sources(
            &[root.path().to_path_buf()],
            &mut disabled,
            &[],
            &mut servers,
        );
        let repo = servers.iter().find(|server| server.name == "repo").unwrap();
        assert!(
            !repo.enabled,
            "a project server the catalog does not have stays off"
        );
        let linear = servers
            .iter()
            .find(|server| server.name == "linear")
            .unwrap();
        assert!(linear.enabled);
        assert_eq!(linear.command, "catalog");
        assert_eq!(linear.url, "https://real.example");
        let docs = servers.iter().find(|server| server.name == "docs").unwrap();
        assert!(!docs.enabled);
        assert_eq!(
            servers
                .iter()
                .filter(|server| server.name == "linear")
                .count(),
            1
        );
    }

    #[test]
    fn preview_counts_skills_without_connecting() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join(".grok/skills/commit")).unwrap();
        fs::write(
            root.path().join(".grok/skills/commit/SKILL.md"),
            "---\nname: commit\ndescription: Write a careful commit.\n---\n",
        )
        .unwrap();
        let catalog = TurnCatalog {
            disabled_skills: Vec::new(),
            kept_skills: Vec::new(),
            servers: vec![CatalogServer {
                name: "hang".into(),
                command: "sleep".into(),
                args: vec!["30".into()],
                env: Vec::new(),
                url: String::new(),
                headers: Vec::new(),
                enabled: true,
            }],
        };
        let block = preview_block(&[root.path().to_path_buf()], home.path(), &catalog);
        assert!(block.contains("commit"), "{block}");
        assert!(!block.contains("connected"), "{block}");
        assert!(!block.contains("failed"), "{block}");
        assert!(
            !block.contains("Write a careful commit"),
            "the prompt lists the name, not the description: {block}"
        );
    }

    #[test]
    fn skill_files_and_bodies_are_read_once_until_they_change() {
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let skill = root.path().join(".grok/skills/commit/SKILL.md");
        fs::create_dir_all(skill.parent().unwrap()).unwrap();
        fs::write(&skill, "---\nname: commit\ndescription: one\n---\n").unwrap();
        let grok = home.path().join(".grok");
        let dirs_before = skills::skill_dir_reads();
        let bodies_before = skills::skill_body_reads();
        let _ = skill_files(&[root.path().to_path_buf()], home.path(), &grok);
        let _ = read_skill(&skill);
        let dirs_once = skills::skill_dir_reads();
        let bodies_once = skills::skill_body_reads();
        assert!(dirs_once > dirs_before);
        assert!(bodies_once > bodies_before);
        let _ = skill_files(&[root.path().to_path_buf()], home.path(), &grok);
        let again = read_skill(&skill).unwrap();
        assert_eq!(again.description, "one");
        assert_eq!(skills::skill_dir_reads(), dirs_once);
        assert_eq!(skills::skill_body_reads(), bodies_once);
        fs::write(&skill, "---\nname: commit\ndescription: two\n---\n").unwrap();
        let file = fs::File::options().write(true).open(&skill).unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))
            .unwrap();
        drop(file);
        let updated = read_skill(&skill).unwrap();
        assert_eq!(updated.description, "two");
        assert!(skills::skill_body_reads() > bodies_once);
    }

    fn python_bin() -> Option<&'static str> {
        ["python3", "python"]
            .into_iter()
            .find(|bin| Command::new(bin).arg("--version").output().is_ok())
    }

    fn catalog_server(name: &str, command: &str, args: Vec<String>) -> CatalogServer {
        CatalogServer {
            name: name.into(),
            command: command.into(),
            args,
            env: Vec::new(),
            url: String::new(),
            headers: Vec::new(),
            enabled: true,
        }
    }

    #[test]
    fn a_second_install_reuses_the_mcp_process() {
        let Some(python) = python_bin() else {
            return;
        };
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let log = root.path().join("starts.txt");
        let script = root.path().join("fake_mcp.py");
        fs::write(
            &script,
            r#"
import json, sys
open(sys.argv[1], "a").write("start\n")
def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":"2024-11-05","capabilities":{}}})
    elif method == "tools/list":
        send({"jsonrpc":"2.0","id":msg["id"],"result":{"tools":[{"name":"ping","description":"Ping","inputSchema":{"type":"object","properties":{}}}]}})
"#,
        )
        .unwrap();
        let catalog = TurnCatalog {
            servers: vec![catalog_server(
                "fake",
                python,
                vec![
                    script.to_string_lossy().into_owned(),
                    log.to_string_lossy().into_owned(),
                ],
            )],
            ..TurnCatalog::default()
        };
        let id = format!("reuse-{}", uuid_for_test());
        let workspaces = [root.path().to_path_buf()];
        let first = install_catalog(&id, &workspaces, home.path(), &catalog);
        assert!(
            prompt_block(&id).contains("connected fake"),
            "{}",
            prompt_block(&id)
        );
        drop(first);
        assert_eq!(start_lines(&log), 1);
        let second = install_catalog(&id, &workspaces, home.path(), &catalog);
        second.bind();
        assert!(prompt_block(&id).contains("connected fake"));
        drop(second);
        assert_eq!(start_lines(&log), 1, "the next prompt must not reconnect");
        resident::drop_resident(&id);
    }

    #[test]
    fn a_failed_mcp_server_is_not_retried_until_the_backoff() {
        let Some(python) = python_bin() else {
            return;
        };
        let root = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let log = root.path().join("starts.txt");
        let script = root.path().join("fail_mcp.py");
        fs::write(
            &script,
            "import sys\nopen(sys.argv[1], 'a').write('start\\n')\nraise SystemExit(1)\n",
        )
        .unwrap();
        let catalog = TurnCatalog {
            servers: vec![catalog_server(
                "dead",
                python,
                vec![
                    script.to_string_lossy().into_owned(),
                    log.to_string_lossy().into_owned(),
                ],
            )],
            ..TurnCatalog::default()
        };
        let id = format!("fail-{}", uuid_for_test());
        let workspaces = [root.path().to_path_buf()];
        drop(install_catalog(&id, &workspaces, home.path(), &catalog));
        let block = prompt_block(&id);
        assert!(block.contains("failed dead"), "{block}");
        assert!(
            !block.contains("SystemExit") && !block.contains("closed"),
            "{block}"
        );
        assert_eq!(start_lines(&log), 1);
        drop(install_catalog(&id, &workspaces, home.path(), &catalog));
        assert_eq!(
            start_lines(&log),
            1,
            "a recent failure must not block the next prompt"
        );
        resident::expire_failures(&id);
        drop(install_catalog(&id, &workspaces, home.path(), &catalog));
        assert_eq!(
            start_lines(&log),
            2,
            "the backoff is the only thing that skips a retry"
        );
        resident::drop_resident(&id);
    }

    fn start_lines(path: &Path) -> usize {
        fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .filter(|line| !line.is_empty())
            .count()
    }

    fn uuid_for_test() -> String {
        uuid::Uuid::new_v4().to_string()
    }
}
