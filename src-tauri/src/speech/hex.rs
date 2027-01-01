//! Finds an installed Hex, whose `hex mcp` shares its meeting transcripts.

use std::path::{Path, PathBuf};

fn candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        let inside = "Hex.app/Contents/MacOS/hex";
        out.push(Path::new("/Applications").join(inside));
        if let Some(home) = &home {
            out.push(home.join("Applications").join(inside));
        }
    }
    if cfg!(windows) {
        if let Some(data) = std::env::var_os("APPDATA") {
            out.push(PathBuf::from(data).join("hex").join("bin").join("hex.com"));
        }
        return out;
    }
    if let Some(home) = &home {
        out.push(home.join(".local/bin/hex"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        out.extend(std::env::split_paths(&path).filter(|dir| dir.is_absolute()).map(|dir| dir.join("hex")));
    }
    out
}

/// Other tools are called `hex` too. Only a copy that lives with the Hex app counts.
pub(super) fn belongs_to_hex(real: &Path) -> bool {
    let path = real.to_string_lossy().replace('\\', "/").to_lowercase();
    path.contains("/hex.app/contents/")
        || path.contains("/hex/bin/")
        || path.contains("/.local/share/hex/")
        || path.contains("/opt/hex/")
}

pub(super) fn find() -> Option<String> {
    candidates()
        .into_iter()
        .find(|path| {
            path.is_file()
                && (belongs_to_hex(path)
                    || std::fs::canonicalize(path).is_ok_and(|real| belongs_to_hex(&real)))
        })
        .map(|path| path.to_string_lossy().into_owned())
}
