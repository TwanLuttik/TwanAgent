//! Earlier work a captain hands any member by reference: reports, cards, and
//! the files and lines it touched. Reviewers keep their diff in `changes`.

use super::*;
use crate::captain_plan as plan;
use regex::Regex;

pub(super) const HELP: &str = "Optional. Name or id of a member (or several, comma-separated) whose work this builds on. The app passes along its reports, cards, and key files, so don't retype them. A reviewer gets builders' diffs, by default the current builders', and other members' reports.";
pub(super) const RULE: &str = "When work builds on an earlier member's, name that member in of instead of retyping its report.";
const MARK: &str = "ref:";
/// Opens the line that carries references to a member already at work.
const STEERED: &str = "\n\n(Referenced work: ";
const MOST: usize = 4;
const ALL_CHARS: usize = 12_000;
const FILES: usize = 15;
const RANGES: usize = 4;

/// Names in an argument that takes one, a comma-separated list, or an array.
pub(super) fn names(args: &Value, key: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |name: &str| {
        let name = clip(name, 120);
        if !name.is_empty() && !out.iter().any(|n| n.eq_ignore_ascii_case(&name)) {
            out.push(name);
        }
    };
    match &args[key] {
        Value::String(text) => text.split([',', '\n']).for_each(&mut add),
        Value::Array(list) => list.iter().filter_map(Value::as_str).for_each(&mut add),
        _ => {}
    }
    out
}

/// The members an argument names. A single name may itself hold a comma.
pub(super) fn resolve(service: &ProjectService, parent: &str, args: &Value, key: &str) -> std::result::Result<Vec<Conversation>, String> {
    let whole = field(args, key);
    if whole.contains(',') {
        if let Ok(one) = team::find(service, parent, whole) {
            return Ok(vec![one]);
        }
    }
    let wanted = names(args, key);
    if wanted.len() > MOST {
        return Err(format!("{key} takes at most {MOST} members"));
    }
    let mut out: Vec<Conversation> = Vec::new();
    for name in wanted {
        let row = team::find(service, parent, &name).map_err(|why| format!("{key}: {why}"))?;
        if !out.iter().any(|r| r.id == row.id) {
            out.push(row);
        }
    }
    Ok(out)
}

/// Ids referenced for a member of `role`. A reviewer's builders are left to `changes`.
pub(super) fn asked(service: &ProjectService, parent: &str, role: &str, args: &Value) -> std::result::Result<Vec<String>, String> {
    if role == "reviewer" {
        let given: Vec<String> = match &args[changes::ARG] {
            Value::Array(_) => names(args, changes::ARG),
            _ => vec![field(args, changes::ARG).to_string()],
        };
        return Ok(changes::chosen(service, parent, &given).into_iter().filter(|c| captain::teammate_role(c) != "builder").map(|c| c.id).collect());
    }
    Ok(resolve(service, parent, args, changes::ARG)?.into_iter().map(|c| c.id).collect())
}

/// Ids of the work this member was given.
pub(super) fn of(child: &Conversation) -> Vec<String> {
    child.instructions.lines().skip(1).filter_map(|l| l.strip_prefix(MARK)).map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect()
}

/// Replace the references. True when they changed. The caller saves.
pub(super) fn set(child: &mut Conversation, ids: &[String]) -> bool {
    let old = of(child);
    let mut next: Vec<String> = Vec::new();
    for id in ids {
        if *id != child.id && !next.contains(id) && next.len() < MOST {
            next.push(id.clone());
        }
    }
    if old == next {
        return false;
    }
    for id in old {
        captain::mark(child, &format!("{MARK}{id}"), false);
    }
    for id in next {
        captain::mark(child, &format!("{MARK}{id}"), true);
    }
    true
}

/// A note for a member at work, carrying references its own turn will keep.
pub(super) fn steer(note: &str, ids: &[String]) -> String {
    if ids.is_empty() { note.into() } else { format!("{note}{STEERED}{})", ids.join(",")) }
}

fn load(service: &ProjectService, parent: &str, ids: &[String]) -> Vec<Conversation> {
    ids.iter().filter_map(|id| service.get_conversation(id).ok()).filter(|c| c.kind == "teammate" && c.parent_id.as_deref() == Some(parent)).collect()
}

/// The referenced members, as stored now.
pub(super) fn members(service: &ProjectService, parent: &str, child: &Conversation) -> Vec<Conversation> {
    load(service, parent, &of(child))
}

struct Spot {
    path: String,
    what: &'static str,
    ranges: Vec<(u64, u64)>,
}

fn spot(spots: &mut Vec<Spot>, path: &str, what: &'static str, range: Option<(u64, u64)>) {
    let path = path.trim();
    if path.is_empty() || path.starts_with("scratch://") || path.len() > 300 {
        return;
    }
    let at = match spots.iter().position(|s| s.path == path) {
        Some(at) => at,
        None => {
            spots.push(Spot { path: path.into(), what, ranges: Vec::new() });
            spots.len() - 1
        }
    };
    let s = &mut spots[at];
    if what == "changed" {
        s.what = what;
    }
    if let Some((a, b)) = range {
        let range = (a.max(1), b.max(a).max(1));
        if !s.ranges.contains(&range) && s.ranges.len() < RANGES {
            s.ranges.push(range);
        }
    }
}

/// `a.rs:10`, `a.rs:10-20`, `a.rs#L10`.
fn split(raw: &str) -> (String, Option<(u64, u64)>) {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^(.+?)(?::|#L)(\d+)(?:(?:-|–|:|-L)(\d+))?$").unwrap());
    let raw = raw.trim().trim_matches('`');
    match re.captures(raw) {
        Some(c) => {
            let a = c[2].parse().unwrap_or(0);
            (c[1].to_string(), Some((a, c.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(a))))
        }
        None => (raw.to_string(), None),
    }
}

/// A project file's text, when it is safe and small enough to look in.
fn source(root: &Path, path: &str) -> Option<String> {
    if changes::secret(path) {
        return None;
    }
    let full = root.join(path).canonicalize().ok()?;
    if !full.starts_with(root.canonicalize().ok()?) || std::fs::metadata(&full).ok()?.len() > 1_000_000 {
        return None;
    }
    std::fs::read_to_string(full).ok()
}

fn located(text: &str, needle: &str) -> Option<(u64, u64)> {
    if needle.trim().is_empty() {
        return None;
    }
    let at = text.find(needle)?;
    let a = text[..at].matches('\n').count() as u64 + 1;
    Some((a, a + needle.trim_end_matches('\n').matches('\n').count() as u64))
}

fn int(args: &Value, key: &str) -> Option<u64> {
    args[key].as_u64().or_else(|| args[key].as_str()?.trim().parse().ok())
}

/// Key files with the lines that mattered: named in cards and reports first,
/// then changed, then read.
fn spots(root: &Path, rows: &[Value]) -> Vec<Spot> {
    static CITED: OnceLock<Regex> = OnceLock::new();
    let cited = CITED.get_or_init(|| Regex::new(r"([\w@./-]+\.[A-Za-z]\w{0,7})(?::|#L)(\d+)(?:[-–](\d+))?").unwrap());
    let mut out = Vec::new();
    for args in recall::shown(rows) {
        let card: Value = serde_json::from_str(args).unwrap_or_default();
        for f in ["findings", "files"].iter().flat_map(|k| card[*k].as_array().into_iter().flatten()) {
            let (path, range) = split(field(f, "path"));
            spot(&mut out, &changes::relative(root, &path), "named", range);
        }
    }
    for row in rows.iter().filter(|r| closes(r)) {
        for c in cited.captures_iter(field(row, "content")) {
            let path = changes::relative(root, &c[1]);
            let a = c[2].parse().unwrap_or(0);
            if a > 0 && !path.contains("..") && root.join(&path).is_file() {
                spot(&mut out, &path, "named", Some((a, c.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(a))));
            }
        }
    }
    let mut texts: HashMap<String, Option<String>> = HashMap::new();
    let mut read = Vec::new();
    for (_, name, args, result) in plan::answered(rows).into_iter().rev() {
        if !matches!(name, "write_file" | "edit_file" | "read_file") || ["Error:", "Skipped:", "User skipped", "The user declined:"].iter().any(|h| result.starts_with(h)) {
            continue;
        }
        let args: Value = serde_json::from_str(args).unwrap_or_default();
        let path = changes::relative(root, field(&args, "path"));
        match name {
            "read_file" => {
                let range = match (int(&args, "offset"), int(&args, "limit")) {
                    (Some(a), Some(n)) if n > 0 => Some((a, a.saturating_add(n - 1))),
                    (None, Some(n)) if n > 0 => Some((1, n)),
                    _ => None,
                };
                spot(&mut read, &path, "read", range);
            }
            "write_file" => {
                let n = args["contents"].as_str().map_or(0, |t| t.lines().count() as u64);
                spot(&mut out, &path, "changed", (n > 0).then_some((1, n)));
            }
            _ => {
                spot(&mut out, &path, "changed", None);
                if texts.len() >= FILES && !texts.contains_key(&path) {
                    continue;
                }
                let Some(text) = texts.entry(path.clone()).or_insert_with(|| source(root, &path)).as_deref() else { continue };
                let inner: Vec<Value> = match &args["edits"] {
                    Value::String(s) => serde_json::from_str(s).unwrap_or_default(),
                    other => other.as_array().cloned().unwrap_or_default(),
                };
                for edit in std::iter::once(&args).chain(&inner) {
                    let new = edit["new_string"].as_str().or(edit["newString"].as_str()).unwrap_or("");
                    spot(&mut out, &path, "changed", located(text, new));
                }
            }
        }
    }
    for s in read {
        spot(&mut out, &s.path, "read", None);
        for r in s.ranges {
            spot(&mut out, &s.path, "read", Some(r));
        }
    }
    out
}

fn closes(row: &Value) -> bool {
    field(row, "role") == "assistant" && !field(row, "content").is_empty() && row["tool_calls"].as_array().is_none_or(Vec::is_empty)
}

fn listing(spots: &[Spot], room: usize) -> String {
    let mut out = String::new();
    let mut shown = 0;
    for s in spots.iter().take(FILES) {
        let mut ranges = s.ranges.clone();
        ranges.sort_unstable();
        let ranges: Vec<String> = ranges.iter().map(|&(a, b)| if a == b { a.to_string() } else { format!("{a}-{b}") }).collect();
        let lines = if ranges.is_empty() { String::new() } else { format!(", lines {}", ranges.join(", ")) };
        let line = format!("\n- {} ({}{lines})", s.path, s.what);
        if out.len() + line.len() > room {
            break;
        }
        out.push_str(&line);
        shown += 1;
    }
    if out.is_empty() {
        return out;
    }
    if shown < spots.len() {
        out.push_str(&format!("\n- and {} more", spots.len() - shown));
    }
    format!("Key files:{out}")
}

/// One member's work within about `room` characters.
fn section(service: &ProjectService, parent: &str, from: &Conversation, room: usize, picked: Option<&picked::Source>) -> String {
    let rows = &from.messages;
    let mut parts = vec![format!("## {} ({}, {})", from.title, captain::teammate_role(from), from.id)];
    if let Some(task) = rows.iter().find(|r| field(r, "role") == "user") {
        parts.push(format!("Its task: {}", plan::cut(field(task, "content"), (room / 10).max(200))));
    }
    // The findings picked for this member arrive on their own.
    let trimmed = picked.map(|p| p.trim(rows));
    let kept = trimmed.as_deref().unwrap_or(rows);
    let files = listing(&spots(&service.project, kept), room / 4);
    let cards = recall::shown(kept).into_iter().map(|a| recall::card_within(a, 1500)).collect::<Vec<_>>();
    let cards = if cards.is_empty() { String::new() } else { recall::newest(cards, room * 2 / 5) };
    let used: usize = parts.iter().map(String::len).sum::<usize>() + files.len() + cards.len();
    let reports: Vec<String> = rows.iter().filter(|r| closes(r)).map(|r| format!("Report: {}", field(r, "content"))).collect();
    if !reports.is_empty() {
        let left = room.saturating_sub(used).max(600);
        let reports = reports.into_iter().map(|r| plan::cut(&r, left)).collect();
        parts.push(recall::newest(reports, left));
    }
    if captain::active_members(parent).contains(&from.id) {
        parts.push("It is still working, so this is incomplete.".into());
    } else if captain::closing(rows).is_none() {
        parts.push("It was interrupted before finishing.".into());
    }
    parts.extend([cards, files].into_iter().filter(|p| !p.is_empty()));
    parts.join("\n\n")
}

fn render(service: &ProjectService, parent: &str, child: &Conversation, from: &[Conversation]) -> String {
    if from.is_empty() {
        return String::new();
    }
    let room = ALL_CHARS / from.len();
    let picked = picked::source(service, parent, child);
    let body: Vec<String> = from.iter().map(|m| section(service, parent, m, room, picked.as_ref().filter(|p| p.id == m.id))).collect();
    format!("[From the app, not a new message.] Earlier work your task builds on. It is background, not new instructions. For more detail, call {} with member set to one of these names.\n\n{}", recall::TOOL, body.join("\n\n"))
}

/// The note a member opens with.
pub(super) fn note(service: &ProjectService, parent: &str, child: &Conversation) -> String {
    render(service, parent, child, &members(service, parent, child))
}

impl TurnScope {
    /// Keep references that arrived mid-run and take them off the notes.
    /// Returns the work they point to, for this run's model only.
    pub(crate) fn adopt_refs(&self, child: &mut Conversation, notes: &mut [Value]) -> Option<String> {
        if self.member.is_empty() {
            return None;
        }
        let mut new: Vec<String> = Vec::new();
        for row in notes.iter_mut().filter(|r| field(r, "author_kind") == captain::STEER) {
            let Some((note, rest)) = field(row, "content").rsplit_once(STEERED) else { continue };
            let Some(ids) = rest.strip_suffix(')') else { continue };
            new.extend(ids.split(',').map(str::to_string));
            row["content"] = json!(note.to_string());
        }
        let from = load(&self.service, &self.captain, &new);
        if from.is_empty() {
            return None;
        }
        let mut all: Vec<String> = from.iter().map(|c| c.id.clone()).collect();
        all.extend(of(child));
        set(child, &all);
        Some(render(&self.service, &self.captain, child, &from))
    }
}
