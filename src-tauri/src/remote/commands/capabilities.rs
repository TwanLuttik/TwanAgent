use tauri::State;

use super::super::config::{self, Machine};
use super::super::platform;
use super::super::winproj::Host as WinHost;
use super::ServerWork;
use crate::error::{Error, Result};
use crate::state::AppState;

#[derive(Debug, Clone, serde::Serialize)]
pub struct RemoteSkillFile {
    pub path: String,
    pub read_path: String,
    pub origin: String,
    pub contents: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct RemoteCapabilities {
    pub mcp: Vec<String>,
    pub auth: Vec<String>,
    pub skills: Vec<super::RemoteSkillFile>,
}

/// The paired TwanAgent server for this workspace, when the project lives on one.
#[tauri::command(rename_all = "snake_case")]
pub fn workspace_server_id(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Option<String>> {
    let root = state.require_workspace(&workspace)?;
    let Some(project) = super::super::project_for_workspace(&state, &root)? else {
        return Ok(None);
    };
    let conn = super::open_db(&state)?;
    let machine = config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    Ok(
        super::super::agent_server::server_by_host(&conn, &machine.host, machine.port)?
            .map(|server| server.id),
    )
}

/// MCP and skills for the machine that owns this workspace. Local projects return nothing.
#[tauri::command(rename_all = "snake_case")]
pub async fn workspace_capabilities(
    state: State<'_, AppState>,
    workspace: String,
) -> Result<Option<super::RemoteCapabilities>> {
    let root = state.require_workspace(&workspace)?;
    let Some(project) = super::super::project_for_workspace(&state, &root)? else {
        return Ok(None);
    };
    let conn = super::open_db(&state)?;
    let machine = config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let work = super::server_work(&state);
    crate::state::run_blocking(move || Ok(Some(read_capabilities(&work, &machine)?))).await
}

/// MCP configs, signed-in names, and skills that live on this server. Not this Mac.
#[tauri::command(rename_all = "snake_case")]
pub async fn server_capabilities(
    state: State<'_, AppState>,
    id: String,
) -> Result<super::RemoteCapabilities> {
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let conn = super::work_db(&work)?;
        let server = super::servers::agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        read_capabilities(&work, &machine)
    })
    .await
}

fn read_capabilities(work: &ServerWork, machine: &Machine) -> Result<super::RemoteCapabilities> {
    let script = capabilities_command();
    let stdout = super::either_exec(work, machine, &script, 30, |session, host| {
        WinHost::new(session, host).capabilities()
    })?;
    let parsed: serde_json::Value =
        serde_json::from_str(stdout.trim()).map_err(|err| Error::Other(err.to_string()))?;
    let mcp = parsed
        .get("mcp")
        .and_then(|value| value.as_object())
        .map(|map| {
            [".grok/config.toml", ".cursor/mcp.json", ".claude.json"]
                .into_iter()
                .filter_map(|rel| {
                    map.get(rel)
                        .and_then(|value| value.as_str())
                        .map(|text| format!("{rel}\n{text}"))
                })
                .collect()
        })
        .unwrap_or_default();
    let auth = parsed
        .get("auth")
        .and_then(|value| value.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let skills = parsed
        .get("skills")
        .and_then(|value| value.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some(super::RemoteSkillFile {
                        path: row.get("path")?.as_str()?.to_string(),
                        read_path: row.get("read_path")?.as_str()?.to_string(),
                        origin: row.get("origin")?.as_str()?.to_string(),
                        contents: row.get("contents")?.as_str()?.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(super::RemoteCapabilities { mcp, auth, skills })
}

/// Replace `~/.grok/config.toml` on the machine that owns this workspace.
/// Credentials and skills are left alone. Local projects have nothing to write.
#[tauri::command(rename_all = "snake_case")]
pub async fn write_workspace_grok_config(
    state: State<'_, AppState>,
    workspace: String,
    contents: String,
) -> Result<()> {
    let root = state.require_workspace(&workspace)?;
    let Some(project) = super::super::project_for_workspace(&state, &root)? else {
        return Err(Error::Other(
            "this project is not on a paired machine".into(),
        ));
    };
    let conn = super::open_db(&state)?;
    let machine = config::machine_by_id(&conn, &project.machine_id)?
        .ok_or_else(|| Error::NotFound("machine not found".into()))?;
    let work = super::server_work(&state);
    crate::state::run_blocking(move || {
        let script = grok_config_copy_command(&contents)?;
        let _ = super::either_exec(&work, &machine, &script, 60, |session, host| {
            WinHost::new(session, host).write_capabilities(serde_json::json!({"mcp": {".grok/config.toml": contents}}))?;
            Ok(String::new())
        })?;
        Ok(())
    })
    .await
}

/// Copy this Mac's MCP configs, skills, and the browser sign-in for one server. The browser stays here.
#[tauri::command(rename_all = "snake_case")]
pub async fn sync_server_capabilities(
    state: State<'_, AppState>,
    id: String,
    mcp_name: Option<String>,
    replace_configs: Option<bool>,
) -> Result<super::RemoteCapabilities> {
    let work = super::server_work(&state);
    let signed = mcp_name.unwrap_or_default();
    let replace = replace_configs.unwrap_or(true);
    let data_dir = work.data_dir.clone();
    crate::state::run_blocking(move || {
        if !signed.trim().is_empty() {
            crate::workspace::mcp_oauth::mcp_sign_in(signed.trim())?;
        }
        let bundle = local_capability_bundle(&data_dir, replace)?;
        let conn = super::work_db(&work)?;
        let server = super::servers::agent_server_by_id(&conn, &id)?;
        let machine = super::machine_for_server(&work, &server)?;
        let session = super::session_on(&work, &machine)?;
        platform::either(
            session.as_ref(),
            || super::require_exec(&work, &machine, &capability_copy_script(&bundle)?, 60),
            |_| true,
            |host| {
                WinHost::new(session.as_ref(), host).write_capabilities(windows_bundle(bundle.clone()))?;
                Ok(String::new())
            },
        )?;
        read_capabilities(&work, &machine)
    })
    .await
}

fn local_capability_bundle(
    data_dir: &std::path::Path,
    replace_configs: bool,
) -> Result<serde_json::Value> {
    let home = crate::workspace::paths::home_dir()
        .ok_or_else(|| Error::Other("home folder is unknown".into()))?;
    let creds = std::fs::read_to_string(
        crate::grok_cli::grok_home()
            .unwrap_or_else(|| home.join(".grok"))
            .join("mcp_credentials.json"),
    )
    .unwrap_or_else(|_| "{}".into());
    // Re-auth only refreshes the sign-in. Replacing the grok file would undo a dock toggle.
    if !replace_configs {
        return Ok(serde_json::json!({ "credentials": creds }));
    }
    let mut mcp = serde_json::Map::new();
    let conn = crate::appdb::open(data_dir)?;
    crate::appdb::ensure_imported(&conn)?;
    if crate::appdb::catalog_imported(&conn)? {
        let existing =
            crate::workspace::mcp::read_user_mcp(".grok/config.toml").unwrap_or_default();
        mcp.insert(
            ".grok/config.toml".to_string(),
            serde_json::Value::String(crate::appdb::grok_config_from_catalog(&conn, &existing)?),
        );
        for rel in [".cursor/mcp.json", ".claude.json"] {
            let Ok(text) = crate::workspace::mcp::read_user_mcp(rel) else {
                continue;
            };
            let Some(cleared) = clear_mcp_servers_json(&text) else {
                continue;
            };
            mcp.insert(rel.to_string(), serde_json::Value::String(cleared));
        }
    } else {
        for rel in crate::workspace::mcp::USER_MCP_FILES {
            if let Ok(text) = crate::workspace::mcp::read_user_mcp(rel) {
                mcp.insert((*rel).to_string(), serde_json::Value::String(text));
            }
        }
    }
    let grok = crate::grok_cli::grok_home().unwrap_or_else(|| home.join(".grok"));
    let skills = crate::workspace::skills::collect_skill_files(&home, &grok, None);
    let mut copied = Vec::new();
    for row in skills {
        if !row.home {
            continue;
        }
        let Ok(contents) = crate::workspace::skills::read_user_skill(&row.read_path) else {
            continue;
        };
        copied.push(serde_json::json!({
            "path": row.read_path,
            "contents": contents,
        }));
    }
    Ok(serde_json::json!({
        "mcp": mcp,
        "credentials": creds,
        "skills": copied,
    }))
}

/// Same listing as the old heredoc, but the script rides inside the command.
/// An exec channel closes stdin as the command starts, so `python3 - <<'PY'` exits before any line arrives.
fn capabilities_command() -> String {
    const PROGRAM: &str = r#"import json, os
home = os.path.expanduser("~")
mcp = {}
for rel in (".grok/config.toml", ".cursor/mcp.json", ".claude.json"):
    path = os.path.join(home, rel)
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            mcp[rel] = handle.read()
    except OSError:
        pass
auth = []
cred = os.path.join(home, ".grok", "mcp_credentials.json")
try:
    with open(cred, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if isinstance(raw, dict):
        seen = []
        for key in raw:
            name = str(key).split(":", 1)[0].strip()
            if name and name not in seen:
                seen.append(name)
        auth = seen
except (OSError, ValueError):
    pass
roots = [
    (os.path.join(home, ".grok", "skills"), "user"),
    (os.path.join(home, ".grok", "commands"), "user"),
    (os.path.join(home, ".agents", "skills"), "user"),
    (os.path.join(home, ".claude", "skills"), "claude"),
    (os.path.join(home, ".claude", "commands"), "claude"),
    (os.path.join(home, ".cursor", "skills"), "cursor"),
    (os.path.join(home, ".grok", "bundled", "skills"), "bundled"),
]
skills = []
def add(path, origin):
    rel = os.path.relpath(path, home).replace(os.sep, "/")
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            skills.append({"path": "~/" + rel, "read_path": rel, "origin": origin, "contents": handle.read()})
    except OSError:
        pass
for root, origin in roots:
    if not os.path.isdir(root):
        continue
    if root.endswith("/commands") or root.endswith(os.sep + "commands"):
        for name in sorted(os.listdir(root)):
            if name.lower().endswith(".md") and name.lower() != "readme.md":
                add(os.path.join(root, name), origin)
        continue
    for name in sorted(os.listdir(root)):
        add(os.path.join(root, name, "SKILL.md"), origin)
plugins = os.path.join(home, ".grok", "installed-plugins")
if os.path.isdir(plugins):
    for plugin in sorted(os.listdir(plugins)):
        skill_root = os.path.join(plugins, plugin, "skills")
        if not os.path.isdir(skill_root):
            continue
        for name in sorted(os.listdir(skill_root)):
            add(os.path.join(skill_root, name, "SKILL.md"), "plugin")
print(json.dumps({"mcp": mcp, "auth": auth, "skills": skills}))
"#;
    let encoded = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        PROGRAM.as_bytes(),
    );
    format!(
        "printf %s {} | base64 -d | python3 -",
        super::super::ssh::shell_single_quote(&encoded)
    )
}

fn capability_copy_script(bundle: &serde_json::Value) -> Result<String> {
    let body = serde_json::to_vec(bundle).map_err(|err| Error::Other(err.to_string()))?;
    if body.len() > 8_000_000 {
        return Err(Error::Other("MCP and skills are too large to copy".into()));
    }
    let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, body);
    let program = r#"
import base64, json, os, sys
data = json.loads(base64.b64decode(sys.stdin.read()))
home = os.path.expanduser("~")

def allowed(rel):
    rel = str(rel).replace("\\", "/").strip()
    if not rel or rel.startswith("/") or ".." in rel.split("/"):
        return ""
    return rel

for rel, text in data.get("mcp", {}).items():
    rel = allowed(rel)
    if not rel:
        continue
    path = os.path.join(home, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text if isinstance(text, str) else "")

# A dock toggle sends only the grok config. Writing credentials then would wipe the sign-in.
if "credentials" in data:
    cred = os.path.join(home, ".grok", "mcp_credentials.json")
    os.makedirs(os.path.dirname(cred), exist_ok=True)
    with open(cred, "w", encoding="utf-8") as handle:
        handle.write(data.get("credentials") if isinstance(data.get("credentials"), str) else "{}")
    os.chmod(cred, 0o600)

for row in data.get("skills", []):
    if not isinstance(row, dict):
        continue
    rel = allowed(row.get("path", ""))
    if not rel:
        continue
    path = os.path.join(home, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(row.get("contents") if isinstance(row.get("contents"), str) else "")
print("copied")
"#;
    let program_b64 = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        program.as_bytes(),
    );
    Ok(format!(
        "printf %s {} | base64 -d | python3 -c \"import base64,sys; exec(base64.b64decode('{}'))\"",
        super::super::ssh::shell_single_quote(&encoded),
        program_b64
    ))
}

/// MCP servers live in the catalog, which is written as `config.toml`.
/// Clearing the server maps keeps the rest of a Claude or Cursor file.
fn clear_mcp_servers_json(text: &str) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(text).ok()?;
    let object = value.as_object_mut()?;
    if let Some(map) = object
        .get_mut("mcpServers")
        .and_then(|row| row.as_object_mut())
    {
        map.clear();
    }
    if let Some(map) = object
        .get_mut("servers")
        .and_then(|row| row.as_object_mut())
    {
        map.clear();
    }
    if let Some(mcp) = object.get_mut("mcp").and_then(|row| row.as_object_mut()) {
        if let Some(map) = mcp.get_mut("servers").and_then(|row| row.as_object_mut()) {
            map.clear();
        }
    }
    serde_json::to_string(&value).ok()
}

/// A path or program that only exists on a Unix machine.
fn unix_only(value: &str) -> bool {
    let value = value.trim();
    value.starts_with('/') || value.starts_with("~/") || matches!(value, "sh" | "bash" | "zsh" | "osascript")
}

fn unix_only_line(line: &str) -> bool {
    let Some((key, value)) = line.split_once('=') else { return false };
    matches!(key.trim(), "command" | "args")
        && value.split(['"', '\'']).skip(1).step_by(2).any(unix_only)
}

fn mcp_table(line: &str) -> Option<&str> {
    let inner = line.trim().strip_prefix("[mcp_servers.")?.strip_suffix(']')?;
    Some(inner.strip_suffix(".env").or_else(|| inner.strip_suffix(".headers")).unwrap_or(inner))
}

/// Leave out MCP servers that start a program by a Unix path. They cannot run on Windows.
fn windows_grok_config(text: &str) -> String {
    let mut dropped = std::collections::HashSet::new();
    let mut table = None;
    for line in text.lines() {
        if line.trim_start().starts_with('[') && line.trim_end().ends_with(']') && !line.contains('=') {
            table = mcp_table(line).filter(|_| !line.trim().ends_with(".env]") && !line.trim().ends_with(".headers]"));
        } else if let Some(name) = table.filter(|_| unix_only_line(line)) {
            dropped.insert(name);
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut skip = false;
    for line in text.split_inclusive('\n') {
        if line.trim_start().starts_with('[') && line.trim_end().ends_with(']') && !line.contains('=') {
            skip = mcp_table(line).is_some_and(|name| dropped.contains(name));
        }
        if !skip {
            out.push_str(line);
        }
    }
    out
}

fn windows_json_config(text: &str) -> String {
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) else { return text.into() };
    for key in ["mcpServers", "servers"] {
        if let Some(map) = value.get_mut(key).and_then(|map| map.as_object_mut()) {
            map.retain(|_, server| {
                let args = server["args"].as_array().into_iter().flatten();
                !std::iter::once(&server["command"]).chain(args).filter_map(|v| v.as_str()).any(unix_only)
            });
        }
    }
    value.to_string()
}

fn windows_bundle(mut bundle: serde_json::Value) -> serde_json::Value {
    if let Some(map) = bundle.get_mut("mcp").and_then(|map| map.as_object_mut()) {
        for (rel, body) in map.iter_mut() {
            let text = body.as_str().unwrap_or("");
            *body = if rel.ends_with(".toml") { windows_grok_config(text) } else { windows_json_config(text) }.into();
        }
    }
    bundle
}

/// One home file for a dock toggle. No credentials and no skills, so OAuth stays where it is.
fn grok_config_copy_command(contents: &str) -> Result<String> {
    let bundle = serde_json::json!({
        "mcp": { ".grok/config.toml": contents },
    });
    capability_copy_script(&bundle)
}

#[cfg(test)]
mod tests {
    use super::{clear_mcp_servers_json, grok_config_copy_command};

    #[test]
    fn windows_sync_leaves_out_unix_only_servers() {
        let text = "disabled_mcp_servers = [\n  \"x\",\n]\n\n[mcp_servers.a]\ncommand = \"/opt/bin/a\"\n\n[mcp_servers.a.env]\nK = \"v\"\n\n[mcp_servers.b]\ncommand = \"npx\"\nargs = [\"-y\", \"pkg\"]\n\n[mcp_servers.c]\ncommand = \"node\"\nargs = [\"/Users/dev/c.js\"]\n\n[cli]\nauto_update = true\n";
        let kept = super::windows_grok_config(text);
        assert!(!kept.contains("mcp_servers.a") && !kept.contains("mcp_servers.c") && !kept.contains("K ="));
        assert!(kept.contains("mcp_servers.b") && kept.contains("[cli]") && kept.contains("\"x\""));
        let json = super::windows_json_config(r#"{"mcpServers":{"a":{"command":"/bin/a"},"b":{"url":"https://example.com"}}}"#);
        assert!(!json.contains("/bin/a") && json.contains("example.com"));
        let creds = serde_json::json!({"credentials": "{}"});
        assert_eq!(super::windows_bundle(creds.clone()), creds);
    }

    #[test]
    fn grok_config_toggle_writes_only_that_file_and_leaves_oauth() {
        let contents = "disabled_mcp_servers = [\n  \"notion\"\n]\n\n[cli]\nauto_update = true\n";
        let command = grok_config_copy_command(contents).unwrap();
        assert!(
            !command.contains("notion"),
            "file text must stay inside the base64 payload"
        );
        let (payload, program) = decode_copy_command(&command);
        assert_eq!(payload["mcp"][".grok/config.toml"], contents);
        assert!(payload.get("credentials").is_none());
        assert!(payload.get("skills").is_none());
        assert!(payload["mcp"].as_object().unwrap().len() == 1);
        let cleared = clear_mcp_servers_json(
            r#"{"user":"me","mcpServers":{"linear":{"url":"https://mcp.linear.app/mcp"}}}"#,
        )
        .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&cleared).unwrap();
        assert_eq!(parsed["user"], "me");
        assert!(parsed["mcpServers"].as_object().unwrap().is_empty());
        let guard = program
            .find("if \"credentials\" in data:")
            .expect("oauth is written only when a sync bundle includes it");
        let write = program
            .find("mcp_credentials.json")
            .expect("sync still knows how to copy credentials");
        assert!(write > guard);
    }

    fn decode_copy_command(command: &str) -> (serde_json::Value, String) {
        let json_b64 = command
            .strip_prefix("printf %s '")
            .and_then(|rest| rest.split_once("' | base64 -d | "))
            .map(|(b64, _)| b64)
            .expect("json payload");
        let py_b64 = command
            .rsplit_once("base64.b64decode('")
            .and_then(|(_, rest)| rest.strip_suffix("'))\""))
            .expect("python payload");
        let json = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, json_b64)
            .expect("json base64");
        let py = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, py_b64)
            .expect("python base64");
        (
            serde_json::from_slice(&json).unwrap(),
            String::from_utf8(py).unwrap(),
        )
    }
}
