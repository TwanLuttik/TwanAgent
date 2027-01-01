//! Model CLIs, skills, and MCP configuration in the user's home folder.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::fs::text;
use super::run::{capture, find_program, program, search_dirs};
use super::{args, Ctx, Done, Op};
use crate::error::{Error, Result};
use crate::winpath;

pub(super) const OPS: &[Op] = &[
    Op { name: "cli.probe", run: cli_probe },
    Op { name: "cli.update", run: cli_update },
    Op { name: "caps.read", run: caps_read },
    Op { name: "caps.write", run: caps_write },
];

const CLIS: &[(&str, &str, &[&str])] = &[
    ("xai", "grok", &["update"]),
    ("anthropic", "claude", &["update"]),
    ("minimax", "mmx", &["update", "--non-interactive"]),
];
const MCP_FILES: &[&str] = &[".grok/config.toml", ".cursor/mcp.json", ".claude.json"];
const CREDENTIALS: &str = ".grok/mcp_credentials.json";
const SKILL_ROOTS: &[(&str, &str)] = &[
    (".grok/skills", "user"),
    (".grok/commands", "user"),
    (".agents/skills", "user"),
    (".claude/skills", "claude"),
    (".claude/commands", "claude"),
    (".cursor/skills", "cursor"),
    (".grok/bundled/skills", "bundled"),
];
const FILE_LIMIT: u64 = 8_000_000;

fn cli_probe(ctx: &Ctx, _: Value) -> Result<Done> {
    let dirs = search_dirs(&ctx.home);
    // Side by side, so three slow CLIs fit in one wait.
    let lines: Vec<String> = std::thread::scope(|scope| {
        let jobs: Vec<_> = CLIS
            .iter()
            .map(|(id, name, _)| {
                let dirs = &dirs;
                scope.spawn(move || {
                    let (Some(path), Some(mut cmd)) = (find_program(name, dirs), program(name, &ctx.home)) else {
                        return format!("{id}\tmissing\n");
                    };
                    cmd.arg("--version").current_dir(&ctx.home);
                    let out = capture(cmd, Duration::from_secs(12), 4096).map(|ran| ran.stdout).unwrap_or_default();
                    let line = out.lines().next().unwrap_or("").replace('\t', " ");
                    format!("{id}\t{}\t{line}\n", crate::slash_path(&path))
                })
            })
            .collect();
        jobs.into_iter().filter_map(|job| job.join().ok()).collect()
    });
    text(lines.concat())
}

#[derive(Deserialize)]
struct CliArgs {
    provider: String,
}

fn cli_update(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: CliArgs = args(request)?;
    let (_, name, flags) = CLIS
        .iter()
        .find(|(id, ..)| *id == req.provider)
        .ok_or_else(|| Error::Other("this provider has no CLI to update".into()))?;
    let mut cmd = program(name, &ctx.home).ok_or_else(|| Error::Other(format!("{name} is not installed")))?;
    cmd.args(*flags).current_dir(&ctx.home);
    let ran = capture(cmd, Duration::from_secs(170), 200_000)?;
    if !ran.ok() {
        return Err(Error::Other(ran.why()));
    }
    text(ran.stdout)
}

fn at(home: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(home.to_path_buf(), |path, part| path.join(part))
}

fn load(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > FILE_LIMIT {
        return None;
    }
    Some(String::from_utf8_lossy(&fs::read(path).ok()?).into_owned())
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names
}

fn add_skill(home: &Path, rel: String, origin: &str, out: &mut Vec<Value>) {
    if let Some(contents) = load(&at(home, &rel)) {
        out.push(json!({"path": format!("~/{rel}"), "read_path": rel, "origin": origin, "contents": contents}));
    }
}

fn caps_read(ctx: &Ctx, _: Value) -> Result<Done> {
    let home = &ctx.home;
    let mut mcp = Map::new();
    for rel in MCP_FILES {
        if let Some(body) = load(&at(home, rel)) {
            mcp.insert(rel.to_string(), Value::String(body));
        }
    }
    let mut auth: Vec<String> = Vec::new();
    if let Some(Value::Object(map)) = load(&at(home, CREDENTIALS)).and_then(|body| serde_json::from_str(&body).ok()) {
        for key in map.keys() {
            let name = key.split(':').next().unwrap_or("").trim().to_string();
            if !name.is_empty() && !auth.contains(&name) {
                auth.push(name);
            }
        }
    }
    let mut skills = Vec::new();
    for (root, origin) in SKILL_ROOTS {
        for name in names(&at(home, root)) {
            if root.ends_with("/commands") {
                let lower = name.to_lowercase();
                if lower.ends_with(".md") && lower != "readme.md" {
                    add_skill(home, format!("{root}/{name}"), origin, &mut skills);
                }
            } else {
                add_skill(home, format!("{root}/{name}/SKILL.md"), origin, &mut skills);
            }
        }
    }
    for plugin in names(&at(home, ".grok/installed-plugins")) {
        let root = format!(".grok/installed-plugins/{plugin}/skills");
        for name in names(&at(home, &root)) {
            add_skill(home, format!("{root}/{name}/SKILL.md"), "plugin", &mut skills);
        }
    }
    Ok(Done { text: String::new(), data: json!({"mcp": mcp, "auth": auth, "skills": skills}) })
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Bundle {
    mcp: BTreeMap<String, String>,
    /// Left out by a toggle, which must not touch sign-ins.
    credentials: Option<String>,
    skills: Vec<Skill>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Skill {
    path: String,
    contents: String,
}

fn skill_rel(raw: &str) -> Option<String> {
    let rel = winpath::relative(raw).ok()?;
    let known = SKILL_ROOTS.iter().map(|(root, _)| *root).chain([".agents/commands"]).any(|root| rel.starts_with(&format!("{root}/")))
        || (rel.starts_with(".grok/installed-plugins/") && rel.contains("/skills/"));
    (known && rel.ends_with(".md")).then_some(rel)
}

fn store(home: &Path, rel: &str, body: &str) -> Result<()> {
    let path = at(home, rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    super::server::write_private(&path, body.as_bytes())
}

/// Keep the host's own `.claude.json` and replace only its MCP servers.
fn merged_claude(existing: Option<String>, incoming: &str) -> String {
    let parse = |body: &str| serde_json::from_str::<Map<String, Value>>(body).ok();
    let (Some(mut kept), Some(new)) = (existing.as_deref().and_then(parse), parse(incoming)) else {
        return incoming.to_string();
    };
    for key in ["mcpServers", "servers"] {
        match new.get(key) {
            Some(value) => kept.insert(key.into(), value.clone()),
            None => kept.remove(key),
        };
    }
    Value::Object(kept).to_string()
}

fn caps_write(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: Bundle = args(request)?;
    let home = &ctx.home;
    if req.mcp.keys().any(|rel| !MCP_FILES.contains(&rel.as_str())) {
        return Err(Error::Other("that is not an MCP configuration file".into()));
    }
    for (rel, body) in &req.mcp {
        if rel == ".claude.json" {
            store(home, rel, &merged_claude(load(&at(home, rel)), body))?;
        } else {
            store(home, rel, body)?;
        }
    }
    if let Some(body) = &req.credentials {
        store(home, CREDENTIALS, body)?;
    }
    let mut skipped = 0;
    for skill in &req.skills {
        match skill_rel(&skill.path) {
            Some(rel) => store(home, &rel, &skill.contents)?,
            None => skipped += 1,
        }
    }
    Ok(Done { text: "copied\n".into(), data: json!({"skipped": skipped}) })
}

#[cfg(test)]
mod tests {
    use super::super::fs::testing::Temp;
    use super::*;

    #[test]
    fn capabilities_round_trip_without_leaking_credentials() {
        let t = Temp::new();
        fs::write(t.at(".claude.json"), r#"{"own":1,"mcpServers":{"a":{}}}"#).unwrap();
        let done = t.ok("caps.write", json!({
            "mcp": {".grok/config.toml": "[a]\n", ".claude.json": "{\"mcpServers\":{}}"},
            "credentials": "{\"linear:x\":\"hidden\"}",
            "skills": [
                {"path": ".claude/skills/one/SKILL.md", "contents": "one"},
                {"path": ".grok/commands/two.md", "contents": "two"},
                {"path": ".ssh/authorized_keys", "contents": "no"},
                {"path": ".grok/skills/../../x.md", "contents": "no"}
            ]
        }));
        assert_eq!(done.data["skipped"], 2);
        t.ok("caps.write", json!({"mcp": {".grok/config.toml": "[b]\n"}}));
        let read = t.ok("caps.read", json!({})).data;
        assert_eq!(read["mcp"][".grok/config.toml"], "[b]\n");
        assert!(read["mcp"][".claude.json"].as_str().unwrap().contains("own"));
        assert_eq!(read["auth"], json!(["linear"]));
        assert_eq!(read["skills"].as_array().unwrap().len(), 2);
        assert_eq!(read["skills"][0]["path"], "~/.grok/commands/two.md");
        assert!(!read.to_string().contains("hidden"));
        assert!(!t.run("caps.write", json!({"mcp": {".bashrc": "x"}})).ok);
    }

    #[test]
    fn cli_ops_know_only_fixed_programs() {
        let t = Temp::new();
        assert!(!t.run("cli.update", json!({"provider": "other"})).ok);
        let probe = t.ok("cli.probe", json!({})).text;
        let ids: Vec<&str> = probe.lines().map(|line| line.split('\t').next().unwrap()).collect();
        assert_eq!(ids, ["xai", "anthropic", "minimax"]);
    }
}
