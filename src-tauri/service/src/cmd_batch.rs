//! Multiline `cmd.exe` commands, run as a batch file.
//!
//! A batch file that starts another batch file without `call` never comes back. Which
//! program a name means can change while the script runs, so every external command gets
//! `call`. That works for `.exe` files too and keeps their exit code. A marker written on
//! the last line shows whether the script reached its end.

use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

const BUILTINS: &[&str] = &[
    "assoc", "break", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir", "echo", "endlocal",
    "erase", "exit", "for", "ftype", "goto", "if", "md", "mkdir", "mklink", "move", "path", "pause", "popd",
    "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir", "set", "setlocal", "shift", "start", "time",
    "title", "type", "ver", "verify", "vol",
];

pub(crate) struct Script {
    pub body: String,
    /// False when the script may end early on purpose.
    pub reaches_end: bool,
}

fn refuse<T>(line: &str, why: &str) -> Result<T> {
    let shown: String = line.trim().chars().take(120).collect();
    Err(Error::Other(format!(
        "cannot run this multiline command safely in cmd.exe ({why}): {shown}. Put `call` before batch files yourself, or run the commands separately."
    )))
}

fn is_sep(c: char) -> bool {
    matches!(c, ' ' | '\t' | ',' | ';' | '=')
}

/// `None` for a single line, which `cmd /C` runs as it is.
pub(crate) fn script(command: &str, marker: &str, find: &dyn Fn(&str) -> Option<PathBuf>) -> Result<Option<Script>> {
    let raw: Vec<&str> = command.lines().map(str::trim_end).collect();
    if raw.iter().filter(|line| !line.trim().is_empty()).count() <= 1 {
        return Ok(None);
    }
    let mut lines = Vec::new();
    let mut held = String::new();
    for line in raw {
        held.push_str(line);
        if held.chars().rev().take_while(|c| *c == '^').count() % 2 == 1 {
            held.pop();
            continue;
        }
        lines.push(std::mem::take(&mut held));
    }
    if !held.is_empty() {
        lines.push(held);
    }
    let mut body = String::from("@echo off\r\n");
    if !command.is_ascii() || !marker.is_ascii() {
        body.push_str("chcp 65001 >nul\r\n");
    }
    let mut state = State { find, exits: false, depth: 0, moved: false };
    for line in &lines {
        let chars: Vec<char> = double_loop_vars(line).chars().collect();
        let mut at = Vec::new();
        let start = skip(&chars, 0);
        if chars.get(start) != Some(&':') {
            let mut end = state.list(&chars, start, &mut at)?;
            // A `)` here closes a block opened on an earlier line.
            while chars.get(end) == Some(&')') {
                state.depth -= 1;
                end = state.otherwise(&chars, end + 1, &mut at)?;
                if matches!(chars.get(end), Some('&' | '|')) {
                    end = state.list(&chars, end, &mut at)?;
                }
            }
        }
        let mut last = 0;
        for i in at {
            body.extend(&chars[last..i]);
            body.push_str("call ");
            last = i;
        }
        body.extend(&chars[last..]);
        body.push_str("\r\n");
    }
    if state.depth > 0 {
        return refuse(command, "a parenthesis is not closed");
    }
    let marker = marker.replace('%', "%%");
    body.push_str(&format!("\r\nset \"_TWAN_RC=%ERRORLEVEL%\"\r\ntype nul > \"{marker}\"\r\nexit /b %_TWAN_RC%\r\n"));
    Ok(Some(Script { body, reaches_end: !state.exits }))
}

/// `for %i in …` at the prompt is `for %%i in …` in a batch file.
fn double_loop_vars(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    let has_for = lower.match_indices("for").any(|(i, _)| {
        let before = lower[..i].chars().next_back();
        let after = lower[i + 3..].chars().next();
        before.is_none_or(|c| c.is_whitespace() || "(&|@".contains(c)) && after.is_some_and(|c| c.is_whitespace() || c == '/')
    });
    if !has_for {
        return line.to_string();
    }
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::new();
    for (i, &c) in chars.iter().enumerate() {
        out.push(c);
        if c == '%' && (i == 0 || chars[i - 1] != '%') {
            let mut j = i + 1;
            if chars.get(j) == Some(&'~') {
                j += 1;
                while chars.get(j).is_some_and(|n| n.is_ascii_alphabetic()) && chars.get(j + 1).is_some_and(|n| n.is_ascii_alphabetic()) {
                    j += 1;
                }
            }
            let lone = chars.get(j).is_some_and(|n| n.is_ascii_alphabetic())
                && !chars.get(j + 1).is_some_and(|n| n.is_ascii_alphanumeric() || *n == '%' || *n == '_');
            if lone {
                out.push('%');
            }
        }
    }
    out
}

fn skip(s: &[char], mut i: usize) -> usize {
    while s.get(i).is_some_and(|c| is_sep(*c) || *c == '@') {
        i += 1;
    }
    i
}

fn text(s: &[char], a: usize, b: usize) -> String {
    s[a..b].iter().collect()
}

/// End of one word, honoring quotes and carets.
fn word_end(s: &[char], mut i: usize, stop: &str) -> usize {
    let mut quoted = false;
    while let Some(&c) = s.get(i) {
        if c == '"' {
            quoted = !quoted;
        } else if !quoted {
            if c == '^' {
                i += 2;
                continue;
            }
            if c.is_whitespace() || stop.contains(c) {
                break;
            }
        }
        i += 1;
    }
    i.min(s.len())
}

fn blank(s: &[char], mut i: usize) -> usize {
    while s.get(i).is_some_and(|c| c.is_whitespace()) {
        i += 1;
    }
    i
}

fn next_word(s: &[char], i: usize) -> (usize, usize) {
    let a = blank(s, i);
    (a, word_end(s, a, "&|"))
}

/// Past a redirection that starts at `i`.
fn redirection(s: &[char], mut i: usize) -> Option<usize> {
    let mut j = i;
    if s.get(j).is_some_and(|c| c.is_ascii_digit()) && matches!(s.get(j + 1), Some('<' | '>')) {
        j += 1;
    }
    if !matches!(s.get(j), Some('<' | '>')) {
        return None;
    }
    i = j + 1;
    if s.get(i) == Some(&'>') {
        i += 1;
    }
    if s.get(i) == Some(&'&') {
        return Some(word_end(s, i + 1, ")&|<>"));
    }
    Some(word_end(s, blank(s, i), ")&|<>"))
}

struct State<'a> {
    find: &'a dyn Fn(&str) -> Option<PathBuf>,
    exits: bool,
    depth: usize,
    moved: bool,
}

impl State<'_> {
    /// Commands joined by `&`, `&&`, `||`, and `|`. Returns where an unmatched `)` is.
    fn list(&mut self, s: &[char], mut i: usize, at: &mut Vec<usize>) -> Result<usize> {
        let mut piped = false;
        loop {
            i = skip(s, i);
            let Some(&c) = s.get(i) else { return Ok(i) };
            if c == ')' {
                if self.depth == 0 {
                    return refuse(&text(s, 0, s.len()), "unexpected )");
                }
                return Ok(i);
            }
            let mark = at.len();
            let end = self.command(s, i, at)?;
            let (next, pipe) = match (s.get(end), s.get(end + 1)) {
                (Some('&'), Some('&')) | (Some('|'), Some('|')) => (Some(end + 2), false),
                (Some('&'), _) => (Some(end + 1), false),
                (Some('|'), _) => (Some(end + 1), true),
                _ => (None, false),
            };
            // Each side of a pipe runs in a cmd.exe of its own.
            if pipe || piped {
                at.truncate(mark);
            }
            piped = pipe;
            match next {
                Some(n) => i = n,
                None => return Ok(end),
            }
        }
    }

    fn command(&mut self, s: &[char], mut i: usize, at: &mut Vec<usize>) -> Result<usize> {
        while let Some(after) = redirection(s, i) {
            i = skip(s, after);
        }
        if i >= s.len() {
            return Ok(i);
        }
        if s[i] == '(' {
            self.depth += 1;
            let end = self.list(s, i + 1, at)?;
            return Ok(if s.get(end) == Some(&')') { self.close(s, end) } else { end });
        }
        let end = word_end(s, i, ")&|<>");
        let word = text(s, i, end);
        let plain = word.replace('"', "");
        let lower = plain.to_ascii_lowercase();
        // `cd..`, `echo.`, `dir/b` are builtins with something attached.
        let head: &str = if word.starts_with('"') {
            ""
        } else {
            lower.split(['/', '.', '\\', '(', '+', '[', ']', ':', ',', ';', '=']).next().unwrap_or("")
        };
        let attached_ok = BUILTINS.contains(&head) && !(lower[head.len()..].starts_with('\\') || lower.ends_with(".bat") || lower.ends_with(".cmd") || lower.ends_with(".exe"));
        if attached_ok {
            match head {
                "rem" => return Ok(s.len()),
                "if" => return self.branch(s, i + 2, at),
                "for" => return self.each(s, i + 3, at),
                "exit" => self.exits = true,
                "cd" | "chdir" | "pushd" | "popd" | "path" | "call" => self.moved = true,
                "set" if text(s, end, s.len()).to_ascii_lowercase().contains("path") => self.moved = true,
                "goto" => {
                    let (a, b) = next_word(s, end);
                    if text(s, a, b).trim_start_matches(':').eq_ignore_ascii_case("eof") {
                        self.exits = true;
                    }
                }
                _ => {}
            }
            return Ok(self.tail(s, end));
        }
        let stop = self.tail(s, end);
        let drive = plain.len() == 2 && plain.ends_with(':');
        if plain.is_empty() || drive {
            return Ok(stop);
        }
        let args = &s[end..stop];
        if has_caret(args) || word.contains('^') {
            // `call` doubles carets, so decide by what the name means now.
            if self.moved {
                return refuse(&text(s, i, stop), "it uses ^ after the folder or PATH may have changed");
            }
            let found = if plain.contains('%') { None } else { (self.find)(&plain) };
            match found.as_deref().and_then(Path::extension).map(|e| e.to_string_lossy().to_ascii_lowercase()).as_deref() {
                Some("exe" | "com") => return Ok(stop),
                Some("bat" | "cmd") => {}
                _ => return refuse(&text(s, i, stop), "it uses ^ and the program could not be found"),
            }
        }
        at.push(i);
        Ok(stop)
    }

    fn close(&mut self, s: &[char], end: usize) -> usize {
        self.depth -= 1;
        self.tail(s, end + 1)
    }

    /// Up to the operator or closing parenthesis that ends this command.
    fn tail(&self, s: &[char], mut i: usize) -> usize {
        let mut quoted = false;
        while let Some(&c) = s.get(i) {
            match c {
                '"' => quoted = !quoted,
                _ if quoted => {}
                '^' => i += 1,
                '>' | '<' if s.get(i + 1) == Some(&'&') => i += 1,
                '&' | '|' => return i,
                ')' if self.depth > 0 => return i,
                _ => {}
            }
            i += 1;
        }
        s.len()
    }

    fn branch(&mut self, s: &[char], mut i: usize, at: &mut Vec<usize>) -> Result<usize> {
        let line = || text(s, 0, s.len());
        let lower = |a: usize, b: usize| text(s, a, b).to_ascii_lowercase();
        let (mut a, mut b) = next_word(s, i);
        if lower(a, b) == "/i" {
            (a, b) = next_word(s, b);
        }
        if lower(a, b) == "not" {
            (a, b) = next_word(s, b);
        }
        if a == b {
            return refuse(&line(), "unreadable if");
        }
        i = match lower(a, b).as_str() {
            "exist" | "defined" | "errorlevel" | "cmdextversion" => next_word(s, b).1,
            _ => {
                let left = word_end(s, a, "=");
                let mut j = blank(s, left);
                if s.get(j) == Some(&'=') {
                    while s.get(j) == Some(&'=') {
                        j += 1;
                    }
                    next_word(s, j).1
                } else {
                    let (o, p) = next_word(s, left);
                    if !matches!(lower(o, p).as_str(), "equ" | "neq" | "lss" | "leq" | "gtr" | "geq") {
                        return refuse(&line(), "unreadable if");
                    }
                    next_word(s, p).1
                }
            }
        };
        i = blank(s, i);
        if s.get(i) != Some(&'(') {
            return self.list(s, i, at);
        }
        self.depth += 1;
        let end = self.list(s, i + 1, at)?;
        if s.get(end) != Some(&')') {
            // The block goes on over later lines; `else` is handled there.
            return Ok(end);
        }
        self.depth -= 1;
        self.otherwise(s, end + 1, at)
    }

    fn otherwise(&mut self, s: &[char], i: usize, at: &mut Vec<usize>) -> Result<usize> {
        let a = blank(s, i);
        let b = word_end(s, a, "(&|");
        if text(s, a, b).eq_ignore_ascii_case("else") {
            return self.list(s, b, at);
        }
        Ok(self.tail(s, i))
    }

    fn each(&mut self, s: &[char], mut i: usize, at: &mut Vec<usize>) -> Result<usize> {
        let line = || text(s, 0, s.len());
        // The set in parentheses follows `in`.
        loop {
            let (a, b) = next_word(s, i);
            if a == b {
                return refuse(&line(), "unreadable for");
            }
            i = b;
            if text(s, a, b).eq_ignore_ascii_case("in") {
                break;
            }
        }
        i = blank(s, i);
        if s.get(i) != Some(&'(') {
            return refuse(&line(), "unreadable for");
        }
        let mut quoted = false;
        i += 1;
        while let Some(&c) = s.get(i) {
            match c {
                '"' => quoted = !quoted,
                '^' if !quoted => i += 1,
                ')' if !quoted => break,
                _ => {}
            }
            i += 1;
        }
        let (a, b) = next_word(s, (i + 1).min(s.len()));
        if !text(s, a, b).eq_ignore_ascii_case("do") {
            return refuse(&line(), "unreadable for");
        }
        self.list(s, b, at)
    }
}

/// The file cmd.exe would run for `name`: the working folder first, then PATH, in PATHEXT order.
pub(crate) fn resolve(name: &str, cwd: &Path, path: &[PathBuf], pathext: &str) -> Option<PathBuf> {
    let exts: Vec<String> = pathext.split(';').filter(|e| !e.is_empty()).map(str::to_ascii_lowercase).collect();
    let lower = name.to_ascii_lowercase();
    let exact = exts.iter().any(|e| lower.ends_with(e.as_str()));
    let in_dir = |base: PathBuf| -> Option<PathBuf> {
        if exact {
            return base.is_file().then_some(base);
        }
        exts.iter().find_map(|e| {
            let mut full = base.clone().into_os_string();
            full.push(e);
            let full = PathBuf::from(full);
            full.is_file().then_some(full)
        })
    };
    if name.contains(['/', '\\', ':']) {
        return in_dir(cwd.join(name));
    }
    std::iter::once(cwd).chain(path.iter().map(PathBuf::as_path)).find_map(|dir| in_dir(dir.join(name)))
}

fn has_caret(s: &[char]) -> bool {
    let mut quoted = false;
    for &c in s {
        match c {
            '"' => quoted = !quoted,
            '^' if !quoted => return true,
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Option<PathBuf> {
        None
    }

    fn line(src: &str) -> String {
        let made = script(&format!("rem x\n{src}"), "m", &none).unwrap().unwrap();
        made.body.lines().nth(2).unwrap().to_string()
    }

    #[test]
    fn every_command_position_is_called() {
        for (src, want) in [
            ("cd app && npm install", "cd app && call npm install"),
            ("az login || gcloud init & eslint .", "call az login || call gcloud init & call eslint ."),
            (r".\gradlew build", r"call .\gradlew build"),
            (r#""C:\my tools\x.bat" "a & b""#, r#"call "C:\my tools\x.bat" "a & b""#),
            ("(one & two) && three", "(call one & call two) && call three"),
            ("@tool 2>&1 > out.txt", "@call tool 2>&1 > out.txt"),
            (">out.txt tool", ">out.txt call tool"),
            ("if exist a (tool) else (other)", "if exist a (call tool) else (call other)"),
            ("if /i not \"%A%\"==\"b\" tool", "if /i not \"%A%\"==\"b\" call tool"),
            ("if %N% GEQ 2 tool", "if %N% GEQ 2 call tool"),
            ("if errorlevel 1 tool", "if errorlevel 1 call tool"),
            ("for %i in (a b) do tool %i", "for %%i in (a b) do call tool %%i"),
            ("for /f \"tokens=1\" %a in ('dir /b') do echo %~na", "for /f \"tokens=1\" %%a in ('dir /b') do echo %%~na"),
            ("tool | findstr x", "tool | findstr x"),
            ("call tool & echo. & cd.. & dir/b & D:", "call tool & echo. & cd.. & dir/b & D:"),
            ("rem tool & other", "rem tool & other"),
            (":label", ":label"),
        ] {
            assert_eq!(line(src), want);
        }
    }

    #[test]
    fn blocks_span_lines() {
        let made = script("if exist a (\n  one\n) else (\n  two\n)\nthree ^\n arg", "m", &none).unwrap().unwrap();
        assert!(made.body.contains("  call one\r\n) else (\r\n  call two\r\n)\r\ncall three  arg\r\n"), "{}", made.body);
        assert!(made.reaches_end && made.body.ends_with("exit /b %_TWAN_RC%\r\n"));
        assert!(!script("echo a\nexit 3", "m", &none).unwrap().unwrap().reaches_end);
        assert!(script(" echo \"a b\"\n", "m", &none).unwrap().is_none());
    }

    #[test]
    fn unclear_cases_fail_loudly() {
        assert!(script("echo a\nif what", "m", &none).is_err());
        assert!(script("echo a\n(echo b", "m", &none).is_err());
        assert!(script("echo a\nmystery ^&", "m", &none).is_err());
        let exe = |_: &str| Some(PathBuf::from("git.exe"));
        let made = script("echo a\ngit log HEAD^ x", "m", &exe).unwrap().unwrap();
        assert!(made.body.contains("\r\ngit log HEAD^ x"));
    }

    #[test]
    fn names_resolve_like_cmd() {
        let (cwd, bin) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(bin.path().join("az.cmd"), "").unwrap();
        std::fs::write(cwd.path().join("gradlew.bat"), "").unwrap();
        let path = [bin.path().to_path_buf()];
        let ext = ".COM;.EXE;.BAT;.CMD";
        assert_eq!(resolve("az", cwd.path(), &path, ext), Some(bin.path().join("az.cmd")));
        assert!(resolve("./gradlew", cwd.path(), &path, ext).is_some());
        assert!(resolve("nope", cwd.path(), &path, ext).is_none());
    }
}
