//! Skill files on disk. The turn loop asks the capabilities facade, not this module.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::{one_line, strip_quotes};

const VENDOR_SKILLS: &[&str] = &["shell", "canvas", "statusline"];

pub(super) struct Skill {
    pub(super) name: String,
    pub(super) description: String,
    pub(super) path: PathBuf,
}

pub(super) fn skill_files(
    workspaces: &[PathBuf],
    home: &Path,
    grok: &Path,
) -> Vec<(PathBuf, &'static str)> {
    let mut out = Vec::new();
    for workspace in workspaces {
        push_skill_dir(&mut out, &workspace.join(".grok/skills"), "project");
        push_command_dir(&mut out, &workspace.join(".grok/commands"), "project");
        push_skill_dir(&mut out, &workspace.join(".agents/skills"), "project");
        push_command_dir(&mut out, &workspace.join(".agents/commands"), "project");
        push_skill_dir(&mut out, &workspace.join(".claude/skills"), "claude");
        push_command_dir(&mut out, &workspace.join(".claude/commands"), "claude");
        push_skill_dir(&mut out, &workspace.join(".cursor/skills"), "cursor");
    }
    push_skill_dir(&mut out, &grok.join("skills"), "user");
    push_command_dir(&mut out, &grok.join("commands"), "user");
    push_skill_dir(&mut out, &home.join(".agents/skills"), "user");
    push_skill_dir(&mut out, &home.join(".claude/skills"), "claude");
    push_command_dir(&mut out, &home.join(".claude/commands"), "claude");
    push_skill_dir(&mut out, &home.join(".cursor/skills"), "cursor");
    if let Ok(plugins) = fs::read_dir(grok.join("installed-plugins")) {
        let mut plugins: Vec<_> = plugins.flatten().collect();
        plugins.sort_by_key(|entry| entry.file_name());
        for plugin in plugins {
            push_skill_dir(&mut out, &plugin.path().join("skills"), "plugin");
        }
    }
    push_skill_dir(&mut out, &grok.join("bundled/skills"), "bundled");
    out
}

pub(super) fn push_skill_dir(
    out: &mut Vec<(PathBuf, &'static str)>,
    dir: &Path,
    origin: &'static str,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut rows: Vec<_> = entries.flatten().collect();
    rows.sort_by_key(|entry| entry.file_name());
    for entry in rows {
        let skill = entry.path().join("SKILL.md");
        if skill.is_file() && skill_file_inside(&skill) {
            out.push((skill, origin));
        }
    }
}

pub(super) fn push_command_dir(
    out: &mut Vec<(PathBuf, &'static str)>,
    dir: &Path,
    origin: &'static str,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut rows: Vec<_> = entries.flatten().collect();
    rows.sort_by_key(|entry| entry.file_name());
    for entry in rows {
        let path = entry.path();
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        if path.is_file()
            && name.to_ascii_lowercase().ends_with(".md")
            && !name.eq_ignore_ascii_case("readme.md")
            && skill_file_inside(&path)
        {
            out.push((path, origin));
        }
    }
}

/// The file must stay inside its skill directory after symlinks are resolved.
/// On macOS both sides are canonical (`/var` and `/private/var` are the same).
pub(super) fn skill_file_inside(path: &Path) -> bool {
    let Some(root) = path.parent() else {
        return false;
    };
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let Ok(file) = path.canonicalize() else {
        return false;
    };
    file.starts_with(root)
}

pub(super) fn read_skill(path: &Path) -> Option<Skill> {
    if !skill_file_inside(path) {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    if text.trim().is_empty() {
        return None;
    }
    let matter = frontmatter(&text);
    let fallback = path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|name| !name.eq_ignore_ascii_case("skill"))
        .map(str::to_string)
        .or_else(|| {
            path.parent()
                .and_then(|parent| parent.file_name())
                .and_then(|value| value.to_str())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let name = normalize_skill_name(
        matter
            .get("name")
            .map(String::as_str)
            .unwrap_or(fallback.as_str()),
    );
    if name.is_empty() || VENDOR_SKILLS.contains(&name.as_str()) {
        return None;
    }
    let description = matter
        .get("description")
        .cloned()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| first_paragraph(&strip_frontmatter(&text)));
    Some(Skill {
        name,
        description: one_line(&description),
        path: path.to_path_buf(),
    })
}

pub fn normalize_skill_name(raw: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in raw.trim().chars() {
        let ch = ch.to_ascii_lowercase();
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            dash = false;
        } else if (ch == '-' || ch == ' ' || ch == '_') && !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
        if out.len() >= 64 {
            break;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

pub(super) fn frontmatter(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(rest) = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
    else {
        return map;
    };
    let end = rest.find("\n---").unwrap_or(rest.len());
    let body = &rest[..end];
    let mut key = String::new();
    let mut folded = String::new();
    for line in body.lines() {
        if let Some(name) = line
            .strip_suffix(": |")
            .or_else(|| line.strip_suffix(": >"))
        {
            if !key.is_empty() {
                map.insert(std::mem::take(&mut key), folded.trim().to_string());
                folded.clear();
            }
            key = name.trim().to_string();
            continue;
        }
        if !key.is_empty() && line.starts_with(' ') {
            if !folded.is_empty() {
                folded.push(' ');
            }
            folded.push_str(line.trim());
            continue;
        }
        if !key.is_empty() {
            map.insert(std::mem::take(&mut key), folded.trim().to_string());
            folded.clear();
        }
        if let Some((name, value)) = line.split_once(':') {
            map.insert(name.trim().to_string(), strip_quotes(value.trim()));
        }
    }
    if !key.is_empty() {
        map.insert(key, folded.trim().to_string());
    }
    map
}

pub(super) fn strip_frontmatter(text: &str) -> String {
    let Some(rest) = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
    else {
        return text.to_string();
    };
    let Some(end) = rest.find("\n---") else {
        return text.to_string();
    };
    let after = end + 4;
    rest[after..].trim_start_matches(['\r', '\n']).to_string()
}

pub(super) fn first_paragraph(body: &str) -> String {
    body.lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with('#'))
        .unwrap_or("")
        .to_string()
}
