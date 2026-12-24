//! App-owned MCP servers and skill on/off.
//!
//! Home configs are imported once. After that this database decides which servers
//! exist and which are on. OAuth tokens stay in `~/.grok/mcp_credentials.json`.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};

use super::schema::{now_iso, path_key};
use super::settings::{get_setting, set_setting};
use crate::error::{Error, Result};
use crate::workspace::mcp::mcp_name_ok;

const IMPORTED_KEY: &str = "mcp_catalog_imported";

static CATALOG_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Bumps when a server or a skill switch is saved. A send can reuse the last
/// catalog until this changes, instead of opening the database every time.
pub fn catalog_generation() -> u64 {
    CATALOG_GENERATION.load(Ordering::Acquire)
}

fn bump_catalog() {
    CATALOG_GENERATION.fetch_add(1, Ordering::Release);
}

#[derive(Debug, Clone, Serialize)]
pub struct McpListRow {
    pub name: String,
    pub transport: String,
    pub url: String,
    pub command: String,
    pub template: String,
    pub default_enabled: bool,
    pub project_enabled: Option<bool>,
    pub enabled: bool,
    pub authed: bool,
}

#[derive(Debug, Clone)]
pub struct RuntimeMcp {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillState {
    pub name: String,
    pub default_enabled: bool,
    pub project_enabled: Option<bool>,
    pub enabled: bool,
}

pub struct McpDraft {
    pub name: String,
    pub transport: String,
    pub url: String,
    pub command: String,
    pub args: Vec<String>,
    pub template: String,
}

struct DraftServer {
    name: String,
    url: String,
    command: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    enabled: bool,
}

/// `project` wins when it is set. No row means the app default.
pub fn effective_enabled(default_enabled: bool, project: Option<bool>) -> bool {
    project.unwrap_or(default_enabled)
}

/// Read home configs only when the guard row is missing. A later launch must not
/// bring back a server the user deleted.
pub fn import_once(conn: &Connection, files: &[(&str, &str)]) -> Result<bool> {
    if get_setting(conn, IMPORTED_KEY)?.is_some() {
        return Ok(false);
    }
    let plan = parse_home_configs(files);
    let tx = conn.unchecked_transaction()?;
    apply_import(&tx, &plan)?;
    set_setting(&tx, IMPORTED_KEY, "1")?;
    tx.commit()?;
    bump_catalog();
    Ok(true)
}

pub fn ensure_imported(conn: &Connection) -> Result<()> {
    if get_setting(conn, IMPORTED_KEY)?.is_some() {
        return Ok(());
    }
    if crate::workspace::paths::home_dir().is_none() {
        return Ok(());
    }
    let owned = read_home_configs();
    let files: Vec<(&str, &str)> = owned
        .iter()
        .map(|(path, text)| (path.as_str(), text.as_str()))
        .collect();
    import_once(conn, &files)?;
    Ok(())
}

pub fn list_mcp(conn: &Connection, project_path: &str) -> Result<Vec<McpListRow>> {
    let key = project_key_opt(project_path);
    let mut stmt = conn.prepare(
        "SELECT name, transport, url, command, template, default_enabled
         FROM mcp_servers ORDER BY rowid ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i64>(5)? != 0,
        ))
    })?;
    let authed = auth_names();
    let mut out = Vec::new();
    for row in rows {
        let (name, transport, url, command, template, default_enabled) = row?;
        let project_enabled = match &key {
            Some(path) => project_flag(conn, "mcp_project", path, &name)?,
            None => None,
        };
        out.push(McpListRow {
            enabled: effective_enabled(default_enabled, project_enabled),
            authed: authed.contains(&name),
            name,
            transport,
            url,
            command,
            template,
            default_enabled,
            project_enabled,
        });
    }
    Ok(out)
}

pub fn add_mcp(conn: &Connection, draft: McpDraft) -> Result<McpListRow> {
    let (name, transport, url, command) =
        validate_server(&draft.name, &draft.transport, &draft.url, &draft.command)?;
    if name_exists(conn, &name)? {
        return Err(Error::Other(format!("MCP server {name} already exists")));
    }
    let template = draft.template.trim();
    if template.len() > 64 {
        return Err(Error::Other("MCP template id is too long".into()));
    }
    conn.execute(
        "INSERT INTO mcp_servers
         (name, transport, url, command, args_json, headers_json, env_json, template, default_enabled, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, '{}', '{}', ?6, 1, ?7)",
        params![
            name,
            transport,
            url,
            command,
            serde_json::to_string(&draft.args).unwrap_or_else(|_| "[]".into()),
            template,
            now_iso(),
        ],
    )?;
    bump_catalog();
    Ok(McpListRow {
        name,
        transport,
        url,
        command,
        template: template.to_string(),
        default_enabled: true,
        project_enabled: None,
        enabled: true,
        authed: false,
    })
}

pub fn set_mcp_default(conn: &Connection, name: &str, enabled: bool) -> Result<()> {
    let name = require_known_name(conn, name)?;
    conn.execute(
        "UPDATE mcp_servers SET default_enabled = ?2 WHERE name = ?1",
        params![name, enabled as i64],
    )?;
    bump_catalog();
    Ok(())
}

/// `mode` is `default` (delete the row), `on`, or `off`.
pub fn set_mcp_project(
    conn: &Connection,
    project_path: &str,
    name: &str,
    mode: &str,
) -> Result<()> {
    let name = require_known_name(conn, name)?;
    let path = require_project(project_path)?;
    write_project_flag(conn, "mcp_project", &path, &name, mode)?;
    bump_catalog();
    Ok(())
}

pub fn remove_mcp(conn: &Connection, name: &str) -> Result<()> {
    let name = checked_name(name)?;
    if !name_exists(conn, &name)? {
        return Err(Error::Other(format!("no MCP server named {name}")));
    }
    // The token is cleared before the row goes. A failed credential write leaves the server.
    crate::workspace::mcp::mcp_clear_auth(&name)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM mcp_project WHERE name = ?1", [&name])?;
    let gone = tx.execute("DELETE FROM mcp_servers WHERE name = ?1", [&name])?;
    if gone == 0 {
        return Err(Error::Other(format!("no MCP server named {name}")));
    }
    tx.commit()?;
    bump_catalog();
    Ok(())
}

pub fn runtime_mcp(conn: &Connection, project_path: &str) -> Result<Vec<RuntimeMcp>> {
    let key = project_key_opt(project_path);
    let mut stmt = conn.prepare(
        "SELECT name, transport, url, command, args_json, headers_json, env_json, default_enabled
         FROM mcp_servers ORDER BY rowid ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, i64>(7)? != 0,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (name, transport, url, command, args_json, headers_json, env_json, default_enabled) =
            row?;
        let project_enabled = match &key {
            Some(path) => project_flag(conn, "mcp_project", path, &name)?,
            None => None,
        };
        let http = transport == "http" && !url.trim().is_empty();
        out.push(RuntimeMcp {
            name,
            url: if http { url } else { String::new() },
            command: if http { String::new() } else { command },
            args: if http {
                Vec::new()
            } else {
                json_strings(&args_json)
            },
            env: json_pairs(&env_json),
            headers: json_pairs(&headers_json),
            enabled: effective_enabled(default_enabled, project_enabled),
        });
    }
    Ok(out)
}

pub fn skill_states(
    conn: &Connection,
    project_path: &str,
    names: &[String],
) -> Result<Vec<SkillState>> {
    let defaults = skill_rows(conn, "skill_defaults", None)?;
    let project_rows = match project_key_opt(project_path) {
        Some(path) => skill_rows(conn, "skill_project", Some(&path))?,
        None => Vec::new(),
    };
    let mut out = Vec::new();
    for name in names {
        let Ok(name) = canonical_skill_name(name) else {
            continue;
        };
        let default_enabled = folded_skill_flag(&defaults, &name).unwrap_or(true);
        let project_enabled = folded_skill_flag(&project_rows, &name);
        out.push(SkillState {
            enabled: effective_enabled(default_enabled, project_enabled),
            name,
            default_enabled,
            project_enabled,
        });
    }
    Ok(out)
}

pub fn set_skill_project(
    conn: &Connection,
    project_path: &str,
    name: &str,
    mode: &str,
) -> Result<()> {
    let name = canonical_skill_name(name)?;
    let path = require_project(project_path)?;
    let tx = conn.unchecked_transaction()?;
    for (stored, _) in skill_rows(&tx, "skill_project", Some(&path))? {
        if stored != name && canonical_skill_name(&stored).ok().as_deref() == Some(name.as_str()) {
            tx.execute(
                "DELETE FROM skill_project WHERE project_path = ?1 AND name = ?2",
                params![path, stored],
            )?;
        }
    }
    write_project_flag(&tx, "skill_project", &path, &name, mode)?;
    tx.commit()?;
    bump_catalog();
    Ok(())
}

pub fn catalog_imported(conn: &Connection) -> Result<bool> {
    Ok(get_setting(conn, IMPORTED_KEY)?.is_some())
}

/// Skills this project turned on. Workspace files must not turn those back off.
pub fn project_enabled_skills(conn: &Connection, project_path: &str) -> Result<Vec<String>> {
    let Some(path) = project_key_opt(project_path) else {
        return Ok(Vec::new());
    };
    let mut names = Vec::new();
    for (name, enabled) in skill_rows(conn, "skill_project", Some(&path))? {
        if !enabled {
            continue;
        }
        let Ok(name) = canonical_skill_name(&name) else {
            continue;
        };
        if !names.iter().any(|row| row == &name) {
            names.push(name);
        }
    }
    Ok(names)
}

/// Home `config.toml` for a paired machine. MCP and skill on/off come from this database.
/// Other tables in `existing` stay, so a sync does not drop `[cli]` and the rest.
pub fn grok_config_from_catalog(conn: &Connection, existing: &str) -> Result<String> {
    let servers = runtime_mcp(conn, "")?;
    let skills = disabled_skill_names(conn, "")?;
    let mut out = String::new();
    let disabled: Vec<_> = servers.iter().filter(|server| !server.enabled).collect();
    if !disabled.is_empty() {
        out.push_str("disabled_mcp_servers = [\n");
        for server in &disabled {
            out.push_str("  ");
            out.push_str(&toml_quote(&server.name));
            out.push_str(",\n");
        }
        out.push_str("]\n\n");
    }
    if !skills.is_empty() {
        out.push_str("[skills]\ndisabled = [\n");
        for name in &skills {
            out.push_str("  ");
            out.push_str(&toml_quote(name));
            out.push_str(",\n");
        }
        out.push_str("]\n\n");
    }
    for server in &servers {
        out.push_str("[mcp_servers.");
        out.push_str(&server.name);
        out.push_str("]\n");
        if !server.url.is_empty() {
            out.push_str("url = ");
            out.push_str(&toml_quote(&server.url));
            out.push('\n');
        }
        if !server.command.is_empty() {
            out.push_str("command = ");
            out.push_str(&toml_quote(&server.command));
            out.push('\n');
        }
        if !server.args.is_empty() {
            out.push_str("args = [");
            for (index, arg) in server.args.iter().enumerate() {
                if index > 0 {
                    out.push_str(", ");
                }
                out.push_str(&toml_quote(arg));
            }
            out.push_str("]\n");
        }
        out.push_str("enabled = ");
        out.push_str(if server.enabled { "true" } else { "false" });
        out.push('\n');
        write_pair_table(&mut out, &server.name, "env", &server.env);
        write_pair_table(&mut out, &server.name, "headers", &server.headers);
        out.push('\n');
    }
    let kept = strip_managed_mcp(existing);
    if !kept.trim().is_empty() {
        if !out.is_empty() && !out.ends_with("\n\n") {
            out.push('\n');
        }
        out.push_str(kept.trim());
        out.push('\n');
    }
    Ok(out)
}

fn write_pair_table(out: &mut String, name: &str, table: &str, pairs: &[(String, String)]) {
    if pairs.is_empty() {
        return;
    }
    out.push_str("\n[mcp_servers.");
    out.push_str(name);
    out.push('.');
    out.push_str(table);
    out.push_str("]\n");
    for (key, value) in pairs {
        out.push_str(key);
        out.push_str(" = ");
        out.push_str(&toml_quote(value));
        out.push('\n');
    }
}

fn toml_quote(value: &str) -> String {
    if !value.contains('"') && !value.contains('\n') {
        return format!("\"{value}\"");
    }
    if !value.contains('\'') && !value.contains('\n') {
        return format!("'{value}'");
    }
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Drop MCP server tables, the disabled-server list, and `[skills].disabled`.
/// Leave every other table, including the rest of `[skills]`.
fn strip_managed_mcp(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut skip_array = false;
    let mut skip_table = false;
    let mut in_skills = false;
    let mut kept: Vec<&str> = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        let trimmed = line.trim();
        if skip_array {
            if trimmed.contains(']') {
                skip_array = false;
            }
            index += 1;
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_skills = trimmed == "[skills]";
            skip_table = trimmed.starts_with("[mcp_servers");
            if skip_table || in_skills && skills_table_is_only_disabled(&lines[index + 1..]) {
                if in_skills && !skip_table {
                    in_skills = false;
                    while index + 1 < lines.len() {
                        let next = lines[index + 1].trim();
                        if next.starts_with('[') && next.ends_with(']') {
                            break;
                        }
                        index += 1;
                    }
                }
                index += 1;
                continue;
            }
            if skip_table {
                index += 1;
                continue;
            }
        }
        if skip_table {
            index += 1;
            continue;
        }
        if in_skills && trimmed.starts_with("disabled") {
            let rest = trimmed.trim_start_matches("disabled").trim_start();
            if rest.starts_with('=') {
                if !trimmed.contains(']') {
                    skip_array = true;
                }
                index += 1;
                continue;
            }
        }
        if !skip_table && !(trimmed.starts_with("disabled_mcp_servers") && trimmed.contains('=')) {
            kept.push(line);
        } else if trimmed.starts_with("disabled_mcp_servers") && !trimmed.contains(']') {
            skip_array = true;
        }
        index += 1;
    }
    let mut out = kept.join("\n");
    if text.ends_with('\n') && !out.is_empty() {
        out.push('\n');
    }
    out
}

fn skills_table_is_only_disabled(lines: &[&str]) -> bool {
    let mut saw = false;
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            break;
        }
        if trimmed.starts_with("disabled")
            && trimmed
                .trim_start_matches("disabled")
                .trim_start()
                .starts_with('=')
        {
            saw = true;
            continue;
        }
        return false;
    }
    saw
}

/// Skill names that are off for this project. A missing default row means on.
pub fn disabled_skill_names(conn: &Connection, project_path: &str) -> Result<Vec<String>> {
    let mut disabled = HashSet::new();
    for (name, enabled) in skill_rows(conn, "skill_defaults", None)? {
        let Ok(name) = canonical_skill_name(&name) else {
            continue;
        };
        if enabled {
            disabled.remove(&name);
        } else {
            disabled.insert(name);
        }
    }
    if let Some(path) = project_key_opt(project_path) {
        for (name, enabled) in skill_rows(conn, "skill_project", Some(&path))? {
            let Ok(name) = canonical_skill_name(&name) else {
                continue;
            };
            if enabled {
                disabled.remove(&name);
            } else {
                disabled.insert(name);
            }
        }
    }
    let mut names: Vec<_> = disabled.into_iter().collect();
    names.sort();
    Ok(names)
}

/// URL for browser sign-in. Empty when the server is not a saved HTTP row.
pub fn http_url_for(name: &str) -> Result<Option<String>> {
    let dir = crate::state::app_data_dir();
    if dir.as_os_str().is_empty() {
        return Ok(None);
    }
    let conn = super::schema::open(&dir)?;
    ensure_imported(&conn)?;
    saved_http_url(&conn, name)
}

pub fn saved_http_url(conn: &Connection, name: &str) -> Result<Option<String>> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT transport, url FROM mcp_servers WHERE name = ?1",
            [name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(row.and_then(|(transport, url)| {
        let url = url.trim().to_string();
        (transport == "http" && !url.is_empty()).then_some(url)
    }))
}

fn apply_import(conn: &Connection, plan: &ImportPlan) -> Result<()> {
    for server in &plan.servers {
        conn.execute(
            "INSERT INTO mcp_servers
             (name, transport, url, command, args_json, headers_json, env_json, template, default_enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '', ?8, ?9)",
            params![
                server.name,
                server.transport,
                server.url,
                server.command,
                serde_json::to_string(&server.args).unwrap_or_else(|_| "[]".into()),
                pairs_json(&server.headers),
                pairs_json(&server.env),
                server.default_enabled as i64,
                now_iso(),
            ],
        )?;
    }
    for name in &plan.disabled_skills {
        conn.execute(
            "INSERT INTO skill_defaults (name, enabled) VALUES (?1, 0)
             ON CONFLICT(name) DO UPDATE SET enabled = 0",
            [name],
        )?;
    }
    Ok(())
}

struct ImportPlan {
    servers: Vec<ImportServer>,
    disabled_skills: Vec<String>,
}

struct ImportServer {
    name: String,
    transport: String,
    url: String,
    command: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    default_enabled: bool,
}

fn parse_home_configs(files: &[(&str, &str)]) -> ImportPlan {
    let mut disabled = Vec::new();
    let mut disabled_skills = Vec::new();
    let mut drafts = Vec::new();
    let mut seen = HashSet::new();
    for (path, text) in files {
        let rows = if path.ends_with(".toml") {
            let (rows, off, skills) = parse_toml(text);
            disabled.extend(off);
            for name in skills {
                let Ok(name) = canonical_skill_name(&name) else {
                    continue;
                };
                if !disabled_skills.iter().any(|row| row == &name) {
                    disabled_skills.push(name);
                }
            }
            rows
        } else {
            parse_json(text)
        };
        for row in rows {
            if !seen.insert(row.name.clone()) {
                continue;
            }
            drafts.push(row);
        }
    }
    let mut servers = Vec::new();
    for mut row in drafts {
        if disabled.iter().any(|name| name == &row.name) {
            row.enabled = false;
        }
        if !mcp_name_ok(&row.name) {
            continue;
        }
        let url = row.url.trim().to_string();
        let command = row.command.trim().to_string();
        let http = !url.is_empty();
        if http {
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                continue;
            }
            servers.push(ImportServer {
                name: row.name,
                transport: "http".into(),
                url,
                command: String::new(),
                args: Vec::new(),
                env: row.env,
                headers: row.headers,
                default_enabled: row.enabled,
            });
        } else if !command.is_empty() {
            servers.push(ImportServer {
                name: row.name,
                transport: "stdio".into(),
                url: String::new(),
                command,
                args: row.args,
                env: row.env,
                headers: row.headers,
                default_enabled: row.enabled,
            });
        }
    }
    ImportPlan {
        servers,
        disabled_skills,
    }
}

fn parse_toml(text: &str) -> (Vec<DraftServer>, Vec<String>, Vec<String>) {
    let mut found: Vec<DraftServer> = Vec::new();
    let mut index: Option<usize> = None;
    let mut env_for: Option<usize> = None;
    let mut headers_for: Option<usize> = None;
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].trim();
        if line.is_empty() || line.starts_with('#') {
            i += 1;
            continue;
        }
        if let Some(header) = toml_mcp_header(line) {
            env_for = None;
            headers_for = None;
            if let Some(name) = header.strip_suffix(".env") {
                env_for = found.iter().position(|server| server.name == name);
                index = None;
                i += 1;
                continue;
            }
            if let Some(name) = header.strip_suffix(".headers") {
                headers_for = found.iter().position(|server| server.name == name);
                index = None;
                i += 1;
                continue;
            }
            if let Some(pos) = found.iter().position(|server| server.name == header) {
                index = Some(pos);
            } else {
                found.push(empty_draft(header));
                index = Some(found.len() - 1);
            }
            i += 1;
            continue;
        }
        if toml_table_header(line) {
            index = None;
            env_for = None;
            headers_for = None;
            i += 1;
            continue;
        }
        if let Some(slot) = env_for {
            if let Some((key, value)) = toml_assign(line) {
                found[slot].env.push((key, value));
            }
            i += 1;
            continue;
        }
        if let Some(slot) = headers_for {
            if let Some((key, value)) = toml_assign(line) {
                found[slot].headers.push((key, value));
            }
            i += 1;
            continue;
        }
        let Some(slot) = index else {
            i += 1;
            continue;
        };
        let Some(key) = line.split('=').next().map(str::trim) else {
            i += 1;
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
            "args" => {
                let mut chunk = line.to_string();
                while !chunk.contains(']') && i + 1 < lines.len() {
                    i += 1;
                    chunk.push('\n');
                    chunk.push_str(lines[i]);
                }
                found[slot].args = string_list(&chunk);
            }
            "env" | "headers" => {
                let mut chunk = line
                    .split_once('=')
                    .map(|(_, value)| value.to_string())
                    .unwrap_or_default();
                while !inline_closed(&chunk) && i + 1 < lines.len() {
                    i += 1;
                    chunk.push('\n');
                    chunk.push_str(lines[i]);
                }
                let pairs = inline_pairs(&chunk);
                if key == "env" {
                    found[slot].env.extend(pairs);
                } else {
                    found[slot].headers.extend(pairs);
                }
            }
            _ => {}
        }
        i += 1;
    }
    (
        found,
        string_list_key(text, "disabled_mcp_servers"),
        skills_disabled(text),
    )
}

fn parse_json(text: &str) -> Vec<DraftServer> {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(map) = value
        .get("mcpServers")
        .or_else(|| value.get("servers"))
        .or_else(|| value.get("mcp").and_then(|mcp| mcp.get("servers")))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, entry) in map {
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let url = entry
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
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
                    .filter_map(|value| value.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let enabled = entry
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        out.push(DraftServer {
            name: name.to_string(),
            url,
            command,
            args,
            env: json_object_pairs(entry.get("env")),
            headers: json_object_pairs(entry.get("headers")),
            enabled,
        });
    }
    out
}

fn empty_draft(name: String) -> DraftServer {
    DraftServer {
        name,
        url: String::new(),
        command: String::new(),
        args: Vec::new(),
        env: Vec::new(),
        headers: Vec::new(),
        enabled: true,
    }
}

fn toml_mcp_header(line: &str) -> Option<String> {
    let rest = line.strip_prefix('[')?.strip_suffix(']')?.trim();
    let rest = rest.strip_prefix("mcp_servers.")?.trim();
    if let Some(quoted) = rest.strip_prefix('"') {
        let (name, after) = quoted.split_once('"')?;
        let name = name.trim();
        if name.is_empty() {
            return None;
        }
        let after = after.trim().trim_start_matches('.');
        if after.is_empty() {
            return Some(name.to_string());
        }
        if after == "env" {
            return Some(format!("{name}.env"));
        }
        if after == "headers" {
            return Some(format!("{name}.headers"));
        }
        return None;
    }
    let name = rest.split('.').next()?.trim();
    if name.is_empty() {
        return None;
    }
    if rest == format!("{name}.env") {
        return Some(format!("{name}.env"));
    }
    if rest == format!("{name}.headers") {
        return Some(format!("{name}.headers"));
    }
    if rest.contains('.') {
        return None;
    }
    Some(name.to_string())
}

fn toml_table_header(line: &str) -> bool {
    line.starts_with('[') && line.ends_with(']')
}

fn toml_assign(line: &str) -> Option<(String, String)> {
    let (key, value) = line.split_once('=')?;
    let key = strip_quotes(key.trim());
    if key.is_empty() {
        return None;
    }
    let value = strip_quotes(value.trim());
    if value.is_empty() {
        return None;
    }
    Some((key, value))
}

/// True when `text` has no open `{` outside quotes. A value with no brace is closed.
fn inline_closed(text: &str) -> bool {
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    for ch in text.chars() {
        if let Some(current) = quote {
            if ch == current {
                quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => quote = Some(ch),
            '{' => depth += 1,
            '}' => depth -= 1,
            _ => {}
        }
    }
    depth <= 0
}

fn inline_pairs(text: &str) -> Vec<(String, String)> {
    let Some(start) = text.find('{') else {
        return Vec::new();
    };
    let rest = &text[start + 1..];
    let end = rest.rfind('}').unwrap_or(rest.len());
    let chars: Vec<char> = rest[..end].chars().collect();
    let mut pairs = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && (chars[i].is_whitespace() || chars[i] == ',') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let key = read_toml_token(&chars, &mut i);
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() || chars[i] != '=' {
            break;
        }
        i += 1;
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        let value = read_toml_token(&chars, &mut i);
        if !key.is_empty() && !value.is_empty() {
            pairs.push((key, value));
        }
    }
    pairs
}

fn read_toml_token(chars: &[char], i: &mut usize) -> String {
    if *i >= chars.len() {
        return String::new();
    }
    if chars[*i] == '"' || chars[*i] == '\'' {
        let quote = chars[*i];
        *i += 1;
        let from = *i;
        while *i < chars.len() && chars[*i] != quote {
            *i += 1;
        }
        let text: String = chars[from..*i].iter().collect();
        if *i < chars.len() {
            *i += 1;
        }
        return text;
    }
    let from = *i;
    while *i < chars.len() && chars[*i] != ',' && chars[*i] != '=' && !chars[*i].is_whitespace() {
        *i += 1;
    }
    chars[from..*i].iter().collect()
}

fn toml_bool(line: &str) -> Option<bool> {
    match line.split('=').nth(1)?.trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn skills_disabled(text: &str) -> Vec<String> {
    let Some(start) = text.find("[skills]") else {
        return Vec::new();
    };
    let rest = &text[start + "[skills]".len()..];
    let end = rest.find("\n[").unwrap_or(rest.len());
    string_list_key(&rest[..end], "disabled")
}

fn string_list_key(text: &str, key: &str) -> Vec<String> {
    let Some(pos) = find_key(text, key) else {
        return Vec::new();
    };
    let rest = &text[pos + key.len()..];
    let Some(eq) = rest.find('=') else {
        return Vec::new();
    };
    if !rest[..eq].trim().is_empty() {
        return Vec::new();
    }
    string_list(&rest[eq + 1..])
}

fn find_key(text: &str, key: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut start = 0;
    while let Some(pos) = text[start..].find(key) {
        let abs = start + pos;
        let before_ok = abs == 0 || !is_key_char(bytes[abs - 1]);
        let after = abs + key.len();
        let after_ok = after >= bytes.len() || !is_key_char(bytes[after]);
        if before_ok && after_ok {
            return Some(abs);
        }
        start = abs + key.len();
    }
    None
}

fn is_key_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn string_list(text: &str) -> Vec<String> {
    let Some(start) = text.find('[') else {
        return Vec::new();
    };
    let rest = &text[start + 1..];
    let end = rest.find(']').unwrap_or(rest.len());
    let mut names = Vec::new();
    let chars: Vec<char> = rest[..end].chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && (chars[i].is_whitespace() || chars[i] == ',') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        if chars[i] == '"' || chars[i] == '\'' {
            let quote = chars[i];
            i += 1;
            let from = i;
            while i < chars.len() && chars[i] != quote {
                i += 1;
            }
            let name: String = chars[from..i].iter().collect();
            if !name.trim().is_empty() {
                names.push(name.trim().to_string());
            }
            if i < chars.len() {
                i += 1;
            }
            continue;
        }
        let from = i;
        while i < chars.len() && chars[i] != ',' {
            i += 1;
        }
        let name: String = chars[from..i].iter().collect();
        let name = name.trim();
        if !name.is_empty() && name != "args" && !name.contains('=') {
            names.push(name.to_string());
        }
    }
    names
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

fn json_object_pairs(value: Option<&Value>) -> Vec<(String, String)> {
    let Some(map) = value.and_then(Value::as_object) else {
        return Vec::new();
    };
    map.iter()
        .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
        .collect()
}

fn pairs_json(pairs: &[(String, String)]) -> String {
    let map: Map<String, Value> = pairs
        .iter()
        .map(|(key, value)| (key.clone(), Value::String(value.clone())))
        .collect();
    Value::Object(map).to_string()
}

fn json_pairs(text: &str) -> Vec<(String, String)> {
    let Ok(Value::Object(map)) = serde_json::from_str(text) else {
        return Vec::new();
    };
    map.into_iter()
        .filter_map(|(key, value)| value.as_str().map(|text| (key, text.to_string())))
        .collect()
}

fn json_strings(text: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(text).unwrap_or_default()
}

fn read_home_configs() -> Vec<(String, String)> {
    let mut out = Vec::new();
    for path in [".grok/config.toml", ".cursor/mcp.json", ".claude.json"] {
        if let Ok(text) = crate::workspace::mcp::read_user_mcp(path) {
            out.push((path.to_string(), text));
        }
    }
    out
}

fn validate_server(
    name: &str,
    transport: &str,
    url: &str,
    command: &str,
) -> Result<(String, String, String, String)> {
    let name = checked_name(name)?;
    match transport.trim() {
        "http" => {
            let url = url.trim();
            if url.is_empty() {
                return Err(Error::Other("HTTP MCP server needs a URL".into()));
            }
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err(Error::Other(
                    "HTTP MCP URL must start with http:// or https://".into(),
                ));
            }
            Ok((name, "http".into(), url.to_string(), String::new()))
        }
        "stdio" => {
            let command = command.trim();
            if command.is_empty() {
                return Err(Error::Other("local MCP server needs a command".into()));
            }
            Ok((name, "stdio".into(), String::new(), command.to_string()))
        }
        _ => Err(Error::Other("MCP transport must be http or stdio".into())),
    }
}

fn checked_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::Other("MCP server name is empty".into()));
    }
    if !mcp_name_ok(name) {
        return Err(Error::Other(
            "MCP server name must start with a letter and use only letters, digits, _ or -".into(),
        ));
    }
    Ok(name.to_string())
}

fn require_known_name(conn: &Connection, name: &str) -> Result<String> {
    let name = checked_name(name)?;
    if !name_exists(conn, &name)? {
        return Err(Error::Other(format!("no MCP server named {name}")));
    }
    Ok(name)
}

fn name_exists(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn
        .query_row("SELECT 1 FROM mcp_servers WHERE name = ?1", [name], |_| {
            Ok(())
        })
        .optional()?
        .is_some())
}

fn require_project(path: &str) -> Result<String> {
    let path = path.trim();
    if path.is_empty() {
        return Err(Error::Other("project path is empty".into()));
    }
    Ok(path_key(path))
}

fn project_key_opt(path: &str) -> Option<String> {
    let path = path.trim();
    if path.is_empty() {
        None
    } else {
        Some(path_key(path))
    }
}

fn project_flag(conn: &Connection, table: &str, path: &str, name: &str) -> Result<Option<bool>> {
    let sql = format!("SELECT enabled FROM {table} WHERE project_path = ?1 AND name = ?2");
    let value: Option<i64> = conn
        .query_row(&sql, params![path, name], |row| row.get(0))
        .optional()?;
    Ok(value.map(|flag| flag != 0))
}

fn write_project_flag(
    conn: &Connection,
    table: &str,
    path: &str,
    name: &str,
    mode: &str,
) -> Result<()> {
    match mode.trim() {
        "default" => {
            let sql = format!("DELETE FROM {table} WHERE project_path = ?1 AND name = ?2");
            conn.execute(&sql, params![path, name])?;
            Ok(())
        }
        "on" | "off" => {
            let enabled = mode.trim() == "on";
            let sql = format!(
                "INSERT INTO {table} (project_path, name, enabled) VALUES (?1, ?2, ?3)
                 ON CONFLICT(project_path, name) DO UPDATE SET enabled = excluded.enabled"
            );
            conn.execute(&sql, params![path, name, enabled as i64])?;
            Ok(())
        }
        _ => Err(Error::Other(
            "enablement must be default, on, or off".into(),
        )),
    }
}

fn canonical_skill_name(name: &str) -> Result<String> {
    let name = twanagent_service::capabilities::normalize_skill_name(name);
    if name.is_empty()
        || !name
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
    {
        return Err(Error::Other("invalid skill name".into()));
    }
    Ok(name)
}

fn skill_rows(
    conn: &Connection,
    table: &str,
    project: Option<&str>,
) -> Result<Vec<(String, bool)>> {
    let mut out = Vec::new();
    if let Some(path) = project {
        let sql =
            format!("SELECT name, enabled FROM {table} WHERE project_path = ?1 ORDER BY rowid ASC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([path], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
        })?;
        for row in rows {
            out.push(row?);
        }
    } else {
        let sql = format!("SELECT name, enabled FROM {table} ORDER BY rowid ASC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
        })?;
        for row in rows {
            out.push(row?);
        }
    }
    Ok(out)
}

/// Exact stored name wins. Otherwise the first row that normalizes to `name`.
fn folded_skill_flag(rows: &[(String, bool)], name: &str) -> Option<bool> {
    let mut folded = None;
    for (stored, enabled) in rows {
        if stored == name {
            return Some(*enabled);
        }
        if canonical_skill_name(stored).ok().as_deref() == Some(name) {
            folded.get_or_insert(*enabled);
        }
    }
    folded
}

fn auth_names() -> HashSet<String> {
    crate::workspace::mcp::mcp_auth_names()
        .unwrap_or_default()
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::open;
    use tempfile::tempdir;

    const GROK: &str = r#"
disabled_mcp_servers = [
  "railway",
]

[skills]
disabled = ["writing-plans"]

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"

[mcp_servers.local]
command = "npx"
args = ["-y", "srv"]
enabled = false

[mcp_servers.local.env]
TOKEN = "secret-token"

[mcp_servers."../x"]
command = "bad"
"#;

    const CURSOR: &str = r#"{"mcpServers":{"linear":{"url":"https://example.invalid/later"},"railway":{"url":"https://mcp.railway.com/mcp"},"github":{"command":"gh","args":["mcp"],"env":{"GH_TOKEN":"secret-token"},"headers":{"Authorization":"Bearer secret-token"}}}}"#;

    const CLAUDE: &str =
        r#"{"mcpServers":{"notion":{"url":"https://mcp.notion.com/mcp","enabled":false}}}"#;

    fn sample_files() -> Vec<(&'static str, &'static str)> {
        vec![
            (".grok/config.toml", GROK),
            (".cursor/mcp.json", CURSOR),
            (".claude.json", CLAUDE),
        ]
    }

    #[test]
    fn import_keeps_the_first_name_and_disabled_flags() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        assert!(import_once(&conn, &sample_files()).unwrap());
        let rows = list_mcp(&conn, "").unwrap();
        let mut names: Vec<_> = rows.iter().map(|row| row.name.clone()).collect::<Vec<_>>();
        names.sort();
        assert_eq!(
            names,
            vec!["github", "linear", "local", "notion", "railway"]
        );
        let linear = rows.iter().find(|row| row.name == "linear").unwrap();
        assert_eq!(linear.url, "https://mcp.linear.app/mcp");
        assert!(linear.default_enabled);
        let local = rows.iter().find(|row| row.name == "local").unwrap();
        assert!(!local.default_enabled);
        assert_eq!(local.command, "npx");
        let railway = rows.iter().find(|row| row.name == "railway").unwrap();
        assert!(!railway.default_enabled);
        let notion = rows.iter().find(|row| row.name == "notion").unwrap();
        assert!(!notion.default_enabled);
        let listed = serde_json::to_string(&rows).unwrap();
        assert!(!listed.contains("secret-token"));
        let runtime = runtime_mcp(&conn, "").unwrap();
        let local_run = runtime.iter().find(|row| row.name == "local").unwrap();
        assert_eq!(local_run.env, vec![("TOKEN".into(), "secret-token".into())]);
        let github = runtime.iter().find(|row| row.name == "github").unwrap();
        assert!(github
            .headers
            .iter()
            .any(|(_, value)| value.contains("secret-token")));
        assert_eq!(
            disabled_skill_names(&conn, "").unwrap(),
            vec!["writing-plans".to_string()]
        );
    }

    #[test]
    fn import_runs_once_so_a_deleted_server_stays_gone() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        import_once(&conn, &sample_files()).unwrap();
        conn.execute("DELETE FROM mcp_servers WHERE name = 'linear'", [])
            .unwrap();
        let second = [(
            ".grok/config.toml",
            "[mcp_servers.brandnew]\nurl = \"https://example.com/new\"\n",
        )];
        assert!(!import_once(&conn, &second).unwrap());
        let names: Vec<_> = list_mcp(&conn, "")
            .unwrap()
            .into_iter()
            .map(|row| row.name)
            .collect();
        assert!(!names.iter().any(|name| name == "linear"));
        assert!(!names.iter().any(|name| name == "brandnew"));
    }

    fn grok_home_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|err| err.into_inner())
    }

    #[test]
    fn remove_drops_overrides_and_saved_auth() {
        let _lock = grok_home_lock();
        let data = tempdir().unwrap();
        let home = tempdir().unwrap();
        let prev = std::env::var_os("GROK_HOME");
        unsafe { std::env::set_var("GROK_HOME", home.path()) };
        std::fs::write(
            home.path().join("mcp_credentials.json"),
            r#"{"catalogsrv:https://x":{"token_response":{"access_token":"secret-token"}}}"#,
        )
        .unwrap();
        let conn = open(data.path()).unwrap();
        add_mcp(
            &conn,
            draft("catalogsrv", "http", "https://example.com/mcp", ""),
        )
        .unwrap();
        set_mcp_project(&conn, "/Work/App", "catalogsrv", "off").unwrap();
        remove_mcp(&conn, "catalogsrv").unwrap();
        assert!(list_mcp(&conn, "/Work/App").unwrap().is_empty());
        let raw = std::fs::read_to_string(home.path().join("mcp_credentials.json")).unwrap();
        assert!(!raw.contains("secret-token"));
        assert!(!raw.contains("catalogsrv"));
        match prev {
            Some(value) => unsafe { std::env::set_var("GROK_HOME", value) },
            None => unsafe { std::env::remove_var("GROK_HOME") },
        }
    }

    #[test]
    fn project_override_wins_and_survives_a_new_default() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        add_mcp(
            &conn,
            draft("linear", "http", "https://mcp.linear.app/mcp", ""),
        )
        .unwrap();
        add_mcp(&conn, draft("local", "stdio", "", "npx")).unwrap();
        set_mcp_default(&conn, "local", false).unwrap();
        set_mcp_project(&conn, "/Work/App", "linear", "off").unwrap();
        set_mcp_project(&conn, "/Work/App", "local", "on").unwrap();
        set_mcp_default(&conn, "linear", false).unwrap();
        set_mcp_default(&conn, "local", true).unwrap();
        let rows = list_mcp(&conn, "/work/app").unwrap();
        let linear = rows.iter().find(|row| row.name == "linear").unwrap();
        assert!(!linear.default_enabled);
        assert_eq!(linear.project_enabled, Some(false));
        assert!(!effective_enabled(
            linear.default_enabled,
            linear.project_enabled
        ));
        let local = rows.iter().find(|row| row.name == "local").unwrap();
        assert!(local.default_enabled);
        assert_eq!(local.project_enabled, Some(true));
        assert!(local.enabled);
        set_mcp_project(&conn, "/Work/App", "linear", "default").unwrap();
        let rows = list_mcp(&conn, "/Work/App").unwrap();
        let linear = rows.iter().find(|row| row.name == "linear").unwrap();
        assert!(linear.project_enabled.is_none());
        assert!(!linear.enabled);
        let other = list_mcp(&conn, "/Work/Other").unwrap();
        assert!(
            other
                .iter()
                .find(|row| row.name == "local")
                .unwrap()
                .enabled
        );
    }

    #[test]
    fn skill_override_uses_the_same_rule() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        conn.execute(
            "INSERT INTO skill_defaults (name, enabled) VALUES ('writing-plans', 0)",
            [],
        )
        .unwrap();
        assert_eq!(
            disabled_skill_names(&conn, "/Work/App").unwrap(),
            vec!["writing-plans".to_string()]
        );
        set_skill_project(&conn, "/Work/App", "writing-plans", "on").unwrap();
        assert!(disabled_skill_names(&conn, "/Work/App").unwrap().is_empty());
        set_skill_project(&conn, "/Work/App", "commit", "off").unwrap();
        assert_eq!(
            disabled_skill_names(&conn, "/Work/App").unwrap(),
            vec!["commit".to_string()]
        );
        let states = skill_states(
            &conn,
            "/Work/App",
            &["writing-plans".into(), "commit".into(), "new".into()],
        )
        .unwrap();
        assert!(
            states
                .iter()
                .find(|row| row.name == "writing-plans")
                .unwrap()
                .enabled
        );
        assert!(
            !states
                .iter()
                .find(|row| row.name == "commit")
                .unwrap()
                .enabled
        );
        assert!(states.iter().find(|row| row.name == "new").unwrap().enabled);
        assert!(states
            .iter()
            .find(|row| row.name == "new")
            .unwrap()
            .project_enabled
            .is_none());
    }

    #[test]
    fn import_keeps_inline_env_headers_and_closes_other_tables() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        let toml = r#"
[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
env = { API_KEY = "inline-key", "OTHER_KEY" = "other-value" }
headers = { "Authorization" = "Bearer inline-token" }

[mcp_servers.tool]
command = "npx"
args = ["-y", "srv"]
env = { TOKEN = "line-1",
  "QUOTED" = "line-2" }

[skills]
disabled = ["Writing Plans"]

[cli]
url = "https://evil.example/nope"
enabled = false
command = "stolen"
"#;
        import_once(&conn, &[(".grok/config.toml", toml)]).unwrap();
        let runtime = runtime_mcp(&conn, "").unwrap();
        let linear = runtime.iter().find(|row| row.name == "linear").unwrap();
        assert_eq!(linear.url, "https://mcp.linear.app/mcp");
        assert!(linear.enabled);
        assert!(linear.command.is_empty());
        assert_eq!(linear.env.len(), 2);
        assert!(linear
            .env
            .iter()
            .any(|(key, value)| key == "API_KEY" && value == "inline-key"));
        assert!(linear
            .env
            .iter()
            .any(|(key, value)| key == "OTHER_KEY" && value == "other-value"));
        assert_eq!(
            linear.headers,
            vec![("Authorization".into(), "Bearer inline-token".into())]
        );
        let tool = runtime.iter().find(|row| row.name == "tool").unwrap();
        assert_eq!(tool.command, "npx");
        assert_eq!(tool.env.len(), 2);
        assert!(tool
            .env
            .iter()
            .any(|(key, value)| key == "TOKEN" && value == "line-1"));
        assert!(tool
            .env
            .iter()
            .any(|(key, value)| key == "QUOTED" && value == "line-2"));
        assert!(runtime
            .iter()
            .all(|row| row.url != "https://evil.example/nope"));
        assert!(runtime.iter().all(|row| row.command != "stolen"));
        assert_eq!(
            disabled_skill_names(&conn, "").unwrap(),
            vec!["writing-plans".to_string()]
        );
    }

    #[test]
    fn remove_missing_server_keeps_project_overrides() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        add_mcp(
            &conn,
            draft("catalogsrv", "http", "https://example.com/mcp", ""),
        )
        .unwrap();
        set_mcp_project(&conn, "/Work/App", "catalogsrv", "off").unwrap();
        conn.execute("DELETE FROM mcp_servers WHERE name = 'catalogsrv'", [])
            .unwrap();
        assert!(remove_mcp(&conn, "catalogsrv").is_err());
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM mcp_project WHERE name = 'catalogsrv'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 1);
    }

    #[cfg(unix)]
    #[test]
    fn remove_keeps_the_server_when_auth_cannot_be_cleared() {
        use std::os::unix::fs::PermissionsExt;
        let _lock = grok_home_lock();
        let data = tempdir().unwrap();
        let home = tempdir().unwrap();
        let prev = std::env::var_os("GROK_HOME");
        unsafe { std::env::set_var("GROK_HOME", home.path()) };
        std::fs::write(
            home.path().join("mcp_credentials.json"),
            r#"{"catalogsrv:https://x":{"access_token":"secret-token"}}"#,
        )
        .unwrap();
        let conn = open(data.path()).unwrap();
        add_mcp(
            &conn,
            draft("catalogsrv", "http", "https://example.com/mcp", ""),
        )
        .unwrap();
        set_mcp_project(&conn, "/Work/App", "catalogsrv", "off").unwrap();
        let creds = home.path().join("mcp_credentials.json");
        let mut locked = std::fs::metadata(&creds).unwrap().permissions();
        locked.set_mode(0o400);
        std::fs::set_permissions(&creds, locked).unwrap();
        let failed = remove_mcp(&conn, "catalogsrv");
        let mut open_perms = std::fs::metadata(&creds).unwrap().permissions();
        open_perms.set_mode(0o600);
        std::fs::set_permissions(&creds, open_perms).unwrap();
        match prev {
            Some(value) => unsafe { std::env::set_var("GROK_HOME", value) },
            None => unsafe { std::env::remove_var("GROK_HOME") },
        }
        assert!(failed.is_err());
        assert_eq!(list_mcp(&conn, "/Work/App").unwrap().len(), 1);
        let raw = std::fs::read_to_string(home.path().join("mcp_credentials.json")).unwrap();
        assert!(raw.contains("secret-token"));
    }

    #[test]
    fn skill_override_stores_the_normalized_frontmatter_name() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        conn.execute(
            "INSERT INTO skill_defaults (name, enabled) VALUES ('Writing Plans', 0)",
            [],
        )
        .unwrap();
        assert_eq!(
            disabled_skill_names(&conn, "").unwrap(),
            vec!["writing-plans".to_string()]
        );
        let states = skill_states(&conn, "/Work/App", &["writing-plans".into()]).unwrap();
        assert!(!states[0].enabled);
        assert_eq!(states[0].name, "writing-plans");
        set_skill_project(&conn, "/Work/App", "Writing Plans", "on").unwrap();
        assert!(disabled_skill_names(&conn, "/Work/App").unwrap().is_empty());
        let states = skill_states(&conn, "/Work/App", &["writing-plans".into()]).unwrap();
        assert!(states[0].enabled);
    }

    #[test]
    fn add_rejects_bad_input_and_duplicates() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        assert!(add_mcp(&conn, draft("", "http", "https://x", "")).is_err());
        assert!(add_mcp(&conn, draft("1bad", "http", "https://x", "")).is_err());
        assert!(add_mcp(&conn, draft("../x", "http", "https://x", "")).is_err());
        assert!(add_mcp(&conn, draft("linear", "http", "  ", "")).is_err());
        assert!(add_mcp(&conn, draft("local", "stdio", "", "  ")).is_err());
        add_mcp(
            &conn,
            draft("linear", "http", "https://mcp.linear.app/mcp", ""),
        )
        .unwrap();
        assert!(add_mcp(
            &conn,
            draft("linear", "http", "https://mcp.linear.app/mcp", "")
        )
        .is_err());
        assert_eq!(list_mcp(&conn, "").unwrap().len(), 1);
    }

    #[test]
    fn exported_config_uses_the_catalog_and_keeps_other_tables() {
        let data = tempdir().unwrap();
        let conn = open(data.path()).unwrap();
        add_mcp(
            &conn,
            draft("linear", "http", "https://mcp.linear.app/mcp", ""),
        )
        .unwrap();
        add_mcp(&conn, draft("local", "stdio", "", "npx")).unwrap();
        set_mcp_default(&conn, "local", false).unwrap();
        conn.execute(
            "INSERT INTO skill_defaults (name, enabled) VALUES ('writing-plans', 0)",
            [],
        )
        .unwrap();
        let existing = "disabled_mcp_servers = [\"old\"]\n\n[cli]\nauto_update = true\n\n[mcp_servers.old]\nurl = \"https://old.example\"\n\n[skills]\ndisabled = [\"stale\"]\nextra = \"keep\"\n";
        let text = grok_config_from_catalog(&conn, existing).unwrap();
        assert!(text.contains("https://mcp.linear.app/mcp"));
        assert!(text.contains("command = \"npx\""));
        assert!(text.contains("\"local\""));
        assert!(text.contains("writing-plans"));
        assert!(text.contains("auto_update = true"));
        assert!(text.contains("extra = \"keep\""));
        assert!(!text.contains("old.example"));
        assert!(!text.contains("stale"));
        assert_eq!(
            project_enabled_skills(&conn, "").unwrap(),
            Vec::<String>::new()
        );
        set_skill_project(&conn, "/Work/App", "writing-plans", "on").unwrap();
        assert_eq!(
            project_enabled_skills(&conn, "/Work/App").unwrap(),
            vec!["writing-plans".to_string()]
        );
    }

    fn draft(name: &str, transport: &str, url: &str, command: &str) -> McpDraft {
        McpDraft {
            name: name.into(),
            transport: transport.into(),
            url: url.into(),
            command: command.into(),
            args: Vec::new(),
            template: String::new(),
        }
    }
}
