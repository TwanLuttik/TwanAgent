//! Shorter tool output for the model.
//!
//! Large reads are paged before they are stored. Everything else is stored as
//! before, so the UI and the failed-check veto read the real output. A mark on
//! the stored call says how the model's copy differs. That copy depends only on
//! the call, its result and what came before it, so it holds until a fold drops
//! the earlier read a repeat points at. Calls stored before this existed reach
//! the model unchanged.

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};

pub const CAP: usize = 24_000;
const HEAD: usize = 20_000;
const TAIL: usize = 2_000;
/// Room for one page of a file.
const PAGE: usize = 22_000;
/// Output of a passing check longer than this keeps only its tail.
const CHECK_LONG: usize = 4_000;
const CHECK_TAIL: usize = 1_500;
/// Shorter repeats aren't worth a note.
const REPEAT_MIN: usize = 600;
/// How far back an identical read may lie, in characters of tool output.
const REPEAT_REACH: usize = 150_000;

const LISTING_STORED: usize = 200_000;

const MARK: &str = "lean";
const SHORT: &str = "short";
const SAME: &str = "same";

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn calls(row: &Value) -> &[Value] {
    row.get("tool_calls").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn args_of(arguments: &str) -> Value {
    serde_json::from_str(arguments).unwrap_or(Value::Null)
}

fn refused(out: &str) -> bool {
    let out = out.trim_start();
    ["Error:", "Skipped:", "Unknown tool:", "User skipped this command.", "The user declined:"].iter().any(|h| out.starts_with(h))
}

fn listing(name: &str) -> bool {
    matches!(name, "list_dir" | "git_log" | "git_status")
}

fn handles(name: &str) -> bool {
    listing(name) || matches!(name, "read_file" | "grep" | "glob" | "git_diff" | "run_command")
}

/// Head and tail of output that is too long.
pub fn cap(out: &str) -> String {
    let len = out.chars().count();
    if len <= CAP {
        return out.to_string();
    }
    let head: String = out.chars().take(HEAD).collect();
    let tail: String = out.chars().skip(len - TAIL).collect();
    format!("{head}\n… omitted {} characters …\n{tail}", len - HEAD - TAIL)
}

// ---------- What is stored ----------

/// The result to store for one call.
pub fn store(name: &str, arguments: &str, out: &str) -> String {
    if out.len() <= CAP || out.chars().count() <= CAP {
        return out.to_string();
    }
    let kept = match name {
        _ if refused(out) => None,
        "read_file" => page(&args_of(arguments), out),
        _ if listing(name) => fit_listing(name, out),
        "run_command" => keep_failures(text(&args_of(arguments), "command"), out),
        _ => None,
    };
    kept.unwrap_or_else(|| cap(out))
}

fn line_arg(args: &Value, key: &str) -> Option<u32> {
    args.get(key).and_then(crate::files::parse_line_int)
}

/// Whole lines from the start, and the offset to go on from.
fn page(args: &Value, out: &str) -> Option<String> {
    let (offset, limit) = (line_arg(args, "offset"), line_arg(args, "limit"));
    let start = offset.unwrap_or(1).max(1) as usize;
    let numbered = offset.is_some() || limit.is_some();
    let lines: Vec<&str> = out.lines().collect();
    if numbered && !lines.first()?.trim_start().starts_with(&format!("{start}|")) {
        return None;
    }
    let (mut used, mut taken) = (0, 0);
    for line in &lines {
        used += line.chars().count() + 1;
        if used > PAGE {
            break;
        }
        taken += 1;
    }
    let total = start + lines.len() - 1;
    let of = if limit.is_some() { format!(" (this range ends at line {total})") } else { format!(" of {total}") };
    if taken == 0 {
        // One line longer than a page, such as minified code.
        if lines.len() == 1 {
            return None;
        }
        // Keep both ends of it, and the way on to the lines after it.
        let len = lines[0].chars().count();
        let head: String = lines[0].chars().take(HEAD).collect();
        let tail: String = lines[0].chars().skip(len - TAIL).collect();
        return Some(format!("{head}\n… omitted {} characters …\n{tail}\n\n[Line {start} is too long to show whole, so only its start and end are shown. Call read_file with offset {} to continue after it{of}.]", len - HEAD - TAIL, start + 1));
    }
    let last = start + taken - 1;
    Some(format!("{}\n\n[Showing lines {start}-{last}{of}. Call read_file with offset {} to continue.]", lines[..taken].join("\n"), last + 1))
}

/// A listing too long for the cap stays valid JSON, without the indentation.
fn fit_listing(name: &str, out: &str) -> Option<String> {
    let rows: Vec<Value> = serde_json::from_str(out).ok()?;
    let whole = serde_json::to_string(&rows).ok()?;
    // The model's copy is far shorter and cuts itself between entries.
    (whole.len() <= LISTING_STORED && compact(name, &whole).is_some()).then_some(whole)
}

// ---------- Checks ----------

struct Patterns {
    runner: Regex,
    setup: Regex,
    asks: Regex,
    trouble: Regex,
    summary: Regex,
    ansi: Regex,
}

fn patterns() -> &'static Patterns {
    static ALL: OnceLock<Patterns> = OnceLock::new();
    ALL.get_or_init(|| {
        let re = |p: &str| Regex::new(p).expect("output pattern");
        Patterns {
            runner: re(r"^(?:(?:env|time|nice|npx|bunx|pnpx|uv run|poetry run|pnpm exec|pnpm dlx|yarn dlx|bundle exec|python3? -m)\s+(?:-y\s+|--yes\s+)?)*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|type-check|check-types|build)(?::[\w:-]+)?|(?:cargo|go|swift|dotnet|deno|mix|flutter|gradle|mvn|make)\s+(?:\+\S+\s+)?(?:test|check|build)|(?:vite|next)\s+build|playwright\s+test|node\s+(?:\S+\s+)*?--test|(?:vitest|jest|pytest|mocha|rspec|phpunit|ctest|unittest|tsc|vue-tsc|mypy|pyright|xcodebuild))(?:\s|$)"),
            setup: re(r"^(?:cd|export|set\s+-[euxo]|set\s+pipefail)(?:\s|$)"),
            asks: re(r"(?i)(?:^|\s)(?:--?(?:no-?capture|show-output|verbose|vv*|list|list-?tests|listFiles\w*|help|h|version|collect-only|co|dry-run|just|print\w*|show\w*|explain\w*|trace\w*|debug|json|message-format|reporter|test-reporter|format|cov\w*|coverage\w*|bench\w*|durations|watch|timings|stats|analyze|analyse|setup-show|fixtures|markers|log-cli\w*|output\w*|out|o|inspect\w*|profile\w*|expand|generateTrace|extendedDiagnostics|diagnostics|listFilesOnly|showConfig|showBuildSettings|showsdks|showdestinations|showTestPlans|exportArchive|s|n|x)|bench|related|list|info|help|coverage|analyze|analyse)(?:[=\s:]|$)|(?:^|\s)-(?:v|r[a-zA-Z]+|s)\b|RUST_LOG|DEBUG=|VERBOSE"),
            trouble: re(r"(?i)\b(?:fail(?:ed|ure|ures|ing|s)?|errors?|panicked|fatal|traceback|exception|timed out|not ok|assertion\w*|segmentation fault|aborted|command not found|no such file|cannot find|could not)\b|[✗✘×❌✖]"),
            summary: re(r"test result: |^[ℹ#] (?:tests|pass|fail) |^\s*(?:Test Files|Test Suites|Tests):?\s+\d|^=+ .*\d+ passed|^\s*\d+ pass(?:ed|ing)"),
            ansi: re(r"\x1b\[[0-9;]*m"),
        }
    })
}

/// Whether every part of `command` runs a check and none asks for its output.
fn only_checks(command: &str) -> bool {
    let p = patterns();
    let command = command.trim().replace("2>&1", "");
    if command.contains(['|', '>', '<', '`']) || command.contains("$(") || p.asks.is_match(&command) {
        return false;
    }
    let joined = command.replace("&&", "\n").replace(';', "\n");
    if joined.contains('&') {
        return false;
    }
    let mut any = false;
    for part in joined.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if p.setup.is_match(part) {
            continue;
        }
        let mut rest = part;
        while let Some((word, after)) = rest.split_once(char::is_whitespace) {
            let assigned = word.split_once('=').is_some_and(|(k, _)| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
            if !assigned {
                break;
            }
            rest = after.trim_start();
        }
        if !p.runner.is_match(rest) {
            return false;
        }
        any = true;
    }
    any
}

/// A line that may report a problem. Counts of zero don't.
fn troubling(line: &str) -> bool {
    static ZERO: OnceLock<Regex> = OnceLock::new();
    let zero = ZERO.get_or_init(|| Regex::new(r"(?i)\b(?:0|no|zero)\s+(?:tests?\s+)?(?:fail\w*|errors?)\b|\b(?:fail\w*|errors?)\s*[:=]?\s*0\b").unwrap());
    let p = patterns();
    if !p.trouble.is_match(line) {
        return false;
    }
    // A passing test may have such a word in its name.
    let t = line.trim();
    let passed = (t.starts_with("test ") && t.ends_with("... ok")) || t.starts_with(['✓', '✔']) || t.starts_with("ok ") || t.ends_with(" PASSED") || t.contains(" PASSED [");
    !passed && p.trouble.is_match(&zero.replace_all(line, ""))
}

/// The tail of a passing check's output, with the summaries before it.
fn check_tail(command: &str, out: &str) -> Option<String> {
    if out.len() <= CHECK_LONG || out.chars().count() <= CHECK_LONG || out.contains("…truncated") || out.contains("… omitted ") || !only_checks(command) {
        return None;
    }
    let check = crate::captain_summary::command_check(command, out)?;
    if !check.ok || check.kind == "lint" {
        return None;
    }
    let plain = patterns().ansi.replace_all(out, "");
    if check.kind == "tests" && !check.label.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let lines: Vec<&str> = plain.trim_end().lines().collect();
    let (mut cut, mut used) = (lines.len(), 0);
    while cut > 0 {
        used += lines[cut - 1].chars().count() + 1;
        if used > CHECK_TAIL {
            break;
        }
        cut -= 1;
    }
    if cut == lines.len() || lines.iter().any(|l| troubling(l)) {
        return None;
    }
    let kept: Vec<&str> = lines[..cut].iter().copied().filter(|l| patterns().summary.is_match(l)).collect();
    let kept = &kept[kept.len().saturating_sub(10)..];
    let mut short = format!("[{}. {} earlier lines of output left out. Rerun the same command right away to see all of it.]\n", check.label, cut - kept.len());
    for line in kept {
        short.push_str(line);
        short.push('\n');
    }
    if !kept.is_empty() {
        short.push_str("…\n");
    }
    short.push_str(&lines[cut..].join("\n"));
    Some(short)
}

/// `cap` for a long check, keeping the failures and counts in the part it drops.
fn keep_failures(command: &str, out: &str) -> Option<String> {
    let whole = crate::captain_summary::command_check(command, out)?;
    let capped = cap(out);
    let same = |s: &str| crate::captain_summary::command_check(command, s).is_some_and(|c| c.ok == whole.ok);
    if whole.ok || (same(&capped) && !lost_trouble(out)) {
        return None;
    }
    let chars: Vec<char> = out.chars().collect();
    let (head, tail) = (12_000, 6_000);
    let middle: String = chars[head..chars.len() - tail].iter().collect();
    let mut kept = String::new();
    for line in middle.lines() {
        let plain = patterns().ansi.replace_all(line, "");
        if troubling(&plain) || patterns().summary.is_match(&plain) {
            let line: String = line.chars().take(300).collect();
            if kept.len() + line.len() > 4_000 {
                break;
            }
            kept.push_str(&line);
            kept.push('\n');
        }
    }
    let head: String = chars[..head].iter().collect();
    let tail: String = chars[chars.len() - tail..].iter().collect();
    let next = format!("{head}\n… omitted {} characters, except these lines …\n{kept}…\n{tail}", chars.len() - 18_000);
    same(&next).then_some(next)
}

fn lost_trouble(out: &str) -> bool {
    let len = out.chars().count();
    let middle: String = out.chars().skip(HEAD).take(len - HEAD - TAIL).collect();
    middle.lines().any(|l| troubling(&patterns().ansi.replace_all(l, "")))
}

// ---------- Listings ----------

fn size(bytes: u64) -> String {
    match bytes {
        0..=1023 => format!("{bytes}B"),
        1024..=1_048_575 => format!("{}K", bytes.div_ceil(1024)),
        _ => format!("{:.1}M", bytes as f64 / 1_048_576.0),
    }
}

fn compact(name: &str, out: &str) -> Option<String> {
    if !out.trim_start().starts_with('[') {
        return None;
    }
    let rows: Vec<Value> = serde_json::from_str(out).ok()?;
    let need = match name {
        "list_dir" => "kind",
        "git_log" => "hash",
        _ => "status",
    };
    if rows.iter().any(|r| !r.get(need).is_some_and(Value::is_string)) {
        return None;
    }
    if rows.is_empty() {
        return Some(match name { "list_dir" => "(empty or missing folder)", "git_log" => "(no commits)", _ => "(working tree clean)" }.into());
    }
    let mut lines = Vec::with_capacity(rows.len() + 1);
    match name {
        "list_dir" => {
            let parent = |r: &Value| -> Option<String> {
                let path = text(r, "path").trim_end_matches('/');
                let dir = path.strip_suffix(text(r, "name"))?;
                (dir.is_empty() || dir.ends_with('/')).then(|| dir.to_string())
            };
            let shared = parent(&rows[0]).filter(|d| rows.iter().all(|r| parent(r).as_ref() == Some(d)));
            if let Some(dir) = shared.as_deref().filter(|d| !d.is_empty()) {
                lines.push(format!("{dir}:"));
            }
            for r in &rows {
                let shown = if shared.is_some() || text(r, "path").is_empty() { text(r, "name") } else { text(r, "path") };
                lines.push(match (text(r, "kind"), r["size"].as_u64()) {
                    ("dir", _) => format!("{}/", shown.trim_end_matches('/')),
                    ("file", Some(n)) => format!("{shown}  {}", size(n)),
                    ("file", None) => shown.to_string(),
                    (kind, _) => format!("{shown}  ({kind})"),
                });
            }
        }
        "git_log" => {
            for r in &rows {
                let hash = if text(r, "short").is_empty() { text(r, "hash") } else { text(r, "short") };
                let at: String = text(r, "at").chars().take(16).collect();
                lines.push(format!("{hash} {} {}: {}", at.replace('T', " "), text(r, "author"), text(r, "subject")));
            }
        }
        _ => {
            for r in &rows {
                let from = text(r, "original");
                let path = if from.is_empty() { text(r, "path").to_string() } else { format!("{from} -> {}", text(r, "path")) };
                let staged = match (r["staged"].as_bool() == Some(true), r["unstaged"].as_bool() == Some(true)) {
                    (true, true) => " (partly staged)",
                    (true, false) => " (staged)",
                    _ => "",
                };
                let (add, del) = (r["additions"].as_u64().unwrap_or(0), r["deletions"].as_u64().unwrap_or(0));
                let counts = if add + del > 0 { format!(" +{add} -{del}") } else { String::new() };
                lines.push(format!("{} {path}{staged}{counts}", text(r, "status")));
            }
        }
    }
    let (mut used, mut taken) = (0, 0);
    for line in &lines {
        used += line.chars().count() + 1;
        if used > PAGE {
            break;
        }
        taken += 1;
    }
    if taken < lines.len() {
        let left = lines.len() - taken;
        lines.truncate(taken);
        lines.push(format!("… {left} more not shown"));
    }
    Some(lines.join("\n"))
}

// ---------- The model's copy ----------

fn shortened(name: &str, arguments: &str, out: &str) -> Option<String> {
    if listing(name) {
        compact(name, out)
    } else if name == "run_command" {
        check_tail(text(&args_of(arguments), "command"), out)
    } else {
        None
    }
}

fn same_note(name: &str, arguments: &str) -> String {
    let args = args_of(arguments);
    let what = match name {
        "read_file" => {
            let path = text(&args, "path").trim();
            path.strip_prefix("./").unwrap_or(path).to_string()
        }
        "grep" | "glob" => format!("this {name} for {}", text(&args, "pattern").trim()),
        _ => format!("this {name}"),
    };
    format!("[Unchanged: {what} is identical to the result of the same call earlier in this conversation. Use that one, or repeat the call once more to get the full output again.]")
}

/// What makes two calls the same question.
fn key(name: &str, arguments: &str) -> String {
    let args = args_of(arguments);
    let word = |k: &str| text(&args, k).trim().to_string();
    let path = word("path");
    let path = path.strip_prefix("./").unwrap_or(&path).trim_end_matches('/').to_string();
    match name {
        "read_file" => json!([path, line_arg(&args, "offset").unwrap_or(1).max(1), line_arg(&args, "limit")]).to_string(),
        "run_command" => word("command"),
        _ => {
            let mut rest: Vec<(String, String)> = args.as_object().into_iter().flatten().filter(|(k, v)| *k != "path" && !v.is_null() && v.as_str() != Some("")).map(|(k, v)| (k.clone(), v.to_string())).collect();
            rest.sort();
            json!([path, rest]).to_string()
        }
    }
}

/// The latest earlier answer to the same call that is still near: its mark and output.
fn earlier<'a>(rows: &'a [Value], name: &str, arguments: &str) -> Option<(&'a str, &'a str)> {
    let want = key(name, arguments);
    let mut answers: HashMap<&str, &str> = HashMap::new();
    let mut seen = 0;
    for row in rows.iter().rev() {
        match text(row, "role") {
            "tool" => {
                let out = text(row, "content");
                seen += out.len();
                if seen > REPEAT_REACH {
                    return None;
                }
                answers.entry(text(row, "tool_call_id")).or_insert(out);
            }
            "assistant" => {
                for call in calls(row).iter().rev() {
                    let Some(out) = answers.remove(text(call, "id")) else { continue };
                    if text(call, "name") == name && key(name, text(call, "arguments")) == want {
                        return Some((text(call, MARK), out));
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn decide(rows: &[Value], name: &str, arguments: &str, out: &str) -> Option<&'static str> {
    if !handles(name) || refused(out) {
        return None;
    }
    if name == "run_command" {
        shortened(name, arguments, out)?;
        // Asked again at once: the model wants to see it.
        return (earlier(rows, name, arguments).map(|e| e.0) != Some(SHORT)).then_some(SHORT);
    }
    if out.len() >= REPEAT_MIN {
        if let Some((mark, before)) = earlier(rows, name, arguments) {
            if mark != SAME && before == out {
                return Some(SAME);
            }
        }
    }
    (listing(name) && compact(name, out).is_some()).then_some(SHORT)
}

/// Decide how the model sees the result of call `id`, before that result is
/// pushed onto `rows`. `from` is the first row still in context.
/// Rows before `saved` are already written and keep what they have.
pub fn note(rows: &mut [Value], from: usize, saved: usize, id: &str, out: &str) {
    let Some(at) = rows.iter().rposition(|r| calls(r).iter().any(|c| text(c, "id") == id)).filter(|at| *at >= saved) else { return };
    let Some(slot) = calls(&rows[at]).iter().position(|c| text(c, "id") == id) else { return };
    let call = &calls(&rows[at])[slot];
    let (name, arguments) = (text(call, "name"), text(call, "arguments"));
    if !handles(name) {
        return;
    }
    if let Some(mark) = decide(&rows[from.min(rows.len())..], name, arguments, out) {
        rows[at]["tool_calls"][slot][MARK] = json!(mark);
    }
}

/// The model's copy of `rows`, when any call carries a mark.
pub(crate) fn for_model(rows: &[Value]) -> Option<Vec<Value>> {
    if !rows.iter().any(|r| calls(r).iter().any(|c| c.get(MARK).is_some())) {
        return None;
    }
    let mut out = rows.to_vec();
    let mut open: HashMap<&str, &Value> = HashMap::new();
    // The latest result of each question that the model got in full.
    let mut given: HashMap<(&str, String), &str> = HashMap::new();
    let repeats = rows.iter().any(|r| calls(r).iter().any(|c| text(c, MARK) == SAME));
    for (row, stored) in out.iter_mut().zip(rows) {
        if let Some(list) = row.get_mut("tool_calls").and_then(Value::as_array_mut) {
            for (call, was) in list.iter_mut().zip(calls(stored)) {
                let id = text(was, "id");
                if was.get(MARK).is_some() || (repeats && handles(text(was, "name"))) {
                    open.insert(id, was);
                    if let Some(map) = call.as_object_mut() {
                        map.remove(MARK);
                    }
                } else {
                    open.remove(id);
                }
            }
        } else if text(row, "role") == "tool" {
            let Some(call) = open.remove(text(stored, "tool_call_id")) else { continue };
            let (name, arguments, body) = (text(call, "name"), text(call, "arguments"), text(stored, "content"));
            let question = (repeats && name != "run_command").then(|| (name, key(name, arguments)));
            let shown = match text(call, MARK) {
                SAME if question.as_ref().is_some_and(|q| given.get(q) == Some(&body)) => Some(same_note(name, arguments)),
                // A fold dropped the read this pointed at.
                SAME | SHORT => shortened(name, arguments, body),
                _ => None,
            };
            if let Some(q) = question {
                given.insert(q, body);
            }
            if let Some(shown) = shown {
                row["content"] = json!(shown);
            }
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(rows: &mut Vec<Value>, id: &str, name: &str, args: Value, out: &str) -> String {
        let arguments = args.to_string();
        let stored = store(name, &arguments, out);
        rows.push(json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": id, "name": name, "arguments": arguments }] }));
        note(rows, 0, 0, id, &stored);
        rows.push(json!({ "role": "tool", "tool_call_id": id, "content": stored }));
        let api = crate::compact::api_messages_with(rows, false);
        assert!(!serde_json::to_string(&api).unwrap().contains("\"lean\""));
        text(api.last().unwrap(), "content").to_string()
    }

    #[test]
    fn long_reads_page_on_lines() {
        let body: String = (1..=2000).map(|i| format!("line {i} {}\n", "x".repeat(30))).collect();
        let first = store("read_file", r#"{"path":"a"}"#, &body);
        assert!(first.chars().count() <= CAP);
        let next: u32 = first.rsplit("offset ").next().unwrap().split(' ').next().unwrap().parse().unwrap();
        assert!(first.contains(&format!("line {} {}\n\n[Showing lines 1-{} of 2000.", next - 1, "x".repeat(30), next - 1)));
        let ranged = crate::files::numbered_lines(&body, Some(next), None).unwrap();
        let second = store("read_file", &format!(r#"{{"path":"a","offset":{next}}}"#), &ranged);
        assert!(second.contains(&format!("[Showing lines {next}-")));
        let one = "y".repeat(30_000);
        assert_eq!(store("read_file", "{}", &one), cap(&one));
        let more = store("read_file", "{}", &format!("{one}END\nnext\n"));
        assert!(more.chars().count() <= CAP && more.contains("END\n\n[Line 1 is too long") && more.contains("offset 2"), "{}", &more[more.len() - 200..]);
    }

    #[test]
    fn listings_are_compact_for_the_model_only() {
        let mut rows = vec![];
        let dir = serde_json::to_string_pretty(&json!([{ "name": "lib", "path": "src/lib", "kind": "dir", "size": null }, { "name": "a.ts", "path": "src/a.ts", "kind": "file", "size": 2048 }])).unwrap();
        assert_eq!(run(&mut rows, "1", "list_dir", json!({ "path": "src" }), &dir), "src/:\nlib/\na.ts  2K");
        assert_eq!(text(rows.last().unwrap(), "content"), dir);
        let log = json!([{ "hash": "abcdef123", "short": "abcdef1", "author": "Ann", "at": "2026-01-02T03:04:05+01:00", "subject": "Fix" }]).to_string();
        assert_eq!(run(&mut rows, "2", "git_log", json!({}), &log), "abcdef1 2026-01-02 03:04 Ann: Fix");
        let status = json!([{ "path": "a", "status": "modified", "staged": true, "unstaged": false }]).to_string();
        assert_eq!(run(&mut rows, "3", "git_status", json!({}), &status), "modified a (staged)");
        let many: Vec<Value> = (0..2000).map(|i| json!({ "name": format!("f{i}"), "path": format!("f{i}"), "kind": "file", "size": 1 })).collect();
        let stored = store("list_dir", "{}", &serde_json::to_string_pretty(&many).unwrap());
        assert!(serde_json::from_str::<Vec<Value>>(&stored).is_ok());
    }

    #[test]
    fn only_passing_checks_are_trimmed() {
        let body: String = (0..200).map(|i| format!("test case_{i} ... ok\n")).collect::<String>() + &"   Compiling thing v0.1.0\n".repeat(100);
        let pass = format!("{body}test result: ok. 200 passed; 0 failed; 0 ignored\n");
        let cmd = |c: &str| json!({ "command": c });
        let mut rows = vec![];
        let short = run(&mut rows, "1", "run_command", cmd("cd app && CI=1 cargo test --lib 2>&1"), &pass);
        assert!(short.starts_with("[200 tests passed.") && short.len() < 2000 && short.ends_with("0 ignored"), "{short}");
        assert_eq!(text(rows.last().unwrap(), "content"), pass);
        assert_eq!(run(&mut rows, "2", "run_command", cmd("cd app && CI=1 cargo test --lib 2>&1"), &pass), pass);
        for c in ["cat test.log", "git diff", "cargo test && cat out.txt", "cargo test | cat", "cargo test || true", "cargo test -- --nocapture", "cargo test -- --list", "cat x; npm test", "npm test > log", "echo cargo test", "pytest -s"] {
            assert_eq!(check_tail(c, &pass), None, "{c}");
        }
        assert_eq!(check_tail("cargo test", &format!("{pass}exit 101")), None);
        assert_eq!(check_tail("cargo test", &format!("test result: FAILED. 1 passed; 2 failed\n{pass}")), None);
        assert_eq!(check_tail("cargo build", &format!("error: oops\n{body}")), None);
        assert!(check_tail("npm run build", &body).is_some());
        assert_eq!(check_tail("cargo build", &format!("{body}\n…truncated")), None);
    }

    #[test]
    fn a_capped_check_keeps_its_failure() {
        let filler = "   Compiling thing v0.1.0\n".repeat(900);
        let out = format!("{filler}test result: FAILED. 1 passed; 2 failed; 0 ignored\n{}", "   Compiling thing v0.1.0\n".repeat(200));
        let stored = store("run_command", r#"{"command":"cargo test"}"#, &out);
        assert!(!crate::captain_summary::command_check("cargo test", &stored).unwrap().ok);
    }

    #[test]
    fn identical_reads_are_flagged_once() {
        let body = "same text\n".repeat(100);
        let mut rows = vec![json!({ "role": "user", "content": "go" })];
        let read = json!({ "path": "a.txt" });
        assert_eq!(run(&mut rows, "1", "read_file", read.clone(), &body), body);
        let before = crate::compact::api_messages_with(&rows, false);
        assert!(run(&mut rows, "2", "read_file", json!({ "path": "./a.txt" }), &body).starts_with("[Unchanged: a.txt"));
        assert_eq!(run(&mut rows, "3", "read_file", read.clone(), &body), body);
        let other = format!("{body}new");
        assert_eq!(run(&mut rows, "4", "read_file", read.clone(), &other), other);
        assert_eq!(crate::compact::api_messages_with(&rows, false)[..before.len()], before[..]);
        // Folded away, so the model needs it again.
        rows.push(json!({ "role": "assistant", "tool_calls": [{ "id": "5", "name": "read_file", "arguments": read.to_string() }] }));
        let from = rows.len() - 1;
        note(&mut rows, from, 0, "5", &other);
        assert!(rows[from]["tool_calls"][0].get(MARK).is_none());
        // A later fold drops the first read, so the repeat carries the content.
        let folded = for_model(&rows[3..]).unwrap();
        assert_eq!(text(&folded[1], "content"), body);
    }
}
