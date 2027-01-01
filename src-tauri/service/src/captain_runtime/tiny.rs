//! Tiny edits a captain may make itself instead of starting a builder.

use super::*;

pub(super) const TOOL: &str = "edit_file";
const FILES: usize = 2;
const LINES: usize = 12;
const CHARS: usize = 1_500;

/// What this turn has edited so far.
#[derive(Default)]
pub(super) struct Spent {
    files: Vec<String>,
    lines: usize,
    chars: usize,
    /// Counted for the call now running, given back if it fails.
    pending: Option<(String, usize, usize)>,
}

pub(super) fn def() -> Value {
    let s = |d: &str| json!({ "type": "string", "description": d });
    tool(TOOL, &format!("Make one tiny edit to an existing project file yourself: a typo, a label, a value. At most {LINES} changed lines in {FILES} files per turn. Anything larger, or that needs checking, goes to a builder with assign."),
        json!({ "path": s("Path relative to the workspace."), "old_string": s("Exact text to replace. Must match once."), "new_string": s("Replacement text.") }),
        &["path", "old_string", "new_string"])
}

fn larger(why: &str) -> String {
    format!("Error: not edited. {why} You only make tiny edits yourself. Give this work to a builder with assign.")
}

/// Lines and characters that differ, leaving out unchanged context around them.
fn size(old: &str, new: &str) -> (usize, usize) {
    if old == new {
        return (0, 0);
    }
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    let chars = |rows: &[&str]| rows.iter().map(|r| r.chars().count()).sum::<usize>();
    (a.len().max(b.len()).max(1), chars(a).max(chars(b)))
}

/// The path inside the project, or None when it leads elsewhere.
fn inside(root: &Path, path: &str) -> Option<String> {
    let path = path.trim();
    let rel = if crate::tool_paths::needs_route(path) {
        match crate::tool_paths::route(root, None, TOOL, path).ok()? {
            crate::tool_paths::Target::Workspace(rel) => rel,
            crate::tool_paths::Target::Outside { .. } => return None,
        }
    } else {
        path.to_string()
    };
    let parts: Vec<&str> = rel.split(['/', '\\']).filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() || parts.iter().any(|p| *p == ".." || p.eq_ignore_ascii_case(".git")) {
        return None;
    }
    Some(parts.join("/"))
}

impl TurnScope {
    /// Why the captain may not make this edit. Runs before the user's edit rule.
    pub(super) fn tiny_edit(&self, arguments: &str) -> std::result::Result<(), String> {
        if self.permission == "read-only" {
            return Err(format!("Error: {TOOL} is blocked in read-only mode."));
        }
        if self.awaits_pick() {
            return Err("Error: not edited. Review findings wait for the user to choose which ones to fix. Tell the user briefly and end your turn.".into());
        }
        let args: Value = serde_json::from_str(arguments).unwrap_or_default();
        let edits = crate::tools::edits_of(&args).map_err(|e| format!("Error: {e}"))?;
        if edits.is_empty() {
            return Err("Error: send old_string and new_string.".into());
        }
        let path = inside(&self.service.project, field(&args, "path")).ok_or_else(|| larger("That path isn't an ordinary file in this project."))?;
        let (mut lines, mut chars) = (0, 0);
        for edit in &edits {
            if edit.replace_all {
                return Err(larger("replace_all can change too much."));
            }
            let (l, c) = size(&edit.old, &edit.new);
            lines += l;
            chars += c;
        }
        let mut spent = lock(&self.extras.edits);
        spent.pending = None;
        if !spent.files.contains(&path) && spent.files.len() >= FILES {
            return Err(larger(&format!("You already edited {FILES} files this turn.")));
        }
        if spent.lines + lines > LINES || spent.chars + chars > CHARS {
            return Err(larger(&format!("That is more than a few lines ({LINES} lines per turn at most).")));
        }
        spent.pending = Some((path, lines, chars));
        Ok(())
    }

    /// Count an edit that went through.
    pub(crate) fn edited(&self, name: &str, result: &str) {
        if name != TOOL || !self.member.is_empty() {
            return;
        }
        let mut spent = lock(&self.extras.edits);
        if let Some((path, lines, chars)) = spent.pending.take().filter(|_| result.starts_with("Edited ")) {
            if !spent.files.contains(&path) {
                spent.files.push(path);
            }
            spent.lines += lines;
            spent.chars += chars;
        }
    }
}
