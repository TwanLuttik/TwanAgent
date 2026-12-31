//! Shell commands that rewrite file contents. Every model shares this gate, so a
//! Python `write_text`, an in-place `sed`, or a redirect cannot stand in for edit_file.
//! Writes to temp folders and to the null and standard streams are allowed.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

/// Shell commands that rewrite file contents are refused.
pub fn refuse_shell_file_edit(command: &str) -> Result<()> {
    check(command, None)
}

/// Same gate, knowing the workspace. A workspace that lives in a temp folder stays protected.
pub fn refuse_shell_file_edit_in(workspace: &Path, command: &str) -> Result<()> {
    check(command, Some(workspace))
}

/// Same gate for a group of workspaces.
pub fn refuse_shell_file_edit_for(workspaces: &[&Path], command: &str) -> Result<()> {
    let mut guard = Guard::new(None);
    guard.workspace = workspaces.iter().flat_map(|dir| spellings(dir)).collect();
    verdict(&mut guard, command)
}

fn check(command: &str, workspace: Option<&Path>) -> Result<()> {
    verdict(&mut Guard::new(workspace), command)
}

fn verdict(guard: &mut Guard, command: &str) -> Result<()> {
    match guard.find(command) {
        Some(reason) => Err(Error::Other(format!(
            "run_command cannot edit files (blocked: {reason}). Use edit_file for changes or write_file to create a file. Shell output may go to a temp folder such as {}.",
            temp_hint()
        ))),
        None => Ok(()),
    }
}

fn temp_hint() -> &'static str {
    if cfg!(windows) {
        "%TEMP%"
    } else {
        "/tmp"
    }
}

fn clip(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= 80 {
        return line;
    }
    let mut out: String = line.chars().take(80).collect();
    out.push('…');
    out
}

struct Guard {
    temps: Vec<String>,
    workspace: Vec<String>,
    vars: HashMap<String, String>,
}

fn spellings(path: &Path) -> Vec<String> {
    let mut out = vec![crate::paths::slash_path(path)];
    if let Ok(real) = fs::canonicalize(path) {
        let real = crate::paths::slash_path(&real);
        if !out.contains(&real) {
            out.push(real);
        }
    }
    out
}

fn under(path: &str, root: &str) -> bool {
    crate::paths::is_under(Path::new(path), Path::new(root))
}

impl Guard {
    fn new(workspace: Option<&Path>) -> Self {
        let mut temps = spellings(&std::env::temp_dir());
        if cfg!(unix) {
            for dir in ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"] {
                if !temps.iter().any(|t| t == dir) {
                    temps.push(dir.into());
                }
            }
        }
        // A TMPDIR of `/` or the home folder would switch the gate off.
        let home = crate::paths::slash_path(&crate::capabilities::user_home());
        temps.retain(|dir| dir.len() > 3 && (home.is_empty() || !under(&home, dir)));
        let mut vars = HashMap::new();
        for key in ["TMPDIR", "TMP", "TEMP"] {
            if let Ok(value) = std::env::var(key) {
                vars.insert(key.to_string(), value);
            }
        }
        if let Some(dir) = crate::tool_paths::current_scratch() {
            vars.insert(crate::tool_paths::SCRATCH_VAR.into(), dir);
        }
        Self {
            temps,
            workspace: workspace.map(spellings).unwrap_or_default(),
            vars,
        }
    }

    fn find(&mut self, command: &str) -> Option<String> {
        let commands = lex(command);
        let runs_piped_code = commands
            .iter()
            .any(|cmd| cmd.piped_in && is_interpreter(cmd.name()));
        for cmd in &commands {
            self.learn_vars(cmd);
            for redirect in &cmd.redirects {
                if !self.allowed_target(&redirect.target) {
                    return Some(clip(&format!("{} {}", redirect.op, redirect.target)));
                }
            }
            let name = cmd.name();
            if let Some(at) = cmd.words.iter().position(|w| base(&w.text) == "tee") {
                if at == cmd.start || runs_other(name) {
                    for word in &cmd.words[at + 1..] {
                        if word.text.starts_with('-') || word.text.is_empty() {
                            continue;
                        }
                        if !self.allowed_target(&word.text) {
                            return Some(clip(&format!("tee {}", word.text)));
                        }
                    }
                }
            }
            if let Some(found) = self.inplace_editor(cmd) {
                return Some(found);
            }
            // `bash -c 'echo x > f'` hides a second script in one word.
            if matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh") {
                let args = &cmd.words[cmd.start + 1..];
                if let Some(flag) = args
                    .iter()
                    .position(|w| w.text.starts_with('-') && !w.text.starts_with("--") && w.text.ends_with('c'))
                {
                    if let Some(inner) = args.get(flag + 1) {
                        if let Some(found) = self.find(&inner.text) {
                            return Some(found);
                        }
                    }
                }
                for body in &cmd.heredocs {
                    if let Some(found) = self.find(body) {
                        return Some(found);
                    }
                }
            }
            let only_text = only_text(name) && !runs_piped_code;
            if !only_text {
                let code = cmd
                    .words
                    .iter()
                    .map(|w| w.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                if let Some(found) = self.file_api(&code) {
                    return Some(found);
                }
            }
            for body in &cmd.heredocs {
                // A heredoc written to a temp file is stored, not run.
                if name == "cat" && !cmd.piped_out && !cmd.redirects.is_empty() {
                    continue;
                }
                if let Some(found) = self.file_api(body) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn learn_vars(&mut self, cmd: &Simple) {
        let mut words = cmd.words.iter();
        let exporting = matches!(cmd.name(), "export" | "local" | "readonly" | "declare");
        for word in &mut words {
            if exporting && word.text == cmd.name() {
                continue;
            }
            let Some((key, value)) = word.text.split_once('=') else {
                if exporting {
                    continue;
                }
                break;
            };
            if !is_var_name(key) {
                break;
            }
            let value = self.expand(value);
            match value {
                Some(value) => self.vars.insert(key.into(), value),
                None => self.vars.remove(key),
            };
        }
    }

    /// Fill in known variables. `None` when one is unknown.
    fn expand(&self, raw: &str) -> Option<String> {
        let mut text = raw.to_string();
        if cfg!(windows) {
            for key in ["TEMP", "TMP", crate::tool_paths::SCRATCH_VAR] {
                if let Some(value) = self.vars.get(key) {
                    let needle = format!("%{key}%");
                    if let Some(at) = text.to_ascii_uppercase().find(&needle) {
                        text.replace_range(at..at + needle.len(), value);
                    }
                }
            }
        }
        let mut out = String::new();
        let mut rest = text.as_str();
        while let Some(at) = rest.find('$') {
            out.push_str(&rest[..at]);
            let after = &rest[at + 1..];
            if let Some(inner) = after.strip_prefix('(') {
                let end = inner.find(')')?;
                let call = inner[..end].trim();
                if call == "mktemp" || call.starts_with("mktemp ") {
                    out.push_str(&self.mktemp(call)?);
                } else if !out.is_empty() && out.contains('/') {
                    // `> /tmp/run-$(date +%s).log`
                    out.push('x');
                } else {
                    return None;
                }
                rest = &inner[end + 1..];
                continue;
            }
            let (key, tail) = if let Some(inner) = after.strip_prefix('{') {
                let end = inner.find('}')?;
                (&inner[..end], &inner[end + 1..])
            } else {
                let end = after
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(after.len());
                if end == 0 {
                    let len = after.chars().next().map(char::len_utf8).unwrap_or(0);
                    (&after[..len], &after[len..])
                } else {
                    (&after[..end], &after[end..])
                }
            };
            if let Some(value) = self.vars.get(key) {
                out.push_str(value);
            } else if let Some(value) = key
                .split_once(":-")
                .filter(|(name, _)| *name == "TMPDIR")
                .map(|(_, fallback)| fallback)
            {
                out.push_str(
                    self.vars
                        .get("TMPDIR")
                        .map(String::as_str)
                        .unwrap_or(value),
                );
            } else if out.contains('/') {
                out.push('x');
            } else {
                return None;
            }
            rest = tail;
        }
        out.push_str(rest);
        Some(out)
    }

    fn mktemp(&self, call: &str) -> Option<String> {
        let mut args = call.split_whitespace().skip(1);
        let mut dir = None;
        while let Some(arg) = args.next() {
            let arg = arg.trim_matches(['"', '\'']);
            if arg == "-p" || arg == "--tmpdir" {
                dir = Some(self.expand(args.next()?.trim_matches(['"', '\'']))?);
            } else if arg == "-t" {
                args.next();
            } else if arg.starts_with('-') {
                continue;
            } else if dir.is_none() {
                return self.expand(arg);
            }
        }
        let dir = dir.or_else(|| self.temps.first().cloned())?;
        Some(format!("{}/tmp.mktemp", dir.trim_end_matches('/')))
    }

    fn allowed_target(&self, raw: &str) -> bool {
        if raw.is_empty() {
            return true;
        }
        if matches!(
            raw,
            "/dev/null" | "/dev/stdout" | "/dev/stderr" | "/dev/tty" | "/dev/zero"
        ) || raw
            .strip_prefix("/dev/fd/")
            .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
        {
            return true;
        }
        if cfg!(windows) && raw.eq_ignore_ascii_case("nul") {
            return true;
        }
        self.expand(raw).is_some_and(|path| self.in_temp(&path))
    }

    fn in_temp(&self, raw: &str) -> bool {
        if raw.contains('`') {
            return false;
        }
        let path = crate::paths::slash_path(Path::new(raw));
        if path.split('/').any(|part| part == "..") {
            return false;
        }
        let inside = |path: &str| {
            self.temps
                .iter()
                .any(|dir| path.len() > dir.len() && under(path, dir))
                && !self.workspace.iter().any(|dir| under(path, dir))
        };
        if !inside(&path) {
            return false;
        }
        // A symlink in /tmp must not lead back into the project.
        let mut probe = PathBuf::from(&path);
        loop {
            if fs::symlink_metadata(&probe).is_ok() {
                let Ok(real) = fs::canonicalize(&probe) else {
                    return false;
                };
                let real = crate::paths::slash_path(&real);
                return self.temps.iter().any(|dir| under(&real, dir))
                    && !self.workspace.iter().any(|dir| under(&real, dir));
            }
            if !probe.pop() {
                return false;
            }
        }
    }

    fn inplace_editor(&self, cmd: &Simple) -> Option<String> {
        let at = cmd
            .words
            .iter()
            .enumerate()
            .skip(cmd.start)
            .find(|(i, w)| {
                (*i == cmd.start || !only_text(cmd.name()))
                    && matches!(base(&w.text), "sed" | "gsed" | "perl" | "ruby")
            })?
            .0;
        let editor = base(&cmd.words[at].text);
        let args = &cmd.words[at + 1..];
        let mut flag = None;
        let mut script_given = false;
        let mut operands = Vec::new();
        let mut i = 0;
        while i < args.len() {
            let arg = args[i].text.as_str();
            i += 1;
            if arg == "--" {
                operands.extend(args[i..].iter().map(|w| w.text.as_str()));
                break;
            }
            if is_inplace_flag(editor, arg) {
                flag.get_or_insert(arg);
                // BSD sed takes the backup suffix as the next word.
                if arg == "-i" && editor.ends_with("sed") {
                    if let Some(next) = args.get(i) {
                        if next.text.is_empty() || (next.quoted && next.text.starts_with('.')) {
                            i += 1;
                        }
                    }
                }
                if arg.ends_with('e') && !arg.starts_with("--") {
                    script_given = true;
                    i += 1;
                }
                continue;
            }
            if arg.starts_with("--expression") || arg.starts_with("--file") {
                script_given = true;
                if !arg.contains('=') {
                    i += 1;
                }
                continue;
            }
            if arg.starts_with('-') && arg.len() > 1 {
                if !arg.starts_with("--")
                    && (arg.ends_with('e') || arg.ends_with('E') && editor != "sed" || arg == "-f")
                {
                    script_given = true;
                    i += 1;
                }
                continue;
            }
            operands.push(arg);
        }
        let flag = flag?;
        let files = if script_given {
            &operands[..]
        } else {
            operands.get(1..).unwrap_or(&[])
        };
        if !files.is_empty() && files.iter().all(|file| self.allowed_target(file)) {
            return None;
        }
        Some(clip(&format!("{editor} {flag}")))
    }

    fn file_api(&self, code: &str) -> Option<String> {
        let mut opened_temp = false;
        for (at, _) in code.match_indices("open(") {
            let args = call_args(&code[at + 5..]);
            let Some(mode) = args.iter().find(|arg| is_write_mode(arg)) else {
                continue;
            };
            let receiver = receiver(&code[..at]);
            let target = if receiver.is_empty() || matches!(receiver.as_str(), "io" | "codecs" | "builtins" | "os") {
                args.first().cloned().unwrap_or_default()
            } else {
                receiver
            };
            if self.api_target_ok(code, &target, 0) {
                opened_temp = true;
            } else {
                return Some(clip(&format!("open({}, {})", args.first().cloned().unwrap_or_default(), mode)));
            }
        }
        for needle in ["writeFile(", "writeFileSync(", "writeTextFile(", "File.write(", "File.binwrite("] {
            for (at, _) in code.match_indices(needle) {
                let args = call_args(&code[at + needle.len()..]);
                let target = args.first().cloned().unwrap_or_default();
                if !self.api_target_ok(code, &target, 0) {
                    return Some(clip(&format!("{needle}{target})")));
                }
            }
        }
        for needle in ["write_text(", "write_bytes("] {
            for (at, _) in code.match_indices(needle) {
                let target = receiver(&code[..at]);
                if !self.api_target_ok(code, &target, 0) {
                    let dot = if target.is_empty() { "" } else { "." };
                    return Some(clip(&format!("{target}{dot}{needle})")));
                }
            }
        }
        for (at, _) in code.match_indices(".write(") {
            let target = receiver(&code[..at + 1]);
            let lower = target.to_ascii_lowercase();
            let stream = [
                "stdout", "stderr", "stdin", "stdout.buffer", "stderr.buffer", "stdin.buffer",
                "wfile", "socket", "sock",
            ]
            .iter()
            .any(|s| lower == *s || lower.ends_with(&format!(".{s}")));
            if stream || lower.ends_with("stdout") || lower.ends_with("stderr") {
                continue;
            }
            if target == "File" {
                continue;
            }
            // The handle came from an `open` that was already checked.
            if opened_temp {
                continue;
            }
            if self.api_target_ok(code, &target, 0) {
                continue;
            }
            return Some(clip(&format!("{target}.write()")));
        }
        None
    }

    /// Whether a Python or JavaScript expression names a temp path.
    fn api_target_ok(&self, code: &str, expr: &str, depth: u8) -> bool {
        let expr = expr.trim();
        if expr.is_empty() || depth > 3 || expr.contains("..") {
            return false;
        }
        if let Some(lit) = string_literal(expr) {
            let lit = lit.replace("${", "$").replace('}', "");
            return self.allowed_target(&lit) && !lit.is_empty();
        }
        for marker in ["gettempdir()", "tmpdir()", "mkdtemp(", "mktemp(", "mkstemp(", "mkdtempSync(", "NamedTemporaryFile("] {
            if expr.contains(marker) {
                return true;
            }
        }
        if self.vars.contains_key(crate::tool_paths::SCRATCH_VAR)
            && [
                "os.environ[\"SCRATCH\"]", "os.environ['SCRATCH']", "os.getenv(\"SCRATCH\")",
                "os.getenv('SCRATCH')", "os.environ.get(\"SCRATCH\")", "os.environ.get('SCRATCH')",
                "process.env.SCRATCH",
            ]
            .iter()
            .any(|marker| expr.starts_with(marker))
        {
            return true;
        }
        // Path("/tmp/x"), path.join(os.tmpdir(), "x"), base / "x", base + "/x"
        let head = expr
            .trim_start_matches("pathlib.")
            .trim_start_matches("os.path.")
            .trim_start_matches("path.")
            .trim_start_matches("Path(")
            .trim_start_matches("PurePath(")
            .trim_start_matches("join(")
            .trim_start_matches("str(")
            .trim_start_matches('(')
            .trim_start();
        if head.len() != expr.len() {
            let first = call_args(head).into_iter().next().unwrap_or_default();
            return self.api_target_ok(code, &first, depth + 1);
        }
        if let Some(lit) = leading_literal(expr) {
            return !lit.is_empty() && self.allowed_target(lit);
        }
        let end = expr
            .find(|c: char| !(c.is_alphanumeric() || c == '_'))
            .unwrap_or(expr.len());
        let name = &expr[..end];
        let rest = expr[end..].trim_start();
        if name.is_empty() || !(rest.is_empty() || rest.starts_with('/') || rest.starts_with('+') || rest.starts_with(".joinpath(")) {
            return false;
        }
        let values = assignments(code, name);
        !values.is_empty()
            && values
                .iter()
                .all(|value| self.api_target_ok(code, value, depth + 1))
    }
}

fn is_var_name(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(|c: char| c.is_ascii_digit())
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn base(word: &str) -> &str {
    word.rsplit('/').next().unwrap_or(word)
}

/// Commands that run another command named in their arguments.
fn runs_other(name: &str) -> bool {
    matches!(
        name,
        "sudo" | "env" | "xargs" | "find" | "fd" | "nohup" | "time" | "exec" | "command"
            | "nice" | "timeout" | "gtimeout" | "caffeinate" | "doas" | "watch" | "parallel"
            | "stdbuf" | "noglob" | "builtin" | "mise" | "direnv" | "nix" | "docker" | "uv"
            | "poetry" | "bundle" | "npx" | "pnpm" | "yarn" | "bunx"
    )
}

fn is_interpreter(name: &str) -> bool {
    name.starts_with("python")
        || matches!(name, "node" | "ruby" | "perl" | "deno" | "bun" | "sh" | "bash" | "zsh" | "tsx" | "osascript")
}

/// Commands whose arguments are text to find or print, not code to run.
fn only_text(name: &str) -> bool {
    matches!(
        name,
        "rg" | "grep" | "egrep" | "fgrep" | "ag" | "ack" | "echo" | "printf" | "git" | "gh"
            | "cat" | "sed" | "gsed" | "ls" | "man" | "which" | "head" | "tail" | "wc" | "jq"
    )
}

fn is_inplace_flag(editor: &str, flag: &str) -> bool {
    if flag == "--in-place" || flag.starts_with("--in-place=") {
        return true;
    }
    let Some(body) = flag.strip_prefix('-') else {
        return false;
    };
    if body.is_empty() || body.starts_with('-') {
        return false;
    }
    let sed = editor.ends_with("sed");
    for c in body.chars() {
        match c {
            'i' => return true,
            // The rest of the word is this flag's value: `-Mstrict`, `-Ilib`, `-rjson`.
            'e' | 'f' if sed => return false,
            'e' | 'E' | 'M' | 'm' | 'I' | 'F' | 'C' | 'd' | 'D' | 'x' if !sed => return false,
            'r' | 'K' if editor == "ruby" => return false,
            c if c.is_ascii_alphanumeric() => {}
            _ => return false,
        }
    }
    false
}

fn is_write_mode(arg: &str) -> bool {
    let arg = arg.trim();
    let arg = arg
        .strip_prefix("mode")
        .map(str::trim_start)
        .and_then(|rest| rest.strip_prefix('='))
        .unwrap_or(arg)
        .trim();
    matches!(
        string_literal(arg),
        Some("w" | "w+" | "wb" | "wb+" | "w+b" | "wt" | "a" | "a+" | "ab" | "at" | "x" | "xb" | "r+" | "r+b" | "rb+")
    )
}

fn string_literal(expr: &str) -> Option<&str> {
    let lit = leading_literal(expr)?;
    let body = expr.trim_start_matches(['r', 'f', 'b', 'u']);
    (body.len() == lit.len() + 2).then_some(lit)
}

fn leading_literal(expr: &str) -> Option<&str> {
    let body = expr.trim_start_matches(['r', 'f', 'b', 'u']);
    if expr.len() - body.len() > 2 {
        return None;
    }
    let quote = body.chars().next().filter(|c| matches!(c, '"' | '\'' | '`'))?;
    let inner = &body[1..];
    let end = inner.find(quote)?;
    Some(&inner[..end])
}

/// Top-level arguments of a call, given the text after its `(`.
fn call_args(text: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut current = String::new();
    for c in text.chars().take(600) {
        if let Some(q) = quote {
            current.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' | '`' => {
                quote = Some(c);
                current.push(c);
            }
            '(' | '[' | '{' => {
                depth += 1;
                current.push(c);
            }
            ')' if depth == 0 => break,
            ')' | ']' | '}' => {
                depth -= 1;
                current.push(c);
            }
            ',' if depth == 0 => {
                args.push(current.trim().to_string());
                current.clear();
                if args.len() >= 4 {
                    return args;
                }
            }
            _ => current.push(c),
        }
    }
    if !current.trim().is_empty() {
        args.push(current.trim().to_string());
    }
    args
}

/// The expression before a trailing `.`, such as `sys.stdout` or `Path("a")`.
fn receiver(before: &str) -> String {
    let Some(before) = before.strip_suffix('.') else {
        return String::new();
    };
    let chars: Vec<char> = before.chars().rev().take(300).collect();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    let mut taken = 0;
    for &c in &chars {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            taken += 1;
            continue;
        }
        match c {
            ')' | ']' => depth += 1,
            '(' | '[' if depth > 0 => depth -= 1,
            '"' | '\'' if depth > 0 => quote = Some(c),
            _ if depth > 0 => {}
            c if c.is_alphanumeric() || matches!(c, '_' | '.' | '$') => {}
            _ => break,
        }
        taken += 1;
    }
    chars[..taken].iter().rev().collect()
}

/// Right-hand sides of `name = ...` in a script.
fn assignments(code: &str, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (at, _) in code.match_indices(name) {
        let prev = code[..at].chars().next_back();
        if prev.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '.') {
            continue;
        }
        let rest = code[at + name.len()..].trim_start_matches([' ', '\t']);
        let Some(value) = rest.strip_prefix('=') else {
            continue;
        };
        if value.starts_with('=') {
            continue;
        }
        let value = value.split(['\n', ';']).next().unwrap_or("").trim();
        out.push(value.to_string());
    }
    out
}

#[derive(Default, Debug)]
struct Word {
    text: String,
    quoted: bool,
}

#[derive(Debug)]
struct Redirect {
    op: String,
    target: String,
}

#[derive(Default, Debug)]
struct Simple {
    words: Vec<Word>,
    redirects: Vec<Redirect>,
    heredocs: Vec<String>,
    /// Index of the command word, after assignments and keywords.
    start: usize,
    piped_in: bool,
    piped_out: bool,
}

impl Simple {
    fn name(&self) -> &str {
        self.words.get(self.start).map(|w| base(&w.text)).unwrap_or("")
    }

    fn finish(mut self) -> Self {
        self.start = self
            .words
            .iter()
            .position(|w| {
                let t = w.text.as_str();
                let assigns = t.split_once('=').is_some_and(|(k, _)| is_var_name(k));
                !assigns
                    && !matches!(t, "if" | "then" | "else" | "elif" | "do" | "while" | "until" | "!" | "{" | "}" | "time")
            })
            .unwrap_or(self.words.len());
        self
    }
}

struct Lexer {
    chars: Vec<char>,
    i: usize,
    out: Vec<Simple>,
    cmd: Simple,
    word: Word,
    in_word: bool,
    /// A redirect operator waiting for its target.
    pending: Option<String>,
    /// Heredocs opened on this line: (command index, delimiter).
    heredocs: Vec<(usize, String)>,
}

impl Lexer {
    fn peek(&self, n: usize) -> char {
        self.chars.get(self.i + n).copied().unwrap_or('\0')
    }

    fn end_word(&mut self) {
        if !self.in_word {
            return;
        }
        let word = std::mem::take(&mut self.word);
        self.in_word = false;
        match self.pending.take() {
            Some(op) if op == "<" => {}
            Some(op) if op.ends_with(">&") => {
                let fd = word.text == "-" || word.text.chars().all(|c| c.is_ascii_digit());
                if !fd {
                    self.cmd.redirects.push(Redirect { op, target: word.text });
                }
            }
            Some(op) => self.cmd.redirects.push(Redirect { op, target: word.text }),
            None => self.cmd.words.push(word),
        }
    }

    fn end_cmd(&mut self, pipe: bool) {
        self.end_word();
        self.pending = None;
        let mut cmd = std::mem::take(&mut self.cmd);
        if cmd.words.is_empty() && cmd.redirects.is_empty() {
            cmd.piped_in = pipe || cmd.piped_in;
            self.cmd = cmd;
            return;
        }
        cmd.piped_out = pipe;
        self.out.push(cmd.finish());
        self.cmd.piped_in = pipe;
    }

    fn push(&mut self, c: char) {
        self.word.text.push(c);
        self.in_word = true;
    }

    /// Copy a balanced `$( ... )` or `${ ... }` into the current word.
    fn take_group(&mut self, open: char, close: char) {
        let mut depth = 0;
        while self.i < self.chars.len() {
            let c = self.chars[self.i];
            self.i += 1;
            self.push(c);
            if c == open {
                depth += 1;
            } else if c == close {
                depth -= 1;
                if depth == 0 {
                    return;
                }
            }
        }
    }

    fn read_heredocs(&mut self) {
        for (index, delim) in std::mem::take(&mut self.heredocs) {
            let mut body = String::new();
            let begin = self.i;
            let mut closed = false;
            while self.i < self.chars.len() {
                let from = self.i;
                while self.i < self.chars.len() && self.chars[self.i] != '\n' {
                    self.i += 1;
                }
                let line: String = self.chars[from..self.i].iter().collect();
                if self.i < self.chars.len() {
                    self.i += 1;
                }
                if line.trim() == delim {
                    closed = true;
                    break;
                }
                body.push_str(&line);
                body.push('\n');
            }
            if !closed {
                // Not a heredoc after all, such as `$((1 << n))`.
                self.i = begin;
                return;
            }
            if let Some(cmd) = self.out.get_mut(index) {
                cmd.heredocs.push(body);
            }
        }
    }
}

fn lex(command: &str) -> Vec<Simple> {
    let mut lx = Lexer {
        chars: command.chars().collect(),
        i: 0,
        out: Vec::new(),
        cmd: Simple::default(),
        word: Word::default(),
        in_word: false,
        pending: None,
        heredocs: Vec::new(),
    };
    let mut nested: Vec<String> = Vec::new();
    while lx.i < lx.chars.len() {
        let c = lx.chars[lx.i];
        match c {
            '\'' => {
                lx.i += 1;
                lx.in_word = true;
                lx.word.quoted = true;
                while lx.i < lx.chars.len() && lx.chars[lx.i] != '\'' {
                    let ch = lx.chars[lx.i];
                    lx.push(ch);
                    lx.i += 1;
                }
                lx.i += 1;
            }
            '"' => {
                lx.i += 1;
                lx.in_word = true;
                lx.word.quoted = true;
                while lx.i < lx.chars.len() {
                    let ch = lx.chars[lx.i];
                    if ch == '\\' && !cfg!(windows) {
                        let next = lx.peek(1);
                        if matches!(next, '"' | '\\' | '$' | '`') {
                            lx.push(next);
                            lx.i += 2;
                            continue;
                        }
                        if next == '\n' {
                            lx.i += 2;
                            continue;
                        }
                    }
                    lx.i += 1;
                    if ch == '"' {
                        break;
                    }
                    lx.push(ch);
                }
            }
            '\\' if !cfg!(windows) => {
                let next = lx.peek(1);
                lx.i += 2;
                if next != '\n' && next != '\0' {
                    lx.push(next);
                }
            }
            '#' if !lx.in_word => {
                while lx.i < lx.chars.len() && lx.chars[lx.i] != '\n' {
                    lx.i += 1;
                }
            }
            '$' if lx.peek(1) == '(' => {
                lx.push('$');
                lx.i += 1;
                let from = lx.i + 1;
                lx.take_group('(', ')');
                let to = lx.i.saturating_sub(1).max(from);
                let inner: String = lx.chars[from..to.min(lx.chars.len())].iter().collect();
                if !inner.starts_with('(') {
                    nested.push(inner);
                }
            }
            '$' if lx.peek(1) == '{' => {
                lx.push('$');
                lx.i += 1;
                lx.take_group('{', '}');
            }
            '(' if lx.peek(1) == '(' && !lx.in_word => {
                lx.take_group('(', ')');
                lx.end_word();
            }
            ' ' | '\t' | '\r' => {
                lx.end_word();
                lx.i += 1;
            }
            '\n' => {
                lx.end_cmd(false);
                lx.i += 1;
                lx.read_heredocs();
            }
            ';' | '(' | ')' | '`' => {
                lx.end_cmd(false);
                lx.i += 1;
            }
            '|' => {
                if lx.peek(1) == '|' {
                    lx.end_cmd(false);
                    lx.i += 2;
                } else {
                    lx.end_cmd(true);
                    lx.i += if lx.peek(1) == '&' { 2 } else { 1 };
                }
            }
            '&' if lx.peek(1) == '>' => {
                lx.end_word();
                lx.i += 2;
                let mut op = String::from("&>");
                if lx.peek(0) == '>' {
                    op.push('>');
                    lx.i += 1;
                }
                lx.pending = Some(op);
            }
            '&' => {
                lx.end_cmd(false);
                lx.i += if lx.peek(1) == '&' { 2 } else { 1 };
            }
            '<' => {
                if lx.peek(1) == '<' && lx.peek(2) == '<' {
                    lx.end_word();
                    lx.i += 3;
                    continue;
                }
                if lx.peek(1) == '<' {
                    lx.end_word();
                    lx.i += 2;
                    if lx.peek(0) == '-' {
                        lx.i += 1;
                    }
                    while matches!(lx.peek(0), ' ' | '\t') {
                        lx.i += 1;
                    }
                    let mut delim = String::new();
                    while lx.i < lx.chars.len() {
                        let ch = lx.chars[lx.i];
                        if ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | '>' | '<' | ')') {
                            break;
                        }
                        if !matches!(ch, '\'' | '"' | '\\') {
                            delim.push(ch);
                        }
                        lx.i += 1;
                    }
                    if !delim.is_empty() {
                        lx.heredocs.push((lx.out.len(), delim));
                    }
                    continue;
                }
                if lx.peek(1) == '(' {
                    lx.end_word();
                    lx.i += 1;
                    let from = lx.i + 1;
                    lx.take_group('(', ')');
                    let to = lx.i.saturating_sub(1).max(from);
                    nested.push(lx.chars[from..to.min(lx.chars.len())].iter().collect());
                    lx.end_word();
                    continue;
                }
                lx.end_word();
                lx.i += 1;
                if lx.peek(0) == '&' {
                    lx.i += 1;
                }
                lx.pending = Some("<".into());
            }
            '>' => {
                let prev = if lx.i > 0 { lx.chars[lx.i - 1] } else { ' ' };
                // `a => b`, `a -> b`, `a >= b` in loose text.
                if lx.peek(1) == '=' || prev == '-' || prev == '=' {
                    lx.push('>');
                    lx.i += 1;
                    continue;
                }
                if lx.peek(1) == '(' {
                    lx.end_word();
                    lx.i += 1;
                    let from = lx.i + 1;
                    lx.take_group('(', ')');
                    let to = lx.i.saturating_sub(1).max(from);
                    nested.push(lx.chars[from..to.min(lx.chars.len())].iter().collect());
                    lx.end_word();
                    continue;
                }
                let mut op = String::new();
                if lx.in_word && !lx.word.quoted && lx.word.text.chars().all(|c| c.is_ascii_digit()) {
                    op = std::mem::take(&mut lx.word).text;
                    lx.in_word = false;
                } else {
                    lx.end_word();
                }
                op.push('>');
                lx.i += 1;
                if matches!(lx.peek(0), '>' | '|' | '&' | '!') {
                    op.push(lx.peek(0));
                    lx.i += 1;
                }
                lx.pending = Some(op);
            }
            _ => {
                lx.push(c);
                lx.i += 1;
            }
        }
    }
    lx.end_cmd(false);
    let mut out = lx.out;
    for inner in nested {
        out.extend(lex(&inner));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(command: &str) {
        refuse_shell_file_edit(command).unwrap_or_else(|err| panic!("{command}: {err}"));
    }

    fn refused(command: &str) -> String {
        match refuse_shell_file_edit(command) {
            Ok(()) => panic!("should refuse: {command}"),
            Err(err) => err.to_string(),
        }
    }

    #[test]
    fn the_shell_cannot_rewrite_a_file_for_any_model() {
        for command in [
            "python3 - << 'PY'\nfrom pathlib import Path\np = Path('a.ts')\np.write_text(text)\nPY\n",
            "python3 -c 'open(\"a.txt\",\"w\").write(\"x\")'",
            "python3 -c 'Path(\"a.ts\").write_bytes(b\"x\")'",
            "node -e 'fs.writeFileSync(\"a\",\"b\")'",
            "ruby -e 'File.write(\"a\",\"b\")'",
            "sed -i 's/a/b/' file.txt",
            "sed -i '' 's/a/b/' file.txt",
            "sed -i.bak 's/a/b/' file.txt",
            "sed --in-place 's/a/b/' file.txt",
            "sed -e 's/a;b/c/' -i file.txt",
            "find . -name x -exec sed -i s/a/b/ {} +",
            "perl -pi -e 's/a/b/' file.txt",
            "perl -0pi -e 's/a/b/' file.txt",
            "ruby -i -pe 'gsub(/a/,\"b\")' file.txt",
            "echo hi > out.txt",
            "echo hi >out.txt",
            "echo hi >> out.txt",
            "echo hi 2> err.txt",
            "echo hi &> out.txt",
            "echo hi > \"out.txt\"",
            "echo hi > $OUT",
            "echo hi | tee out.txt",
            "echo hi | tee -a out.txt",
            "cat <<EOF > out.txt\nhi\nEOF",
            "x=$(echo hi > out.txt)",
            "op run -- sed -i s/a/b/ f",
            "echo hi 2>&out.txt",
            "bash -c 'echo hi > out.txt'",
            "echo 'open(\"a\",\"w\")' | python3",
            "python3 -c 'f.write(1)'",
        ] {
            let err = refused(command);
            assert!(err.contains("edit_file") && err.contains("write_file"), "{command}: {err}");
        }
        for command in [
            "echo hello",
            "ls 2>&1",
            "ls >&2",
            "echo hi > /dev/null",
            "echo hi &> /dev/null",
            "cd - >/dev/null; ls",
            "sed 's/a/b/' file.txt",
            "perl -pe 's/a/b/' file.txt",
            "perl -Mstrict -e 'print 1'",
            "ruby -rjson -e 'puts 1'",
            "python3 -c 'print(1 > 0)'",
            "python3 - << 'PY'\nprint(1 > 0)\nPY\n",
            "echo \"a > b\"",
            "git status",
            "cargo test",
            "foo >= 1",
            "a -> b",
            "a => b",
            "sed -n 1,50p a.ts; rg -i foo",
            "sed -n 1,50p a.ts\nrg -i foo",
            "sed -n 1,50p a.ts|rg -i foo",
            "sed -n 1,50p a.ts&&rg -i foo",
            "rg -n 'write_text(' src",
            "python3 -c 'import sys; sys.stdout.write(\"x\"); sys.stderr.write(\"y\")'",
            "python3 -c 'import sys; sys.stdout.buffer.write(b\"x\")'",
            "node -e 'process.stdout.write(\"x\")'",
            "python3 -c 'd = open(\"f\").read(); print(d.count(\"a\"))'",
            "python3 -c 'open(\"/dev/stdout\",\"w\").write(\"x\")'",
            "# don't > worry\necho ok",
            "echo $((2 > 1))",
            "diff <(ls a) <(ls b)",
            "cat <<'EOF'\nhéllo wörld\nEOF\necho done",
        ] {
            allowed(command);
        }
    }

    #[test]
    fn the_error_names_what_was_blocked() {
        assert!(refused("npm test > build.log 2>&1").contains("> build.log"));
        assert!(refused("sed -i s/a/b/ f").contains("sed -i"));
        assert!(refused("ls | tee out.txt").contains("tee out.txt"));
        assert!(refused("python3 -c 'p.write_text(1)'").contains("p.write_text("));
    }

    #[cfg(unix)]
    #[test]
    fn temp_folders_accept_shell_writes() {
        for command in [
            "cargo test > /tmp/ta-guard.log 2>&1; tail /tmp/ta-guard.log",
            "cargo test >> \"/tmp/ta-guard.log\"",
            "cargo test 2>&1 | tee /tmp/ta-guard.log",
            "cat > /tmp/ta-guard.md <<'EOF'\n# a > b\np.write_text(x)\nEOF",
            "LOG=/tmp/ta-guard.log; make > \"$LOG\"",
            "D=$(mktemp -d); echo hi > $D/a.txt",
            "echo hi > ${TMPDIR:-/tmp}/ta-guard.txt",
            "echo hi > /tmp/ta-$USER.log",
            "python3 -c 'open(\"/tmp/ta-guard\",\"w\").write(\"x\")'",
            "python3 - <<'PY'\nfrom pathlib import Path\nout = Path('/tmp/ta-guard')\nout.write_text('x')\nwith open('/tmp/ta-guard2', 'w') as f:\n    f.write('y')\nPY",
            "node -e 'fs.writeFileSync(\"/tmp/ta-guard\",\"b\")'",
            "sed -i '' 's/a/b/' /tmp/ta-guard.txt",
            "sed -i 's/a/b/' /tmp/ta-guard.txt",
        ] {
            allowed(command);
        }
        for command in [
            "echo hi > /tmp/../etc/x",
            "echo hi > /tmpfoo/x",
            "LOG=/tmp/a; LOG=src/a; echo hi > $LOG",
            "sed -i 's/a/b/' /tmp/a src/b",
            "python3 - <<'PY'\nopen('/tmp/a','w')\nopen('src/b','w')\nPY",
            "python3 - <<'PY'\np = Path('/tmp/a')\np = Path('src/b')\np.write_text('x')\nPY",
        ] {
            refused(command);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_workspace_inside_temp_stays_protected() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("a.txt");
        let command = format!("echo hi > {}", target.display());
        assert!(refuse_shell_file_edit_in(dir.path(), &command).is_err());
        let other = tempfile::tempdir().unwrap();
        let link = other.path().join("link");
        std::os::unix::fs::symlink(dir.path(), &link).unwrap();
        let command = format!("echo hi > {}/a.txt", link.display());
        assert!(refuse_shell_file_edit_in(dir.path(), &command).is_err());
    }
}
