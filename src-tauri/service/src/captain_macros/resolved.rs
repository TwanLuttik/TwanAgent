//! What a step will run once its values are known, for permission checks and approvals.

use super::*;

fn ident(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn ident_at(text: &str) -> &str {
    &text[..text.find(|c: char| !ident(c)).unwrap_or(text.len())]
}

fn strip_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    text.get(..prefix.len()).filter(|p| p.eq_ignore_ascii_case(prefix)).map(|_| &text[prefix.len()..])
}

/// Replace each reference `find` recognizes with its value.
fn expand(text: &str, find: &dyn Fn(&str, usize) -> Option<(usize, String)>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        if let Some((len, value)) = find(text, i) {
            out.push_str(&value);
            i += len;
        } else {
            let c = text[i..].chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
        }
    }
    out
}

/// A quoted name at the start of `text`, and the length it takes.
fn quoted(text: &str) -> Option<(&str, usize)> {
    let body = text.trim_start();
    let q = body.chars().next().filter(|c| "'\"`".contains(*c))?;
    let end = body[1..].find(q)? + 1;
    Some((&body[1..end], text.len() - body.len() + end + 1))
}

fn closing(text: &str, close: char) -> usize {
    let body = text.trim_start();
    if body.starts_with(close) { text.len() - body.len() + 1 } else { 0 }
}

/// The reference to a macro environment variable at `at`, in any of the usual languages.
fn env_ref(text: &str, at: usize, env: &Vars) -> Option<(usize, String)> {
    let rest = &text[at..];
    let get = |name: &str| env.get(&name.to_ascii_uppercase()).cloned();
    let done = |end: &str, value: String| Some((rest.len() - end.len(), value));
    match rest.as_bytes()[0] {
        b'$' => {
            let body = &rest[1..];
            let (body, braced) = match body.strip_prefix('{') {
                Some(b) => (b, true),
                None => (body, false),
            };
            let body = strip_ci(body, "env:").unwrap_or(body);
            let name = ident_at(body);
            let value = get(name)?;
            let mut end = &body[name.len()..];
            if braced {
                end = &end[end.find('}')? + 1..];
            }
            done(end, value)
        }
        b'%' | b'!' => {
            let name = ident_at(&rest[1..]);
            let end = rest[1 + name.len()..].strip_prefix(&rest[..1])?;
            done(end, get(name)?)
        }
        b'E' => {
            let body = rest.strip_prefix("ENVIRON")?;
            let (name, len) = quoted(body.strip_prefix('[')?)?;
            let end = &body[1 + len..];
            done(&end[closing(end, ']')..], get(name)?)
        }
        b'e' | b'g' | b'G' => {
            for (open, close) in [("environ[", ']'), ("environ.get(", ')'), ("getenv(", ')'), ("env[", ']'), ("GetEnvironmentVariable(", ')')] {
                if let Some(body) = rest.strip_prefix(open) {
                    let (name, len) = quoted(body)?;
                    let end = &body[len..];
                    // Skip a fallback argument.
                    let skip = if close == ')' { end.find(')').map_or(0, |n| n + 1) } else { closing(end, close) };
                    return done(&end[skip..], get(name)?);
                }
            }
            let body = rest.strip_prefix("env.")?;
            let name = ident_at(body);
            done(&body[name.len()..], get(name)?)
        }
        _ => None,
    }
}

/// The reference to a script argument at `at`.
fn arg_ref(text: &str, at: usize, interpreter: &str, args: &[String]) -> Option<(usize, String)> {
    let rest = &text[at..];
    let index = |body: &str, base: usize| -> Option<(usize, String)> {
        let digits = &body[..body.find(|c: char| !c.is_ascii_digit()).unwrap_or(body.len())];
        let n: usize = digits.parse().ok()?;
        Some((digits.len(), args.get(n.checked_sub(base)?)?.clone()))
    };
    let indexed = |open: &str, base: usize| -> Option<(usize, String)> {
        let body = strip_ci(rest, open)?;
        let (len, value) = index(body, base)?;
        body[len..].starts_with(']').then_some((open.len() + len + 1, value))
    };
    match interpreter {
        "python" => indexed("sys.argv[", 1).or_else(|| indexed("argv[", 1)),
        "node" => indexed("process.argv[", 2),
        "powershell" => indexed("$args[", 0),
        _ => {
            let body = rest.strip_prefix('$')?;
            if body.starts_with(['@', '*']) {
                return Some((2, args.join(" ")));
            }
            if let Some(inner) = body.strip_prefix('{') {
                let end = inner.find('}')?;
                let value = if inner.starts_with(['@', '*']) { args.join(" ") } else { index(inner, 1)?.1 };
                return Some((end + 3, value));
            }
            index(body.get(..1)?, 1).map(|(_, v)| (2, v))
        }
    }
}

fn shell_var(text: &str, at: usize, vars: &Vars) -> Option<(usize, String)> {
    let rest = text[at..].strip_prefix('$')?;
    let (body, braced) = match rest.strip_prefix('{') {
        Some(b) => (b, true),
        None => (rest, false),
    };
    let name = ident_at(body);
    let value = vars.get(name)?.clone();
    let mut len = text[at..].len() - body.len() + name.len();
    if braced {
        len += body[name.len()..].find('}')? + 1;
    }
    Some((len, value))
}

/// Follow simple `name=value` assignments so `sub=$MACRO_SUB; git $sub` reads `git push`.
fn follow(text: &str) -> String {
    let mut vars = Vars::new();
    let mut out = String::with_capacity(text.len());
    for piece in text.split_inclusive(['\n', ';', '&', '|']) {
        let now = expand(piece, &|t, at| shell_var(t, at, &vars));
        let mut line = now.trim_start();
        for lead in ["export ", "local ", "readonly ", "declare "] {
            line = line.strip_prefix(lead).unwrap_or(line).trim_start();
        }
        let name = ident_at(line);
        if let Some(value) = line[name.len()..].strip_prefix('=').filter(|_| !name.is_empty()) {
            let value = value.trim_end_matches(['\n', ';', '&', '|']).trim();
            let value = match value.chars().next() {
                Some(q @ ('"' | '\'')) => value[1..].split(q).next().unwrap_or(""),
                _ => value.split_whitespace().next().unwrap_or(""),
            };
            vars.insert(name.to_string(), head(value, 2000));
        }
        out.push_str(&now);
    }
    out
}

fn env_map(vars: &Vars) -> Vars {
    vars.iter().map(|(k, v)| (env_name(k), v.clone())).collect()
}

/// The command or body of a step with every recognizable reference filled in.
fn body(s: &Step, vars: &Vars) -> String {
    let env = env_map(vars);
    let stored = s.kind == "script" && s.path.is_empty();
    let shell = !stored || posix(&s.interpreter) || s.interpreter.is_empty();
    let mut text = command_of(s);
    if stored && !s.args.is_empty() {
        let args: Vec<String> = s.args.iter().map(|a| fill(a, vars)).collect();
        text = expand(&text, &|t, at| arg_ref(t, at, &s.interpreter, &args));
    }
    text = expand(&text, &|t, at| env_ref(t, at, &env));
    if shell {
        text = fill(&text, vars);
    }
    text
}

/// Without quotes, escapes, and extra spacing: `git  "push"` reads `git push`.
fn loose(text: &str) -> String {
    let bare: String = text.replace("\\\n", " ").chars().filter(|c| !matches!(c, '"' | '\'' | '\\' | '`' | '^')).map(|c| if matches!(c, ',' | '[' | ']' | '(' | ')') { ' ' } else { c }).collect();
    bare.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Every reading of a step's command that `ask_commands` should be matched against.
pub fn readings(s: &Step, vars: &Vars) -> Vec<String> {
    let raw = command_of(s);
    if raw.is_empty() {
        return Vec::new();
    }
    let filled = body(s, vars);
    let stored = s.kind == "script" && s.path.is_empty();
    let shell = !stored || posix(&s.interpreter) || s.interpreter.is_empty();
    let mut out = vec![filled.clone()];
    if shell {
        let followed = follow(&filled);
        if followed != filled {
            out.push(followed);
        }
    }
    let mut used: Vec<String> = Vec::new();
    let upper = raw.to_ascii_uppercase();
    for (name, value) in vars {
        if !value.is_empty() && (mentions(&raw, &|n| n == name) || has_word(&upper, &env_name(name))) {
            used.push(value.clone());
        }
    }
    if stored && !s.args.is_empty() {
        let args: Vec<String> = s.args.iter().map(|a| fill(a, vars)).collect();
        out.push(args.join(" "));
        used.extend(args);
    }
    if !shell {
        // Other languages hold values in variables of their own. Try each value wherever
        // an argument list continues, as in `run(["git", sub])`.
        let flat = loose(&filled);
        let words: std::collections::BTreeSet<&str> = flat.split(' ').filter(|w| w.len() <= 60).collect();
        for value in used.iter().filter(|v| v.len() <= 200).take(20) {
            let joined: Vec<String> = words.iter().take(2000).map(|w| format!("{w} {value}")).collect();
            out.push(joined.join("\n"));
        }
    }
    out.extend(used);
    let extra: Vec<String> = out.iter().chain([&raw]).filter(|t| t.len() <= 200_000).map(|t| loose(t)).collect();
    out.extend(extra);
    out.dedup();
    out
}

/// Everything a step will do, uncut, with known values filled in.
pub fn full(s: &Step, vars: &Vars) -> String {
    let f = |t: &str| fill(t, vars);
    let args = || s.args.iter().map(|a| f(a)).collect::<Vec<_>>().join(" ");
    let mut parts: Vec<String> = Vec::new();
    if !s.repo.is_empty() {
        parts.push(format!("In: {}", s.repo));
    }
    match s.kind.as_str() {
        "shell" => parts.push(body(s, vars)),
        "script" if s.path.is_empty() => {
            if !s.interpreter.is_empty() {
                parts.push(format!("# {}", s.interpreter));
            }
            if !s.args.is_empty() {
                parts.push(format!("Arguments: {}", args()));
            }
            parts.push(body(s, vars));
        }
        "script" => parts.push(f(&command_of(s))),
        "edit" => {
            for e in &s.edits {
                parts.push(format!("{}{}\n- {}\n+ {}", f(&e.path), if e.replace_all { " (every match)" } else { "" }, f(&e.find), f(&e.replace)));
            }
        }
        "commit" => parts.push(format!("Stage all changes and commit:\n{}", f(&s.message))),
        _ => {
            parts.push(f(&s.prompt));
            if !s.input.is_empty() {
                parts.push(format!("Input: {}", f(&s.input)));
            }
            if !s.input_command.is_empty() {
                parts.push(format!("Input from: {}", f(&s.input_command)));
            }
        }
    }
    // Values the text reads in a way that wasn't filled in.
    let raw = command_of(s).to_ascii_uppercase();
    if s.kind == "script" {
        let shown = parts.join("\n");
        for (name, value) in vars {
            let var = env_name(name);
            if has_word(&raw, &var) && (has_word(&shown.to_ascii_uppercase(), &var) || !s.path.is_empty()) {
                parts.push(format!("{var}={value}"));
            }
        }
    }
    if !s.skip_if.is_empty() {
        parts.push(format!("Skipped if: {}", format!("{} {}", s.skip_var, s.skip_if.replace('_', " ")).trim()));
    }
    if s.retries > 0 {
        parts.push(format!("Up to {} tries", s.retries + 1));
    }
    parts.join("\n")
}
