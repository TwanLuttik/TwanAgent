//! A few numbers per stretch of a member's work, so a long team history can
//! show diffs, checks, and findings without sending every transcript.
//! Mirrors `runSummaries` and `commandCheck` in `src/lib/captain-member.ts`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};

use crate::captain;
use crate::captain_plan::{self as plan, Outcome};
use crate::error::{Error, Result};
use crate::store;

/// Most members one request may ask about.
const MOST: usize = 40;
const KEPT: usize = 2000;
/// `summaryFor` in the client compares this many characters.
const MATCH_CHARS: usize = 160;

/// Description of the optional `goal` argument on tools that start work.
pub(crate) const GOAL_HELP: &str = "Short title for the whole request this work serves, 2 to 6 words, such as \"Fix the flaky upload test\". Give every member on the same request the same goal. It heads that work in the user's team history.";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Check {
    pub kind: &'static str,
    pub ok: bool,
    pub label: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Run {
    pub task: String,
    /// Opening of the closing reply. Null while the stretch is open.
    pub report: Option<String>,
    pub outcome: &'static str,
    pub steps: usize,
    pub files: usize,
    pub read: usize,
    pub additions: usize,
    pub deletions: usize,
    pub findings: usize,
    pub checks: Vec<Check>,
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn raw<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn calls(row: &Value) -> &[Value] {
    row.get("tool_calls").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn flat(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MATCH_CHARS).collect()
}

fn is_steer(row: &Value) -> bool {
    text(row, "role") == "user" && matches!(raw(row, "author_kind"), captain::STEER | captain::STEER_USER)
}

fn is_closing(row: &Value) -> bool {
    text(row, "role") == "assistant" && calls(row).is_empty() && !text(row, "content").is_empty()
}

fn call_failed(result: &str) -> bool {
    let result = result.trim_start();
    ["Error:", "Skipped:", "Unknown tool:", "User skipped this command.", "The user declined:"].iter().any(|head| result.starts_with(head))
}

fn lines(value: &str) -> usize {
    if value.is_empty() { 0 } else { value.split('\n').count() }
}

fn edit_lines(args: &Value) -> (usize, usize) {
    let pick = |a: &str, b: &str| lines(if args.get(a).is_some_and(|v| !v.is_null()) { raw(args, a) } else { raw(args, b) });
    (pick("new_string", "newString"), pick("old_string", "oldString"))
}

fn change(name: &str, args: &Value) -> Option<(usize, usize)> {
    match name {
        "write_file" => Some((lines(raw(args, "contents")), 0)),
        "edit_file" => {
            let mut sum = edit_lines(args);
            let parsed;
            let list = match args.get("edits") {
                Some(Value::String(inner)) => {
                    parsed = serde_json::from_str::<Value>(inner).unwrap_or_default();
                    parsed.as_array()
                }
                other => other.and_then(Value::as_array),
            };
            for row in list.into_iter().flatten() {
                let (add, del) = edit_lines(row);
                sum = (sum.0 + add, sum.1 + del);
            }
            Some(sum)
        }
        _ => None,
    }
}

fn clean_path(path: &str) -> String {
    let path = path.trim().replace('\\', "/");
    path.strip_prefix("./").map(str::to_string).unwrap_or(path)
}

// ---------- Checks ----------

struct Patterns {
    kinds: Vec<(&'static str, &'static str, Regex)>,
    skip: Regex,
    ansi: Regex,
    cargo: Regex,
    node_pass: Regex,
    node_fail: Regex,
    counted: Regex,
    suites: Regex,
    passed: Regex,
    failed: Regex,
    exited: Regex,
}

fn patterns() -> &'static Patterns {
    static ALL: OnceLock<Patterns> = OnceLock::new();
    ALL.get_or_init(|| {
        let re = |p: &str| Regex::new(p).expect("check pattern");
        Patterns {
            kinds: vec![
                ("tests", "Tests", re(r"\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|\b(cargo|go|swift|dotnet|deno|mix|flutter|gradle|mvn|make)\s+(\S+\s+)?test\b|\b(vitest|jest|pytest|mocha|rspec|phpunit|ctest|unittest)\b|\bnode\s+(\S+\s+)*--test\b|\bplaywright\s+test\b")),
                ("types", "Type check", re(r"\b(tsc|mypy|pyright|vue-tsc)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(typecheck|type-check|check-types)\b|\bcargo\s+check\b")),
                ("lint", "Lint", re(r"\b(eslint|ruff|clippy|golangci-lint|rubocop|biome|shellcheck)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?lint\b|\bmake\s+lint\b")),
                ("build", "Build", re(r"\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|\b(cargo|go|swift|dotnet|vite|next|docker)\s+build\b|\bxcodebuild\b")),
            ],
            skip: re(r"\b(install|add|grep|rg|which)\s"),
            ansi: re(r"\x1b\[[0-9;]*m"),
            cargo: re(r"test result: \w+\. (\d+) passed; (\d+) failed"),
            node_pass: re(r"(?m)^[ℹ#] pass (\d+)"),
            node_fail: re(r"(?m)^[ℹ#] fail (\d+)"),
            counted: re(r"\b\d+ (passed|failed|passing|failing)\b"),
            suites: re(r"(?i)test suites|test files"),
            passed: re(r"\b(\d+) pass(?:ed|ing)\b"),
            failed: re(r"\b(\d+) fail(?:ed|ing)\b"),
            exited: re(r"(?:^|\n)(exit (-?\d+|signal)|command timed out after \d+s)\s*$"),
        }
    })
}

fn sum(re: &Regex, output: &str, group: usize) -> u64 {
    re.captures_iter(output).map(|c| c[group].parse::<u64>().unwrap_or(0)).fold(0, u64::saturating_add)
}

fn test_counts(p: &Patterns, output: &str) -> (u64, u64) {
    let plain = p.ansi.replace_all(output, "");
    if p.cargo.is_match(&plain) {
        return (sum(&p.cargo, &plain, 1), sum(&p.cargo, &plain, 2));
    }
    if let Some(found) = p.node_pass.captures(&plain) {
        return (found[1].parse().unwrap_or(0), sum(&p.node_fail, &plain, 1));
    }
    let line = plain.split('\n').filter(|l| p.counted.is_match(l) && !p.suites.is_match(l)).last().unwrap_or("");
    (sum(&p.passed, line, 1), sum(&p.failed, line, 1))
}

fn plural(n: u64, word: &str) -> String {
    format!("{n} test{} {word}", if n == 1 { "" } else { "s" })
}

pub fn command_check(command: &str, output: &str) -> Option<Check> {
    let p = patterns();
    let head: String = command.trim_start().chars().take(12).collect();
    if call_failed(output) || p.skip.is_match(&head) {
        return None;
    }
    let (kind, name, _) = p.kinds.iter().find(|(_, _, re)| re.is_match(command))?;
    let end = output.trim_end();
    let last = end.rsplit('\n').next().unwrap_or("");
    if last == "Skipped: stopped." || end.ends_with("still running in the background") {
        return None;
    }
    let (passed, failed) = if *kind == "tests" { test_counts(p, output) } else { (0, 0) };
    let ok = !p.exited.is_match(output) && failed == 0;
    let label = if failed > 0 {
        plural(failed, "failed")
    } else if ok && passed > 0 {
        plural(passed, "passed")
    } else {
        format!("{name} {}", if ok { "passed" } else { "failed" })
    };
    Some(Check { kind, ok, label })
}

// ---------- Runs ----------

fn task_of(row: &Value) -> String {
    let body = text(row, "content");
    if raw(row, "author_kind") == captain::STEER {
        for level in captain::VERIFY_LEVELS {
            if let Some(cut) = body.strip_suffix(&format!("\n\n(Check level: {level})")) {
                return flat(cut);
            }
        }
    }
    flat(body)
}

fn run_of(rows: &[Value]) -> Run {
    let mut run = Run::default();
    if let Some(first) = rows.iter().find(|r| text(r, "role") == "user") {
        run.task = task_of(first);
    }
    let results: HashMap<&str, &str> = rows.iter().filter(|r| text(r, "role") == "tool").map(|r| (text(r, "tool_call_id"), raw(r, "content"))).collect();
    let mut changed = HashSet::new();
    let mut read = HashSet::new();
    for call in rows.iter().flat_map(calls) {
        let name = text(call, "name");
        if name.is_empty() || matches!(name, "set_plan" | "show_card") {
            continue;
        }
        run.steps += 1;
        if !matches!(name, "write_file" | "edit_file" | "read_file") {
            continue;
        }
        if results.get(text(call, "id")).is_some_and(|r| call_failed(r)) {
            continue;
        }
        let args: Value = serde_json::from_str(raw(call, "arguments")).unwrap_or_default();
        let path = clean_path(text(&args, "path"));
        if path.is_empty() {
            continue;
        }
        match change(name, &args) {
            Some((add, del)) => {
                run.additions += add;
                run.deletions += del;
                changed.insert(path);
            }
            None => {
                read.insert(path);
            }
        }
    }
    run.files = changed.len();
    run.read = read.difference(&changed).count();
    for (_, name, arguments, result) in plan::answered(rows) {
        match name {
            "run_command" => {
                let args: Value = serde_json::from_str(arguments).unwrap_or_default();
                if let Some(check) = command_check(text(&args, "command"), result) {
                    run.checks.retain(|c| c.kind != check.kind);
                    run.checks.push(check);
                }
            }
            "show_card" if result.starts_with("Card shown") => {
                let args: Value = serde_json::from_str(arguments).unwrap_or_default();
                if text(&args, "kind") == "findings" {
                    run.findings += args["findings"].as_array().into_iter().flatten().filter(|f| !text(f, "title").is_empty()).count();
                }
            }
            _ => {}
        }
    }
    let end = rows.iter().rev().find(|r| !matches!(text(r, "role"), "tool" | "system")).filter(|r| is_closing(r));
    if let Some(end) = end {
        let body = text(end, "content");
        run.report = Some(flat(body));
        run.outcome = match plan::outcome(body) {
            _ if end.get("error").and_then(Value::as_bool) == Some(true) => "failed",
            Outcome::Failed => "failed",
            Outcome::Stopped => "stopped",
            Outcome::Done => "done",
        };
    }
    run
}

/// What one check in a command covers, apart from filters and flags.
#[derive(Debug, Clone, PartialEq)]
struct Target {
    family: &'static str,
    /// Folder or package named outright. Empty when none was.
    scope: String,
}

impl Target {
    fn same(&self, other: &Target) -> bool {
        self.family == other.family && (self.scope.is_empty() || other.scope.is_empty() || self.scope == other.scope)
    }
}

fn family(found: &str) -> &'static str {
    let tool = found.split_whitespace().next().unwrap_or("");
    match tool {
        "cargo" | "clippy" => "cargo",
        "npm" | "pnpm" | "yarn" | "bun" | "vitest" | "jest" | "mocha" | "node" | "tsc" | "vue-tsc" | "eslint" | "biome" | "vite" | "next" => "js",
        "pytest" | "unittest" => "python",
        "mypy" | "pyright" => "python",
        "go" | "golangci-lint" => "go",
        "swift" | "xcodebuild" => "swift",
        "gradle" | "mvn" => "jvm",
        "dotnet" => "dotnet",
        "deno" => "deno",
        "mix" => "mix",
        "flutter" => "flutter",
        "make" => "make",
        "rspec" | "rubocop" => "ruby",
        "phpunit" => "php",
        "ctest" => "ctest",
        "playwright" => "playwright",
        "ruff" => "ruff",
        "shellcheck" => "shellcheck",
        "docker" => "docker",
        _ => "other",
    }
}

fn targets(kind: &str, command: &str) -> Vec<Target> {
    static CD: OnceLock<Regex> = OnceLock::new();
    static SCOPE: OnceLock<Regex> = OnceLock::new();
    let cd = CD.get_or_init(|| Regex::new(r#"^[\s(]*cd\s+["']?([^\s"')]+)"#).unwrap());
    let scope = SCOPE.get_or_init(|| Regex::new(r#"(?:^|\s)(?:--manifest-path|--prefix|--dir|--filter|--package|-p|-C)(?:=|\s+)["']?([^\s"'-][^\s"')]*)"#).unwrap());
    let tidy = |s: &str| {
        let s = clean_path(s);
        let s = s.trim_end_matches('/');
        if s == "." { String::new() } else { s.to_string() }
    };
    let Some((_, _, re)) = patterns().kinds.iter().find(|(k, ..)| *k == kind) else { return Vec::new() };
    let mut dir = String::new();
    let mut out: Vec<Target> = Vec::new();
    for part in command.replace("&&", "\n").replace("||", "\n").split(['\n', ';']) {
        if let Some(c) = cd.captures(part) {
            dir = tidy(&c[1]);
            continue;
        }
        let run = part.split('|').next().unwrap_or(part);
        let Some(found) = re.find(run).or_else(|| re.find(part)) else { continue };
        let family = family(found.as_str());
        let named = scope.captures(run).map(|c| tidy(&c[1])).unwrap_or_default();
        // `-p` means a package only to cargo; tsc's is a config file.
        let named = if matches!(family, "cargo" | "js" | "go") && !(family == "js" && run.contains(" -p ")) { named } else { String::new() };
        let target = Target { family, scope: [dir.as_str(), named.as_str()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" ") };
        if !out.contains(&target) {
            out.push(target);
        }
    }
    if out.is_empty() {
        out.push(Target { family: re.find(command).map_or("other", |m| family(m.as_str())), scope: dir });
    }
    out
}

/// Checks whose latest run in these rows failed. Each toolchain and target
/// counts on its own; a rerun of the same one, with any filter, replaces it.
pub(crate) fn failed_checks(rows: &[Value]) -> Vec<String> {
    let mut open: Vec<(&str, Vec<Target>, String)> = Vec::new();
    for (_, name, arguments, result) in plan::answered(rows) {
        if name != "run_command" {
            continue;
        }
        let args: Value = serde_json::from_str(arguments).unwrap_or_default();
        let command = text(&args, "command");
        let Some(check) = command_check(command, result) else { continue };
        let now = targets(check.kind, command);
        for (kind, left, _) in open.iter_mut() {
            if *kind == check.kind {
                left.retain(|t| !now.iter().any(|n| n.same(t)));
            }
        }
        open.retain(|(_, left, _)| !left.is_empty());
        if !check.ok {
            open.push((check.kind, now, check.label));
        }
    }
    open.into_iter().map(|(.., label)| label).collect()
}

/// One summary per stretch of work. A message after a closing reply starts the next.
pub fn runs(messages: &[Value]) -> Vec<Run> {
    let mut out = Vec::new();
    let (mut from, mut closed) = (0, false);
    for (at, row) in messages.iter().enumerate() {
        if is_steer(row) && closed {
            out.push(run_of(&messages[from..at]));
            from = at;
            closed = false;
        } else if text(row, "role") == "assistant" {
            closed = is_closing(row);
        }
    }
    out.push(run_of(&messages[from..]));
    out
}

// ---------- Serving ----------

type Key = (PathBuf, String);
type Kept = HashMap<Key, (String, Vec<Run>)>;

fn kept() -> std::sync::MutexGuard<'static, Kept> {
    static KEPT_RUNS: OnceLock<Mutex<Kept>> = OnceLock::new();
    KEPT_RUNS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// Summaries of the asked members of captain `id`. Strangers and missing rows are left out.
pub fn team_summary(dir: &Path, id: &str, req: &Value) -> Result<Value> {
    let mut out = serde_json::Map::new();
    if id.is_empty() || !store::db_path(dir).exists() {
        return Ok(json!({ "members": out }));
    }
    let wanted = req["member_ids"].as_array().into_iter().flatten().filter_map(Value::as_str).take(MOST);
    for member in wanted {
        // Each read takes the lock alone, so a running turn isn't held up.
        let found = store::with_conn(dir, |conn| {
            let head = match store::get_conversation_head(conn, member) {
                Ok(head) => head,
                Err(Error::NotFound(_)) => return Ok(None),
                Err(e) => return Err(e),
            };
            if head.kind != "teammate" || head.parent_id.as_deref().map(str::trim) != Some(id) {
                return Ok(None);
            }
            let (count, last, size): (i64, i64, i64) = conn.query_row(
                "SELECT COUNT(*), COALESCE(MAX(id), 0), COALESCE(SUM(LENGTH(content)), 0) FROM messages WHERE conversation_id = ?1",
                [member],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let mark = format!("{}:{count}:{last}:{size}", head.updated_at);
            let key = (dir.to_path_buf(), member.to_string());
            if let Some((at, runs)) = kept().get(&key) {
                if *at == mark {
                    return Ok(Some((captain::teammate_role(&head), runs.clone())));
                }
            }
            let row = store::get_conversation(conn, member)?;
            let runs = runs(&row.messages);
            let mut cache = kept();
            if cache.len() >= KEPT {
                cache.clear();
            }
            cache.insert(key, (mark, runs.clone()));
            Ok(Some((captain::teammate_role(&head), runs)))
        })?;
        if let Some((role, runs)) = found {
            out.insert(member.to_string(), json!({ "role": role, "runs": runs }));
        }
    }
    Ok(json!({ "members": out }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::captain_plan::tests::call;

    #[test]
    fn checks_read_like_the_client() {
        let label = |c: &str, o: &str| command_check(c, o).map(|c| c.label);
        assert_eq!(label("npm test", "Tests  12 passed (12)").as_deref(), Some("12 tests passed"));
        assert_eq!(label("cargo test", "test result: ok. 3 passed; 0 failed\ntest result: FAILED. 1 passed; 2 failed\nexit 101").as_deref(), Some("2 tests failed"));
        assert_eq!(label("node --test a.js", "ℹ pass 1\nℹ fail 0").as_deref(), Some("1 test passed"));
        assert_eq!(label("npx tsc", "boom\nexit 2").as_deref(), Some("Type check failed"));
        assert_eq!(label("npm run build", "ok").as_deref(), Some("Build passed"));
        assert_eq!(label("npm install vitest", ""), None);
        assert_eq!(label("ls", "ok"), None);
    }

    #[test]
    fn only_a_rerun_of_the_same_check_clears_a_failure() {
        let after = |runs: &[(&str, &str)]| {
            let rows: Vec<Value> = runs.iter().enumerate().flat_map(|(i, (c, o))| call(&i.to_string(), "run_command", json!({ "command": c }), o)).collect();
            failed_checks(&rows).len()
        };
        let (bad, good) = ("1 failed", "3 passed");
        assert_eq!(after(&[("cargo test", bad), ("npm test", good)]), 1);
        assert_eq!(after(&[("cargo test", bad), ("npm test", good), ("cd app && cargo test --lib foo 2>&1 | tail", good)]), 0);
        assert_eq!(after(&[("npm test", bad), ("npx vitest run a.test.ts", good)]), 0);
        assert_eq!(after(&[("cd web && npm test", bad), ("cd api && npm test", good)]), 1);
        assert_eq!(after(&[("cargo test -p a", bad), ("cargo test -p b", good)]), 1);
        assert_eq!(after(&[("cargo test && npm test", bad), ("cargo test && npm test", good)]), 0);
        assert_eq!(after(&[("cargo test", bad), ("cargo test foo", bad)]), 1);
    }

    #[test]
    fn each_stretch_is_summed() {
        let mut rows = vec![json!({"role":"user","content":"Build  it"})];
        rows.extend(call("1", "read_file", json!({"path":"a.ts"}), "x"));
        rows.extend(call("2", "read_file", json!({"path":"b.ts"}), "x"));
        rows.extend(call("3", "edit_file", json!({"path":"./a.ts","old_string":"a","new_string":"a\nb","edits":[{"old_string":"c","new_string":""}]}), "ok"));
        rows.extend(call("4", "write_file", json!({"path":"c.ts","contents":"no"}), "Error: no"));
        rows.extend(call("5", "run_command", json!({"command":"npm test"}), "1 failed"));
        rows.extend(call("6", "run_command", json!({"command":"npm test"}), "4 passed"));
        rows.extend(call("7", "show_card", json!({"kind":"findings","title":"t","findings":[{"title":"a"},{"title":"b"}]}), "Card shown."));
        rows.push(json!({"role":"assistant","content":"Built it."}));
        rows.push(captain::steer_message("Ada", "Again\n\n(Check level: light)"));
        rows.push(json!({"role":"assistant","content":"Stopped."}));
        let got = runs(&rows);
        assert_eq!(got.len(), 2);
        let first = &got[0];
        assert_eq!((first.task.as_str(), first.steps, first.files, first.read), ("Build it", 6, 1, 1));
        assert_eq!((first.additions, first.deletions, first.findings), (2, 2, 2));
        assert_eq!(first.checks, vec![Check { kind: "tests", ok: true, label: "4 tests passed".into() }]);
        assert_eq!((got[1].task.as_str(), got[1].outcome), ("Again", "stopped"));
    }

    #[test]
    fn only_this_captains_members_are_summed() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let row = |id: &str, parent: &str| -> store::Conversation {
            serde_json::from_value(json!({"id":id,"title":id,"created_at":"1","updated_at":"1","kind":"teammate","parent_id":parent,"instructions":"role:builder",
                "messages":[{"role":"user","content":"Go"},{"role":"assistant","content":"Went."}]})).unwrap()
        };
        store::with_conn(dir, |c| {
            store::save_conversation(c, &row("m1", "cap"))?;
            store::save_conversation(c, &row("m2", "other"))
        }).unwrap();
        let ask = json!({"member_ids":["m1","m2","gone"]});
        for _ in 0..2 {
            let got = team_summary(dir, "cap", &ask).unwrap();
            assert_eq!(got["members"].as_object().unwrap().len(), 1);
            assert_eq!(got["members"]["m1"]["role"], "builder");
            assert_eq!(got["members"]["m1"]["runs"][0]["report"], "Went.");
        }
    }
}
