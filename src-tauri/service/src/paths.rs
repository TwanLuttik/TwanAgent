use std::path::Path;

/// Slash-separated path without a Windows `\\?\` prefix or trailing slash.
pub fn slash_path(path: &Path) -> String {
    let mut s = path.to_string_lossy().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = if let Some(unc) = rest.strip_prefix("UNC/") {
            format!("//{unc}")
        } else {
            rest.to_string()
        };
    }
    while s.len() > 1 && s.ends_with('/') {
        if s.len() == 3 && s.as_bytes()[1] == b':' {
            break;
        }
        s.pop();
    }
    s
}

/// Relative path from `root` to `path`, using `/`, or `None` if `path` is not under `root`.
/// An exact match returns `Some("")`. `/foo` does not contain `/foo-bar`.
pub fn relative_to(root: &Path, path: &Path) -> Option<String> {
    let root_s = slash_path(root);
    let path_s = slash_path(path);
    let root_cmp = root_s.to_ascii_lowercase();
    let path_cmp = path_s.to_ascii_lowercase();
    if path_cmp == root_cmp {
        return Some(String::new());
    }
    let prefix = format!("{root_cmp}/");
    if !path_cmp.starts_with(&prefix) {
        return None;
    }
    let start = root_s.len() + 1;
    if start <= path_s.len() {
        Some(path_s[start..].to_string())
    } else {
        Some(path_cmp[prefix.len()..].to_string())
    }
}

pub fn is_under(path: &Path, root: &Path) -> bool {
    relative_to(root, path).is_some()
}

pub fn same_dir(a: &Path, b: &Path) -> bool {
    matches!(relative_to(a, b), Some(rel) if rel.is_empty())
}

/// Persist a location source with native separators and no trailing slash.
pub fn native_source(source: &str) -> String {
    let s = slash_path(Path::new(source.trim()));
    if cfg!(windows) {
        s.replace('/', "\\")
    } else {
        s
    }
}

/// The user's home folder. Windows keeps it in `USERPROFILE`; a `HOME` set there by
/// another tool is often a POSIX-style path, so it only counts when that is missing.
pub fn home_dir() -> Option<std::path::PathBuf> {
    pick_home(cfg!(windows), |name| std::env::var_os(name)).map(std::path::PathBuf::from)
}

fn pick_home(
    windows: bool,
    var: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Option<std::ffi::OsString> {
    let get = |name: &str| var(name).filter(|value| !value.is_empty());
    if !windows {
        return get("HOME").or_else(|| get("USERPROFILE"));
    }
    get("USERPROFILE").or_else(|| get("HOME")).or_else(|| {
        let mut joined = get("HOMEDRIVE")?;
        joined.push(get("HOMEPATH")?);
        Some(joined)
    })
}

/// Expand a leading `$HOME`, or on Windows `~`, `$env:USERPROFILE`, and `%USERPROFILE%`.
pub fn expand_home(raw: &str) -> std::path::PathBuf {
    expand_home_in(raw, cfg!(windows), home_dir().as_deref())
}

fn expand_home_in(raw: &str, windows: bool, home: Option<&Path>) -> std::path::PathBuf {
    let plain = || std::path::PathBuf::from(raw);
    let Some(home) = home else { return plain() };
    if !windows {
        return match raw.strip_prefix("$HOME") {
            Some(rest) => home.join(rest.trim_start_matches('/')),
            None => plain(),
        };
    }
    for mark in ["$HOME", "~", "$env:USERPROFILE", "%USERPROFILE%"] {
        let Some(head) = raw.get(..mark.len()) else { continue };
        let rest = &raw[mark.len()..];
        if head.eq_ignore_ascii_case(mark) && (rest.is_empty() || rest.starts_with(['/', '\\'])) {
            let mut out = home.to_path_buf();
            out.extend(rest.split(['/', '\\']).filter(|part| !part.is_empty()));
            return out;
        }
    }
    plain()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn windows_prefers_the_profile_folder() {
        let vars = |set: &'static [(&'static str, &'static str)]| {
            move |name: &str| set.iter().find(|(k, _)| *k == name).map(|(_, v)| (*v).into())
        };
        let both = vars(&[("HOME", "/home/dev"), ("USERPROFILE", r"C:\Users\dev")]);
        assert_eq!(pick_home(true, both).unwrap(), r"C:\Users\dev");
        assert_eq!(pick_home(false, both).unwrap(), "/home/dev");
        let drive = vars(&[("HOMEDRIVE", "C:"), ("HOMEPATH", r"\Users\dev")]);
        assert_eq!(pick_home(true, drive).unwrap(), r"C:\Users\dev");
        assert!(pick_home(true, vars(&[("HOME", "")])).is_none());
    }

    #[test]
    fn home_marks_expand() {
        let home = Path::new("home");
        let want = home.join(".twanagent");
        for raw in ["$HOME/.twanagent", "~/.twanagent", r"%USERPROFILE%\.twanagent", "$env:USERPROFILE/.twanagent"] {
            assert_eq!(expand_home_in(raw, true, Some(home)), want);
        }
        assert_eq!(expand_home_in("~other", true, Some(home)), Path::new("~other"));
        assert_eq!(expand_home_in("$HOME/.twanagent", false, Some(home)), want);
        assert_eq!(expand_home_in("$HOME/x", false, None), Path::new("$HOME/x"));
    }

    #[test]
    fn slash_path_strips_extended_prefix_and_backslashes() {
        assert_eq!(
            slash_path(Path::new(r"\\?\C:\Users\me\Docs")),
            "C:/Users/me/Docs"
        );
        assert_eq!(
            slash_path(Path::new(r"C:\Users\me\Docs\")),
            "C:/Users/me/Docs"
        );
        assert_eq!(
            slash_path(Path::new(r"\\?\UNC\server\share\file")),
            "//server/share/file"
        );
    }

    #[test]
    fn relative_to_handles_mixed_windows_forms() {
        let root = Path::new(r"C:\Users\me\Docs");
        assert_eq!(relative_to(root, root).as_deref(), Some(""));
        assert_eq!(
            relative_to(root, Path::new(r"C:\Users\me\Docs\photos\a.jpg")).as_deref(),
            Some("photos/a.jpg")
        );
        assert_eq!(
            relative_to(root, Path::new(r"\\?\C:\Users\me\Docs\notes.txt")).as_deref(),
            Some("notes.txt")
        );
        assert_eq!(
            relative_to(root, Path::new(r"c:\users\me\docs\A.TXT")).as_deref(),
            Some("A.TXT")
        );
        assert_eq!(
            relative_to(root, Path::new(r"C:\Users\me\Other\a.txt")),
            None
        );
    }

    #[test]
    fn a_sibling_prefix_is_not_inside() {
        let root = Path::new("/work/foo");
        assert!(!is_under(Path::new("/work/foo-bar"), root));
        assert!(is_under(Path::new("/work/foo/bar"), root));
    }

    #[test]
    fn native_source_drops_trailing_slash() {
        #[cfg(windows)]
        assert_eq!(
            native_source(r"C:\Users\<user>\Docs\"),
            r"C:\Users\<user>\Docs"
        );
        #[cfg(not(windows))]
        assert_eq!(native_source("/home/<user>/Docs/"), "/home/<user>/Docs");
        assert_eq!(
            native_source(r"C:\Users\<user>\Docs\"),
            native_source(r"C:\Users\<user>\Docs")
        );
    }
}
