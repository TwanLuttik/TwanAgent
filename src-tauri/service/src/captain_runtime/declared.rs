//! The status a member declares at the end of its report. The app takes the
//! line off before anyone sees the report and keeps it beside the transcript.

use super::*;
use regex::Regex;

const MARK: &str = "status:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Declared {
    Done,
    Partial,
    Blocked,
}

impl Declared {
    pub(super) fn parse(word: &str) -> Option<Self> {
        match word.trim().to_lowercase().as_str() {
            "done" => Some(Self::Done),
            "partial" => Some(Self::Partial),
            "blocked" => Some(Self::Blocked),
            _ => None,
        }
    }

    pub(super) fn word(self) -> &'static str {
        match self {
            Self::Done => "done",
            Self::Partial => "partial",
            Self::Blocked => "blocked",
        }
    }
}

/// The line in a member's brief.
pub(super) fn brief(role: &str) -> String {
    let (done, partial) = match role {
        "tester" => ("every check passed", "any check failed or couldn't run"),
        "reviewer" => ("the review is complete, with or without findings", "part of it went unchecked"),
        "scout" => ("you answered the question, even if the answer is a problem", "part of it is unanswered"),
        _ => ("all of it is finished and your checks pass", "something is left or a check still fails"),
    };
    format!(" End the report with one last line, exactly [status: done], [status: partial], or [status: blocked]. done: {done}. partial: {partial}. blocked: you couldn't do it. The app reads that line and hides it.")
}

/// `[status: done]`, also as `<status>done</status>` or `<!-- status: done -->`.
fn tagged() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:\[\[?\s*status\s*[:=]\s*[`*]*(done|partial|blocked)[`*]*\s*\]?\]|<status>\s*(done|partial|blocked)\s*</status>|<!--\s*status\s*[:=]\s*(done|partial|blocked)\s*-->)").unwrap()
    })
}

/// A bare `Status: done` line, with any markdown around it.
fn bare() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^[\s>*_`#-]*status[*_`]*\s*[:=]\s*[*_`]*\s*(done|partial|blocked)[\s*_`.]*$").unwrap())
}

fn found(c: &regex::Captures) -> Option<Declared> {
    c.iter().skip(1).flatten().find_map(|m| Declared::parse(m.as_str()))
}

/// A line that holds nothing but a status.
fn whole(line: &str, loose: bool) -> Option<Declared> {
    if let Some(c) = tagged().captures(line) {
        let hit = c.get(0)?;
        let rest = format!("{}{}", &line[..hit.start()], &line[hit.end()..]);
        return rest.chars().all(|ch| ch.is_whitespace() || "*_`>.-".contains(ch)).then(|| found(&c)).flatten();
    }
    if loose { bare().captures(line).and_then(|c| found(&c)) } else { None }
}

/// The report without its status line, and that status.
pub(super) fn take(text: &str) -> Option<(String, Declared)> {
    let mut lines: Vec<String> = text.trim().lines().map(str::to_string).collect();
    let filled = |lines: &[String]| -> Vec<usize> { (0..lines.len()).filter(|&i| !lines[i].trim().is_empty()).collect() };
    let mut at = filled(&lines);
    // A status wrapped in its own code fence.
    if let [.., open, mid, close] = at[..] {
        if lines[open].trim().starts_with("```") && lines[close].trim() == "```" && whole(&lines[mid], true).is_some() {
            lines[open].clear();
            lines[close].clear();
            at = filled(&lines);
        }
    }
    let (first, last) = (*at.first()?, *at.last()?);
    let mut status = None;
    if first != last {
        if let Some(said) = whole(&lines[first], false) {
            status = Some(said);
            lines[first].clear();
        }
    }
    if let Some(said) = whole(&lines[last], true) {
        status = Some(said);
        lines[last].clear();
        // A rule that set the line apart goes with it.
        if let Some(&before) = filled(&lines).last() {
            if matches!(lines[before].trim(), "---" | "***" | "___") {
                lines[before].clear();
            }
        }
    } else if let Some(c) = tagged().captures(&lines[last]) {
        let hit = c.get(0)?;
        let rest = lines[last][hit.end()..].trim();
        if rest.trim_matches(['*', '_', '`', '.']).is_empty() {
            status = found(&c);
            let head = lines[last][..hit.start()].trim_end();
            // Only decoration that wrapped the tag itself.
            let head = if rest.trim_matches('.').is_empty() { head } else { head.trim_end_matches(['*', '_', '`']).trim_end() };
            lines[last] = head.to_string();
        }
    }
    Some((lines.join("\n").trim().to_string(), status?))
}

fn closes(row: &Value) -> bool {
    field(row, "role") == "assistant" && !field(row, "content").is_empty() && row["tool_calls"].as_array().is_none_or(Vec::is_empty)
}

/// What the member declared with the report that closed its latest run.
pub(super) fn of(child: &Conversation) -> Option<Declared> {
    let (word, at) = child.instructions.lines().skip(1).find_map(|l| l.strip_prefix(MARK))?.trim().split_once(':')?;
    let at: usize = at.parse().ok()?;
    let run = child.messages.len() - captain::current_run(&child.messages).len();
    let end = (run..child.messages.len()).rev().find(|&i| closes(&child.messages[i]))?;
    if end == at { Declared::parse(word) } else { None }
}

impl TurnScope {
    /// Take the status off a member's reply. Returns it for `declared`.
    pub(crate) fn take_status(&self, round: &mut crate::model::Round) -> Option<&'static str> {
        if self.member.is_empty() {
            return None;
        }
        let (body, status) = take(&round.text)?;
        round.text = body;
        // Stored blocks would bring the line back.
        round.content_blocks.clear();
        Some(status.word())
    }

    /// Remember the status of the reply about to be stored. The caller saves it.
    pub(crate) fn declared(&self, child: &mut Conversation, status: Option<&str>) {
        if self.member.is_empty() {
            return;
        }
        for old in child.instructions.clone().lines().filter(|l| l.starts_with(MARK)) {
            captain::mark(child, old.trim(), false);
        }
        if let Some(status) = status.and_then(Declared::parse) {
            let at = child.messages.len();
            captain::mark(child, &format!("{MARK}{}:{at}", status.word()), true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_line_comes_off() {
        for (text, body, status) in [
            ("Built it.\n\n[status: done]", "Built it.", Declared::Done),
            ("Built half.\n\n`[Status: Partial]`\n", "Built half.", Declared::Partial),
            ("No access.\n\n---\n**Status:** blocked", "No access.", Declared::Blocked),
            ("Built it. [status: done]", "Built it.", Declared::Done),
            ("[status: done]\nBuilt it.", "Built it.", Declared::Done),
            ("Built it.\n```\n[status: done]\n```", "Built it.", Declared::Done),
            ("Built it.\n<status>done</status>", "Built it.", Declared::Done),
            ("[status: done]", "", Declared::Done),
        ] {
            assert_eq!(take(text), Some((body.to_string(), status)), "{text}");
        }
        for text in ["Built it.", "", "Set [status: done] in the parser and moved on.", "Status: done\nThe row was updated.", "Status: 404"] {
            assert_eq!(take(text), None, "{text}");
        }
    }
}
