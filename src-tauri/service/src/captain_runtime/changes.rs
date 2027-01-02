//! The changes a reviewer is handed before it starts, so it doesn't have to
//! search for them.

use super::*;
use crate::captain_plan as plan;

pub(super) const ARG: &str = "of";
const MARK: &str = "of:";
const MOST: usize = 6;
const DIFF_CHARS: usize = 24_000;
const FILE_CHARS: usize = 8_000;
const LISTED: usize = 60;
const LINE_CHARS: usize = 300;

pub(super) fn mark(child: &mut Conversation, args: &Value) -> bool {
    if captain::teammate_role(child) != "reviewer" {
        return false;
    }
    // A comma-separated list stays on one line, since one name may hold a comma.
    let mut of: Vec<String> = Vec::new();
    let given: Vec<&str> = match &args[ARG] {
        Value::Array(list) => list.iter().filter_map(Value::as_str).collect(),
        _ => vec![field(args, ARG)],
    };
    for name in given {
        let name = clip(name, 500).replace(['\n', '\r'], ",");
        if !name.is_empty() && !of.contains(&name) && of.len() < MOST {
            of.push(name);
        }
    }
    if of.is_empty() {
        return false;
    }
    for old in child.instructions.clone().lines().filter(|l| l.starts_with(MARK)) {
        captain::mark(child, old.trim(), false);
    }
    for name in of {
        captain::mark(child, &format!("{MARK}{name}"), true);
    }
    true
}

/// What this reviewer was told to look at.
pub(super) fn named(child: &Conversation) -> Vec<String> {
    child.instructions.lines().filter_map(|l| l.strip_prefix(MARK)).map(|l| l.trim().to_string()).collect()
}

/// The members named in `of`. Names nobody has are left out.
pub(super) fn chosen(service: &ProjectService, parent: &str, given: &[String]) -> Vec<Conversation> {
    let mut out: Vec<Conversation> = Vec::new();
    for text in given {
        let found = match team::find(service, parent, text.trim()) {
            Ok(one) => vec![one],
            Err(_) => refs::names(&json!({ ARG: text }), ARG).iter().take(MOST).filter_map(|n| team::find(service, parent, n).ok()).collect(),
        };
        for row in found {
            if out.len() < MOST && !out.iter().any(|r| r.id == row.id) {
                out.push(row);
            }
        }
    }
    out
}

fn git(root: &Path, args: &[&str]) -> String {
    let mut all = vec!["--literal-pathspecs", "-c", "core.quotepath=off"];
    all.extend_from_slice(args);
    routines::exec(root, "git", &all).unwrap_or_default()
}

fn skipped(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    name.ends_with(".lock") || name.ends_with("-lock.json") || name.ends_with("-lock.yaml") || name.ends_with(".min.js") || name.ends_with(".map") || name.ends_with(".snap")
}

pub(super) fn secret(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    name == ".env" || (name.starts_with(".env.") && !name.ends_with(".example") && !name.ends_with(".sample")) || [".pem", ".key", ".p12", ".pfx"].iter().any(|end| name.ends_with(end))
}

/// Builders whose work this review is about.
fn authors(service: &ProjectService, parent: &str, child: &Conversation) -> Vec<Conversation> {
    let builder = |row: Conversation| (captain::teammate_role(&row) == "builder").then_some(row);
    let picked: Vec<Conversation> = chosen(service, parent, &named(child)).into_iter().filter_map(builder).collect();
    if !picked.is_empty() {
        return picked;
    }
    // Behind a tester or scout it was referred to, such as builder, tester, reviewer.
    let mut behind: Vec<Conversation> = Vec::new();
    for from in refs::members(service, parent, child) {
        for row in refs::members(service, parent, &from).into_iter().filter_map(builder) {
            if behind.len() < MOST && !behind.iter().any(|r| r.id == row.id) {
                behind.push(row);
            }
        }
    }
    if !behind.is_empty() {
        return behind;
    }
    let team = captain::team(service, parent);
    let task = captain::current_run(&child.messages).first().map(|r| field(r, "content").to_lowercase()).unwrap_or_default();
    let named: Vec<Conversation> = team
        .iter()
        .take(20)
        .filter(|row| row.id != child.id && (task.contains(&row.id.to_lowercase()) || (row.title.trim().chars().count() > 3 && !row.title.eq_ignore_ascii_case("builder") && task.contains(&row.title.trim().to_lowercase()))))
        .filter_map(|row| service.get_conversation(&row.id).ok().and_then(builder))
        .take(3)
        .collect();
    if !named.is_empty() {
        return named;
    }
    let rows = service.get_conversation(parent).map(|c| c.messages).unwrap_or_default();
    let mut from = plan::origin(&rows).unwrap_or(0);
    if let Some(open) = plan::current(&rows) {
        from = from.min(plan::origin(&rows[..open.since.min(rows.len())]).unwrap_or(0));
    }
    plan::workers(&rows).into_iter().rev().filter(|w| w.at >= from && w.id != child.id).filter_map(|w| service.get_conversation(&w.id).ok().and_then(builder)).take(4).collect()
}

/// Paths relative to the project.
pub(super) fn relative(root: &Path, path: &str) -> String {
    let path = path.trim();
    let inside = Path::new(path).strip_prefix(root).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| path.into());
    inside.trim_start_matches("./").to_string()
}

struct Change {
    path: String,
    size: String,
    new: bool,
}

fn listed(root: &Path, base: &str, only: &[String]) -> Vec<Change> {
    let mut args = vec!["diff", "--numstat", "--no-renames", "--relative", "--no-ext-diff", base, "--"];
    args.extend(only.iter().map(String::as_str));
    let mut out: Vec<Change> = git(root, &args)
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let (add, del, path) = (parts.next()?, parts.next()?, parts.next()?);
            Some(Change { path: path.into(), size: if add == "-" { "binary".into() } else { format!("+{add} -{del}") }, new: false })
        })
        .collect();
    let mut args = vec!["ls-files", "--others", "--exclude-standard", "--"];
    args.extend(only.iter().map(String::as_str));
    out.extend(git(root, &args).lines().filter(|l| !l.is_empty()).map(|l| Change { path: l.into(), size: "new file".into(), new: true }));
    out
}

fn bounded(text: &str, max: usize) -> String {
    let mut out = String::new();
    for line in text.lines() {
        let line = plan::cut(line, LINE_CHARS);
        if out.len() + line.len() > max {
            out.push_str("… (rest of this file left out)\n");
            break;
        }
        out.push_str(&line);
        out.push('\n');
    }
    out
}

fn body(root: &Path, base: &str, change: &Change) -> String {
    if change.new {
        let path = root.join(&change.path);
        let fits = std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() < 400_000);
        return match fits.then(|| std::fs::read_to_string(&path).ok()).flatten() {
            Some(text) => format!("+++ {} (new file)\n{}", change.path, text.lines().map(|l| format!("+{l}\n")).collect::<String>()),
            None => String::new(),
        };
    }
    let diff = git(root, &["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--relative", "-U3", base, "--", &change.path]);
    diff.lines().filter(|l| !l.starts_with("index ")).map(|l| format!("{l}\n")).collect()
}

/// The commit before `since`, for work that was already committed.
fn before(root: &Path, since: &str) -> Option<String> {
    if since.is_empty() {
        return None;
    }
    let hash = git(root, &["rev-list", "-1", &format!("--before={since}"), "HEAD"]);
    Some(hash.trim().to_string()).filter(|h| !h.is_empty())
}

fn section(root: &Path, prefix: &str, only: &[String], since: &str, room: &mut usize) -> String {
    if git(root, &["rev-parse", "--is-inside-work-tree"]).trim() != "true" {
        return String::new();
    }
    let mut base = "HEAD".to_string();
    let mut changes = listed(root, &base, only);
    if changes.is_empty() && !only.is_empty() {
        if let Some(old) = before(root, since) {
            changes = listed(root, &old, only);
            base = old;
        }
    }
    if changes.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for c in changes.iter().take(LISTED) {
        out.push_str(&format!("- {prefix}{} ({})\n", c.path, c.size));
    }
    if changes.len() > LISTED {
        out.push_str(&format!("- and {} more\n", changes.len() - LISTED));
    }
    let mut diff = String::new();
    let mut left = 0;
    for c in &changes {
        if c.size == "binary" || skipped(&c.path) || secret(&c.path) {
            continue;
        }
        if *room < 500 {
            left += 1;
            continue;
        }
        let part = bounded(&body(root, &base, c), FILE_CHARS.min(*room));
        *room = room.saturating_sub(part.len());
        diff.push_str(&part);
    }
    if !diff.is_empty() {
        out.push_str(&format!("\n````diff\n{diff}````\n"));
    }
    if left > 0 {
        out.push_str(&format!("The diff of {left} more file(s) was left out for length.\n"));
    }
    if prefix.is_empty() { out } else { format!("In {prefix}:\n{out}") }
}

/// The note a reviewer opens with. Empty when there is nothing to show.
pub(super) fn note(service: &ProjectService, parent: &str, child: &Conversation) -> String {
    if captain::teammate_role(child) != "reviewer" {
        return String::new();
    }
    let root = service.project.as_path();
    let authors = authors(service, parent, child);
    let mut files: Vec<String> = Vec::new();
    for a in &authors {
        for path in recall::files(&a.messages).0 {
            let path = relative(root, &path);
            if !files.contains(&path) && files.len() < 200 {
                files.push(path);
            }
        }
    }
    let since = authors.iter().map(|a| a.created_at.as_str()).min().unwrap_or("");
    let names = authors.iter().map(|a| a.title.as_str()).collect::<Vec<_>>().join(", ");
    let group = HOST.get().and_then(|host| host.group_members(root));
    let gather = |only: &[String]| {
        let mut room = DIFF_CHARS;
        match &group {
            Some(members) => members
                .iter()
                .filter_map(|(alias, path)| {
                    let prefix = format!("{alias}/");
                    let mine: Vec<String> = only.iter().filter_map(|f| f.strip_prefix(&prefix)).map(str::to_string).collect();
                    (only.is_empty() || !mine.is_empty()).then(|| section(path, &prefix, &mine, since, &mut room))
                })
                .collect::<Vec<_>>()
                .join("\n"),
            None => section(root, "", only, since, &mut room),
        }
    };
    let mut text = gather(&files);
    let mut head = if files.is_empty() { "Uncommitted changes in the project".to_string() } else { format!("Changes in the files {names} edited") };
    if text.trim().is_empty() && !files.is_empty() {
        text = gather(&[]);
        head = format!("Files {names} edited: {}.\nUncommitted changes in the project", files[..files.len().min(LISTED)].join(", "));
        if text.trim().is_empty() {
            return format!("[From the app, not a new message.] Files {names} edited: {}.", files[..files.len().min(LISTED)].join(", "));
        }
    }
    if text.trim().is_empty() {
        return String::new();
    }
    format!("[From the app, not a new message. If your task is about something else, ignore this.]\n\n{head}:\n{}", text.trim_end())
}
