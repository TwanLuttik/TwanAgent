//! Rules for paths on a Windows host. Both ends use them, whatever system they run on.
//!
//! An absolute path is kept as `C:/folder/name`. UNC and device paths, alternate data
//! streams, reserved device names, and `..` are refused.

use std::path::{Component, Path, PathBuf};

use crate::error::{Error, Result};

fn bad(why: &str) -> Error {
    Error::Other(why.into())
}

/// `C:` followed by a separator or nothing.
pub fn has_drive(path: &str) -> bool {
    let b = path.trim_start().as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b.len() == 2 || matches!(b[2], b'/' | b'\\'))
}

/// `\\server\share`, `\\?\C:\…`, `\\.\pipe`, and their forward-slash forms.
pub fn is_unc_or_device(path: &str) -> bool {
    let b = path.trim_start().as_bytes();
    b.len() >= 2 && matches!(b[0], b'/' | b'\\') && matches!(b[1], b'/' | b'\\')
        || path.trim_start().starts_with("\\??\\")
}

fn reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$") {
        return true;
    }
    let Some(rest) = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")) else {
        return false;
    };
    let mut chars = rest.chars();
    matches!((chars.next(), chars.next()), (Some('0'..='9' | '¹' | '²' | '³'), None))
}

/// One file or folder name Windows stores as written.
pub fn check_name(name: &str) -> Result<()> {
    if name == ".." {
        return Err(bad("path cannot contain .."));
    }
    if name.is_empty() || name == "." {
        return Err(bad("invalid path"));
    }
    if name.chars().any(|c| c.is_control() || "<>:\"|?*/\\".contains(c)) {
        return Err(Error::Other(format!("\"{}\" has a character Windows does not allow in a name", name.escape_debug())));
    }
    // Windows drops these, so `a.` and `a` would be the same file.
    if name.ends_with(['.', ' ']) {
        return Err(Error::Other(format!("\"{name}\" ends with a dot or space, which Windows does not allow")));
    }
    if reserved(name) {
        return Err(Error::Other(format!("\"{name}\" is a reserved name on Windows")));
    }
    if name.encode_utf16().count() > 255 {
        return Err(bad("name is too long"));
    }
    Ok(())
}

fn parts(path: &str) -> Result<Vec<&str>> {
    let mut out = Vec::new();
    for part in path.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        check_name(part)?;
        out.push(part);
    }
    Ok(out)
}

/// `c:\Users\dev\my app\` becomes `C:/Users/dev/my app`. A drive root is `C:/`.
pub fn normalize(raw: &str) -> Result<String> {
    let path = raw.trim();
    if is_unc_or_device(path) {
        return Err(bad("network and device paths are not supported; use a path such as C:/projects/app"));
    }
    if !has_drive(path) || path.len() < 3 {
        return Err(bad("remote path must be absolute, such as C:/projects/app"));
    }
    let drive = path[..1].to_ascii_uppercase();
    Ok(format!("{drive}:/{}", parts(&path[3..])?.join("/")))
}

/// A project folder: normalized, and never a whole drive.
pub fn project(raw: &str) -> Result<String> {
    let path = normalize(raw)?;
    if path.len() <= 3 {
        return Err(bad("remote path cannot be the root of a drive"));
    }
    Ok(path)
}

/// A path inside a project, with forward slashes. Empty is the project itself.
pub fn relative(raw: &str) -> Result<String> {
    let path = raw.trim();
    if path.starts_with(['/', '\\']) || (path.len() >= 2 && path.as_bytes()[1] == b':') {
        return Err(bad("path must be relative to the workspace"));
    }
    Ok(parts(path)?.join("/"))
}

pub fn join(root: &str, rel: &str) -> Result<String> {
    let root = normalize(root)?;
    let rel = relative(rel)?;
    Ok(if rel.is_empty() { root } else { format!("{}/{rel}", root.trim_end_matches('/')) })
}

pub fn same(a: &str, b: &str) -> bool {
    match (normalize(a), normalize(b)) {
        (Ok(a), Ok(b)) => a.to_lowercase() == b.to_lowercase(),
        _ => false,
    }
}

/// A relative path that came from a Windows host, placed under a local folder.
/// Only plain names are kept, so the result cannot leave `base` on any system.
pub fn local_child(base: &Path, rel: &str) -> Result<PathBuf> {
    let rel = relative(rel)?;
    let mut out = base.to_path_buf();
    for part in rel.split('/').filter(|part| !part.is_empty()) {
        let mut seen = Path::new(part).components();
        if !matches!((seen.next(), seen.next()), (Some(Component::Normal(_)), None)) {
            return Err(bad("path is outside the workspace"));
        }
        out.push(part);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_paths_are_normalized() {
        assert_eq!(project(r" c:\Users\dev\My App\ ").unwrap(), "C:/Users/dev/My App");
        assert_eq!(project("D://work/./app").unwrap(), "D:/work/app");
        assert_eq!(normalize("c:\\").unwrap(), "C:/");
        assert!(project("C:/").is_err());
        assert!(project("C:").is_err());
        assert!(project("C:app").is_err());
        assert!(project("/srv/app").is_err());
        assert!(has_drive("e:/x") && !has_drive("/srv") && !has_drive("ab:/x"));
    }

    #[test]
    fn escapes_and_devices_are_refused() {
        for path in [
            r"C:\work\..\Windows",
            r"\\server\share\app",
            "//server/share/app",
            r"\\?\C:\work",
            r"\\.\PhysicalDrive0",
            r"\??\C:\work",
            "C:/work/NUL",
            "C:/work/com1.txt",
            "C:/work/file:stream",
            "C:/work/dots.",
            "C:/work/a\nb",
            "C:/work/what?",
        ] {
            assert!(project(path).is_err(), "{path}");
        }
        for rel in ["../x", "a/../../x", r"a\..\x", "/etc", r"\Windows", "C:/x", "C:x", "a/aux", "a/b::$DATA", r"\\s\x"] {
            assert!(relative(rel).is_err(), "{rel}");
        }
        assert_eq!(relative(r"src\.\main file.rs").unwrap(), "src/main file.rs");
        assert_eq!(relative("console/com10").unwrap(), "console/com10");
    }

    #[test]
    fn comparison_ignores_case() {
        assert!(same("C:/Work/App", r"c:\work\app\"));
        assert!(!same("C:/Work/App2", "C:/Work/App"));
        assert_eq!(join("C:/work", "a/b").unwrap(), "C:/work/a/b");
        assert_eq!(join("C:/", "a").unwrap(), "C:/a");
    }

    #[test]
    fn local_copies_stay_inside() {
        let base = Path::new("/cache/p");
        assert_eq!(local_child(base, "src/a.rs").unwrap(), base.join("src").join("a.rs"));
        for rel in ["C:/Windows", "../x", "/etc/passwd", r"..\x"] {
            assert!(local_child(base, rel).is_err(), "{rel}");
        }
    }
}
