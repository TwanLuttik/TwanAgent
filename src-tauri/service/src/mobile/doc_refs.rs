//! Finds references to markdown files in chat text. Nothing here touches the disk.

use std::sync::OnceLock;

use regex::Regex;

macro_rules! re {
    ($p:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($p).expect("valid pattern"))
    }};
}

/// Longest reference considered.
const LONGEST: usize = 400;
/// Most references taken from one text.
const MOST: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Form {
    /// Between backticks.
    Code,
    /// The target of a markdown link.
    Link,
    /// A token in prose.
    Bare,
    /// A whole field that holds one path.
    Field,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Ref {
    pub text: String,
    pub form: Form,
}

fn starts_ci(s: &[u8], with: &[u8]) -> bool {
    s.len() >= with.len() && s[..with.len()].eq_ignore_ascii_case(with)
}

/// Length of the markdown extension at the start of `s`, which begins with a dot.
fn extension(s: &[u8]) -> Option<usize> {
    let n = if starts_ci(s, b".md") {
        3
    } else if starts_ci(s, b".markdown") {
        9
    } else {
        return None;
    };
    Some(n)
}

/// Whether `text` may name a markdown file. Cheap enough for every message.
pub(crate) fn mentions(text: &str) -> bool {
    let b = text.as_bytes();
    let mut i = 0;
    while let Some(at) = b[i..].iter().position(|&c| c == b'.') {
        i += at;
        if matches!(b.get(i + 1), Some(b'm' | b'M')) && extension(&b[i..]).is_some() {
            return true;
        }
        i += 1;
    }
    false
}

/// Whether a file name ends in a markdown extension after a stem.
pub(crate) fn is_markdown(name: &str) -> bool {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    match base.rfind('.') {
        Some(at) if at > 0 => extension(&base.as_bytes()[at..]) == Some(base.len() - at),
        _ => false,
    }
}

// ---------- Finding ----------

/// The fence a line opens or closes: (mark, length, rest).
fn fence(line: &str) -> Option<(u8, usize, &str)> {
    let mut t = line.trim_start();
    while let Some(rest) = t.strip_prefix('>') {
        t = rest.trim_start();
    }
    // A fence may open on the line of a list item.
    if let Some(m) = re!(r"^(?:[-*+]|\d{1,9}[.)])\s+").find(t) {
        let rest = &t[m.end()..];
        if rest.starts_with("```") || rest.starts_with("~~~") {
            t = rest;
        }
    }
    let mark = *t.as_bytes().first()?;
    if mark != b'`' && mark != b'~' {
        return None;
    }
    let n = t.bytes().take_while(|&c| c == mark).count();
    (n >= 3).then(|| (mark, n, &t[n..]))
}

/// References in markdown text, in order. Fenced code is skipped.
pub(crate) fn scan(text: &str) -> Vec<Ref> {
    let mut out = Vec::new();
    if !mentions(text) {
        return out;
    }
    let mut open: Option<(u8, usize)> = None;
    let mut block = String::new();
    for line in text.split('\n') {
        if out.len() >= MOST {
            return out;
        }
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some((mark, n)) = open {
            if fence(line).is_some_and(|(m, k, rest)| m == mark && k >= n && rest.trim().is_empty()) {
                open = None;
            }
            continue;
        }
        if let Some((mark, n, rest)) = fence(line) {
            if mark == b'~' || !rest.contains('`') {
                paragraph(&mut block, &mut out);
                open = Some((mark, n));
                continue;
            }
        }
        if line.trim().is_empty() {
            paragraph(&mut block, &mut out);
            continue;
        }
        if let Some(m) = re!(r#"^ {0,3}\[[^\]^][^\]]*\]:[ \t]*(?:<([^<>\n]+)>|([^\s<>]+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$"#).captures(line) {
            paragraph(&mut block, &mut out);
            if let Some(t) = m.get(1).or(m.get(2)) {
                push(&mut out, t.as_str(), Form::Link);
            }
            continue;
        }
        block.push_str(line);
        block.push('\n');
    }
    paragraph(&mut block, &mut out);
    out.truncate(MOST);
    out
}

fn push(out: &mut Vec<Ref>, text: &str, form: Form) {
    if !text.is_empty() && text.len() <= LONGEST && mentions(text) && !text.contains('\n') {
        out.push(Ref { text: text.into(), form });
    }
}

fn run(b: &[u8], at: usize) -> usize {
    b[at..].iter().take_while(|&&c| c == b'`').count()
}

/// End of the code span opened by `n` backticks at `at`.
fn closing(b: &[u8], at: usize, n: usize) -> Option<usize> {
    let mut i = at + n;
    while i < b.len() {
        if b[i] == b'`' {
            let k = run(b, i);
            if k == n {
                return Some(i);
            }
            i += k;
        } else {
            i += 1;
        }
    }
    None
}

/// The target of a link whose `(` is at `at`, and the index after its `)`.
fn target(s: &str, at: usize) -> Option<(&str, usize)> {
    let mut limit = s.len().min(at + 2 * LONGEST + 200);
    while !s.is_char_boundary(limit) {
        limit -= 1;
    }
    let s = &s[..limit];
    let b = s.as_bytes();
    let skip = |mut i: usize| {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n') {
            i += 1;
        }
        i
    };
    let start = skip(at + 1);
    let (inner, mut i) = if b.get(start) == Some(&b'<') {
        let len = s[start + 1..].find(['>', '<', '\n'])?;
        if b[start + 1 + len] != b'>' {
            return None;
        }
        (&s[start + 1..start + 1 + len], start + len + 2)
    } else {
        let (mut i, mut depth) = (start, 0);
        while i < b.len() && !b[i].is_ascii_whitespace() {
            match b[i] {
                b'\\' => i += 1,
                b'(' => depth += 1,
                b')' if depth == 0 => break,
                b')' => depth -= 1,
                _ => {}
            }
            i += 1;
        }
        let i = i.min(b.len());
        (s.get(start..i)?, i)
    };
    let after = skip(i);
    if after > i {
        i = after;
        let close = match b.get(i) {
            Some(b'"') => Some(b'"'),
            Some(b'\'') => Some(b'\''),
            Some(b'(') => Some(b')'),
            _ => None,
        };
        if let Some(close) = close {
            i += 1 + b[i + 1..].iter().position(|&c| c == close)? + 1;
            i = skip(i);
        }
    }
    (b.get(i) == Some(&b')')).then_some((inner, i + 1))
}

fn paragraph(block: &mut String, out: &mut Vec<Ref>) {
    let s = std::mem::take(block);
    if !mentions(&s) {
        return;
    }
    let b = s.as_bytes();
    // Prose with code and links blanked out.
    let mut prose = b.to_vec();
    let mut found: Vec<(usize, Ref)> = Vec::new();
    let mut brackets: Vec<usize> = Vec::new();
    let mut unclosed: Vec<usize> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'`' => {
                let n = run(b, i);
                let end = if unclosed.contains(&n) { None } else { closing(b, i, n) };
                match end {
                    Some(end) => {
                        let mut one = Vec::new();
                        push(&mut one, s[i + n..end].trim(), Form::Code);
                        found.extend(one.into_iter().map(|r| (i, r)));
                        prose[i..end + n].fill(b' ');
                        i = end + n;
                    }
                    None => {
                        if !unclosed.contains(&n) {
                            unclosed.push(n);
                        }
                        prose[i..i + n].fill(b' ');
                        i += n;
                    }
                }
                continue;
            }
            b'[' => brackets.push(i),
            b']' => {
                if let Some(open) = brackets.pop() {
                    if b.get(i + 1) == Some(&b'(') {
                        if let Some((t, end)) = target(&s, i + 1) {
                            found.retain(|(at, _)| *at < open);
                            if open == 0 || b[open - 1] != b'!' {
                                let mut one = Vec::new();
                                push(&mut one, t, Form::Link);
                                found.extend(one.into_iter().map(|r| (open, r)));
                            }
                            prose[open..end].fill(b' ');
                            i = end;
                            continue;
                        }
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
    // Blanking only replaces whole characters.
    if let Ok(prose) = String::from_utf8(prose) {
        bare(&prose, &mut found);
    }
    found.sort_by_key(|(at, _)| *at);
    out.extend(found.into_iter().map(|(_, r)| r));
}

fn word(c: char) -> bool {
    if c.is_ascii() {
        return c.is_ascii_alphanumeric() || c == '_';
    }
    // Scripts written without spaces end a token.
    c.is_alphanumeric() && !matches!(c as u32, 0x0E00..=0x0EFF | 0x2E80..=0xD7FF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF | 0x20000..)
}

fn pathy(c: char) -> bool {
    word(c) || matches!(c, '.' | '/' | '\\' | '~' | '@' | '%' | '+' | '-' | '$')
}

fn bare(s: &str, found: &mut Vec<(usize, Ref)>) {
    let b = s.as_bytes();
    let mut i = 0;
    while let Some(at) = b[i..].iter().position(|&c| c == b'.') {
        let dot = i + at;
        i = dot + 1;
        let Some(n) = extension(&b[dot..]) else { continue };
        let mut end = dot + n;
        let tail = s[end..].trim_start_matches('_');
        let under_after = s.len() - end - tail.len();
        let mut next = tail.chars();
        match next.next() {
            Some('~') if !tail.starts_with("~~") => continue,
            Some(c) if word(c) || matches!(c, '/' | '\\' | '-' | '@' | '%' | '+' | '{' | '$') => continue,
            Some('.') if next.next().is_some_and(|c| word(c) || c == '/') => continue,
            _ => {}
        }
        // Walk back over the token.
        let mut start = dot;
        for (k, c) in s[..dot].char_indices().rev() {
            if dot - k > LONGEST {
                start = usize::MAX;
                break;
            }
            if pathy(c) {
                start = k;
            } else if c == ':' && (s[k..].starts_with("://") || (k >= 1 && b[k - 1].is_ascii_alphabetic() && matches!(b.get(k + 1), Some(b'/' | b'\\')) && (k == 1 || !b[k - 2].is_ascii_alphanumeric()))) {
                start = k;
            } else {
                break;
            }
        }
        if start == usize::MAX || start == dot {
            continue;
        }
        if s[start..dot].starts_with("~~") {
            start += 2;
        }
        let before = s[..start].chars().next_back();
        let lead = &s[start..dot];
        // Globs, placeholders, and pieces of something longer.
        if matches!(before, Some('{' | '}' | ']' | '#' | '?' | '&' | '^' | ':')) {
            continue;
        }
        if before == Some('<') && !s[end..].starts_with('>') {
            continue;
        }
        if before == Some('*') && !lead.starts_with(|c: char| word(c) || matches!(c, '.' | '/' | '~' | '_' | '$')) {
            continue;
        }
        if before == Some('*') {
            let stars = s[..start].bytes().rev().take_while(|&c| c == b'*').count();
            let closes = s[end..].trim_start_matches(|c: char| c == ':' || c.is_ascii_digit() || c == '-').bytes().take_while(|&c| c == b'*').count();
            if closes < stars {
                continue;
            }
        }
        // Emphasis underscores and stray dots around the token.
        let mut token = &s[start..end];
        if under_after > 0 {
            let under = token.bytes().take_while(|&c| c == b'_').count();
            if under == 0 || under_after < under || under == token.len() - n {
                continue;
            }
            start += under;
            token = &s[start..end];
        }
        if token.starts_with("..") && !token.starts_with("../") && !token.starts_with("..\\") {
            let trimmed = token.trim_start_matches('.');
            start += token.len() - trimmed.len();
        }
        if let Some(m) = re!(r"^(?::L?\d+(?:[-–]L?\d+)?(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)").find(&s[end..]) {
            let after = s[end + m.end()..].chars().next();
            if !after.is_some_and(word) {
                end += m.end();
            }
        }
        i = end.max(i);
        let mut one = Vec::new();
        push(&mut one, &s[start..end], Form::Bare);
        found.extend(one.into_iter().map(|r| (start, r)));
    }
}

// ---------- Reading ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Place {
    Relative(String),
    Absolute(String),
    Scratch(String),
}

fn decode(s: &str) -> String {
    if !s.contains('%') {
        return s.into();
    }
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.into())
}

fn drive(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\')
}

/// Whether `s` names a place on this machine outright.
pub(crate) fn rooted(s: &str) -> bool {
    let t = s.trim();
    let t = if starts_ci(t.as_bytes(), b"file://") { &t[7..] } else { t };
    t.starts_with(['/', '\\', '~']) || drive(t)
}

/// Where a reference points, with `/` between its parts.
pub(crate) fn read(r: &Ref) -> Option<Place> {
    let mut s = r.text.trim();
    if s.is_empty() || s.len() > LONGEST || s.chars().any(char::is_control) {
        return None;
    }
    if r.form == Form::Field {
        s = s.trim_matches('`').trim();
    }
    let mut url = false;
    let mut scratch = false;
    if starts_ci(s.as_bytes(), b"file://") {
        s = &s[7..];
        if starts_ci(s.as_bytes(), b"localhost/") {
            s = &s[9..];
        }
        if s.starts_with('/') && drive(&s[1..]) {
            s = &s[1..];
        }
        url = true;
    } else if let Some(rest) = ["scratch://", "$SCRATCH/", "${SCRATCH}/", "%SCRATCH%\\", "%SCRATCH%/"].iter().find_map(|p| s.strip_prefix(p)) {
        s = rest.trim_start_matches('/');
        scratch = true;
    } else if s.contains("://") {
        return None;
    }
    if let Some(at) = s.find('#') {
        s = &s[..at];
    }
    if r.form == Form::Link || url {
        if let Some(at) = s.find('?') {
            s = &s[..at];
        }
    }
    if let Some(m) = re!(r":L?\d+(?:[-–]L?\d+)?(?::\d+)?$").find(s) {
        s = &s[..m.start()];
    }
    let owned = if r.form == Form::Link || url { decode(s) } else { s.to_string() };
    let mut s = owned.replace('\\', "/");
    if s.contains("[hidden]") || s.chars().any(|c| c.is_control() || matches!(c, '*' | '?' | '{' | '}' | '<' | '>' | '|' | '"' | '`' | '[' | ']' | '$')) {
        return None;
    }
    let absolute = !scratch && (s.starts_with('/') || drive(&s));
    if s.starts_with("//") {
        return None;
    }
    let body = if drive(&s) { &s[2..] } else { &s[..] };
    if body.contains(':') || !is_markdown(&s) {
        return None;
    }
    if s.contains(' ') && (r.form == Form::Bare || s.split(' ').count() > 6 || s.contains("  ")) {
        return None;
    }
    if scratch {
        return Some(Place::Scratch(s));
    }
    if absolute || s.starts_with("~/") {
        return Some(Place::Absolute(s));
    }
    if s.starts_with('~') {
        return None;
    }
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    Some(Place::Relative(s))
}
