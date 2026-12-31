//! Files that ship beside a skill's SKILL.md.

use std::fs;
use std::path::{Component, Path, PathBuf};

use super::skills::Skill;
use crate::paths::slash_path;

const LIST_LIMIT: usize = 60;
const LIST_DEPTH: usize = 4;

/// The folders a skill may read from: its own, and a `shared` folder beside it.
/// A single-file command has neither.
pub(super) fn roots(skill: &Skill) -> Vec<PathBuf> {
    let is_skill_md = skill
        .path
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"));
    let Some(own) = skill.path.parent().filter(|_| is_skill_md) else {
        return Vec::new();
    };
    let mut out = vec![own.to_path_buf()];
    if let Some(shared) = own.parent().map(|parent| parent.join("shared")) {
        let real_dir = fs::symlink_metadata(&shared).is_ok_and(|meta| meta.is_dir());
        if real_dir && shared != own && !shared.join("SKILL.md").exists() {
            out.push(shared);
        }
    }
    out
}

/// Resolve `.` and `..` without touching the disk.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// The root that holds an absolute `path`, and the path below it.
pub(super) fn locate(roots: &[PathBuf], path: &str) -> Option<(PathBuf, String)> {
    let path = path.trim();
    if path.contains('\0') {
        return None;
    }
    let clean = lexical(Path::new(path));
    let clean = clean.to_string_lossy();
    roots
        .iter()
        .find_map(|root| crate::tool_paths::inside(root, &clean).map(|rel| (root.clone(), rel)))
}

/// Where `file`, as given to load_skill, lives.
pub(super) fn find(skill: &Skill, file: &str) -> Result<(PathBuf, String), String> {
    let roots = roots(skill);
    let Some(own) = roots.first() else {
        return Err(format!("{} has no companion files.", skill.name));
    };
    let file = file.trim();
    let full = if crate::tool_paths::needs_route(file) {
        crate::tool_paths::expand_home(file)
    } else {
        own.join(file).to_string_lossy().into_owned()
    };
    locate(&roots, &full).ok_or_else(|| {
        format!(
            "{file} is outside the folder of {}. {}",
            skill.name,
            listing(skill)
        )
    })
}

fn walk(dir: &Path, prefix: &str, depth: usize, out: &mut Vec<String>) {
    let Ok(rows) = fs::read_dir(dir) else {
        return;
    };
    let mut rows: Vec<_> = rows.flatten().collect();
    rows.sort_by_key(|row| row.file_name());
    for row in rows {
        if out.len() > LIST_LIMIT {
            return;
        }
        let name = row.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || matches!(name.as_str(), "node_modules" | "__pycache__") {
            continue;
        }
        let Ok(kind) = row.file_type() else { continue };
        let rel = format!("{prefix}{name}");
        if kind.is_dir() {
            if depth < LIST_DEPTH {
                walk(&row.path(), &format!("{rel}/"), depth + 1, out);
            } else {
                out.push(format!("{rel}/"));
            }
        } else if kind.is_file() && !rel.eq_ignore_ascii_case("SKILL.md") {
            out.push(rel);
        }
    }
}

fn listing(skill: &Skill) -> String {
    let roots = roots(skill);
    let mut files = Vec::new();
    if let Some(own) = roots.first() {
        walk(own, "", 1, &mut files);
    }
    if let Some(shared) = roots.get(1) {
        walk(shared, "../shared/", 1, &mut files);
    }
    if files.is_empty() {
        return "No companion files.".into();
    }
    let more = files.len() > LIST_LIMIT;
    files.truncate(LIST_LIMIT);
    format!(
        "Companion files (read one with load_skill file=<path>): {}{}",
        files.join(", "),
        if more { ", …" } else { "" }
    )
}

/// Header for a loaded skill. Empty for a single-file command.
pub(super) fn header(skill: &Skill) -> String {
    let roots = roots(skill);
    let Some(own) = roots.first() else {
        return String::new();
    };
    let files = listing(skill);
    let mut out = format!("Skill folder: {}\n", slash_path(own));
    if files != "No companion files." {
        out.push_str(&files);
        out.push('\n');
    }
    out.push('\n');
    out
}

/// Text from line `offset`, cut at a line end so the rest can be read with the next offset.
pub(super) fn page(text: &str, offset: Option<u32>, cap: usize) -> Result<String, String> {
    let start = offset.unwrap_or(1).max(1) as usize;
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    if start > 1 && start > lines.len() {
        return Err(format!("offset is past the end of the file ({} lines)", lines.len()));
    }
    let mut out = String::new();
    let mut used = 0;
    for (i, line) in lines.iter().enumerate().skip(start - 1) {
        let len = line.chars().count();
        if used + len > cap {
            if out.is_empty() {
                out.extend(line.chars().take(cap));
                out.push_str(&format!(
                    "\n… line {} was cut. Call load_skill again with offset={} to continue.",
                    i + 1,
                    i + 2
                ));
            } else {
                out.push_str(&format!(
                    "\n… {} more lines. Call load_skill again with offset={} to continue.",
                    lines.len() - i,
                    i + 1
                ));
            }
            break;
        }
        used += len;
        out.push_str(line);
    }
    Ok(out)
}

pub(super) fn read(skill: &Skill, file: &str, offset: Option<u32>, cap: usize) -> String {
    let result = find(skill, file).and_then(|(root, rel)| {
        let target = crate::files::resolve(&root, &rel).map_err(|err| err.to_string())?;
        if target.is_dir() {
            let rows = crate::files::list_dir(&root, &rel).map_err(|err| err.to_string())?;
            return Ok(rows
                .into_iter()
                .map(|(name, dir)| if dir { format!("{name}/") } else { name })
                .collect::<Vec<_>>()
                .join("\n"));
        }
        if !target.exists() {
            return Err(format!("{file} does not exist. {}", listing(skill)));
        }
        let text = crate::files::read_file(&root, &rel)
            .map_err(|err| format!("{file}: {err}. It is at {}.", slash_path(&target)))?;
        page(&text, offset, cap)
    });
    result.unwrap_or_else(|err| format!("Error: {err}"))
}
