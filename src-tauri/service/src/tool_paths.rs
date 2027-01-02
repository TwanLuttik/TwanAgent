//! Where a file tool's path points. Models often send absolute paths, so one inside the
//! workspace is accepted. Each chat also gets a scratch folder outside the project.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};

use crate::error::{Error, Result};
use crate::paths::{native_source, relative_to, slash_path};

/// Alias for this chat's scratch folder, such as `scratch://notes.md`.
pub const SCRATCH_ALIAS: &str = "scratch://";
/// Environment variable that holds the scratch folder in agent commands.
pub const SCRATCH_VAR: &str = "SCRATCH";
const SCRATCH_KEEP: Duration = Duration::from_secs(14 * 24 * 60 * 60);

thread_local! {
    static SCRATCH: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// The folder that holds every chat's scratch folder.
fn scratch_base() -> PathBuf {
    #[cfg(unix)]
    let name = {
        extern "C" {
            fn getuid() -> u32;
        }
        format!("twanagent-scratch-{}", unsafe { getuid() })
    };
    #[cfg(not(unix))]
    let name = "twanagent-scratch".to_string();
    std::env::temp_dir().join(name)
}

/// This chat's scratch folder. Nothing is created here.
pub fn scratch_dir(conversation_id: &str) -> PathBuf {
    let id = conversation_id.trim();
    let plain = !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    let name = if plain {
        id.to_string()
    } else {
        Sha256::digest(id.as_bytes())
            .iter()
            .take(12)
            .map(|b| format!("{b:02x}"))
            .collect()
    };
    scratch_base().join(name)
}

/// The scratch folder as the model should write it.
pub fn scratch_label(conversation_id: &str) -> String {
    native_source(&scratch_dir(conversation_id).to_string_lossy())
}

/// One system prompt line about the scratch folder.
pub fn scratch_prompt(conversation_id: &str) -> String {
    let var = if cfg!(windows) {
        format!("%{SCRATCH_VAR}%")
    } else {
        format!("${SCRATCH_VAR}")
    };
    format!(
        "{SCRATCH_PROMPT_START} {}. Use it, or {SCRATCH_ALIAS}<name>, for temporary files that do not belong in the project. File tools and shell commands can both use it, and shell commands see it as {var}.",
        scratch_label(conversation_id)
    )
}

pub const SCRATCH_PROMPT_START: &str = "Scratch folder for this chat:";

fn private_dir(dir: &Path) -> Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(Error::Other("the scratch folder is not a folder".into()));
            }
            // /tmp is shared on Linux. A folder another user made there is not ours.
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                extern "C" {
                    fn getuid() -> u32;
                }
                if meta.uid() != unsafe { getuid() } {
                    return Err(Error::Other("the scratch folder belongs to another user".into()));
                }
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(dir) {
                Err(err) if err.kind() != std::io::ErrorKind::AlreadyExists => Err(err.into()),
                Err(_) => private_dir(dir),
                Ok(()) => Ok(()),
            }
        }
        Err(err) => Err(err.into()),
    }
}

/// The folder holding every scratch folder, and the name of this chat's.
pub(crate) fn scratch_place(conversation_id: &str) -> (PathBuf, String) {
    let dir = scratch_dir(conversation_id);
    (scratch_base(), dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

/// This chat's scratch folder when it exists and is really ours. Nothing is created.
pub(crate) fn existing_scratch(conversation_id: &str) -> Option<PathBuf> {
    let dir = scratch_dir(conversation_id);
    for d in [scratch_base(), dir.clone()] {
        fs::symlink_metadata(&d).ok()?;
        private_dir(&d).ok()?;
    }
    fs::canonicalize(dir).ok()
}

/// Create this chat's scratch folder if needed.
pub fn ensure_scratch(conversation_id: &str) -> Result<PathBuf> {
    let base = scratch_base();
    private_dir(&base)?;
    static PRUNED: std::sync::Once = std::sync::Once::new();
    PRUNED.call_once(|| prune(&base, SCRATCH_KEEP));
    let dir = scratch_dir(conversation_id);
    private_dir(&dir)?;
    Ok(dir)
}

fn prune(base: &Path, keep: Duration) {
    let Ok(rows) = fs::read_dir(base) else {
        return;
    };
    for row in rows.flatten() {
        let Ok(meta) = row.metadata() else { continue };
        let age = meta
            .modified()
            .ok()
            .and_then(|at| SystemTime::now().duration_since(at).ok());
        if meta.is_dir() && age.is_some_and(|age| age > keep) {
            let _ = fs::remove_dir_all(row.path());
        }
    }
}

/// Expose this chat's scratch folder to commands run inside `body` on this thread.
pub fn with_scratch<T>(conversation_id: &str, body: impl FnOnce() -> T) -> T {
    struct Restore(Option<String>);
    impl Drop for Restore {
        fn drop(&mut self) {
            SCRATCH.with(|slot| *slot.borrow_mut() = self.0.take());
        }
    }
    let dir = ensure_scratch(conversation_id)
        .ok()
        .map(|_| scratch_label(conversation_id));
    let _restore = Restore(SCRATCH.with(|slot| slot.replace(dir)));
    body()
}

pub(crate) fn current_scratch() -> Option<String> {
    SCRATCH.with(|slot| slot.borrow().clone())
}

pub fn apply_scratch_env(cmd: &mut std::process::Command) {
    if let Some(dir) = current_scratch() {
        cmd.env(SCRATCH_VAR, dir);
    }
}

pub fn is_absolute(path: &str) -> bool {
    let path = path.trim();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || Path::new(path).is_absolute()
        || (path.len() >= 3
            && path.as_bytes()[0].is_ascii_alphabetic()
            && path.as_bytes()[1] == b':'
            && matches!(path.as_bytes()[2], b'/' | b'\\'))
}

pub(crate) fn expand_home(path: &str) -> String {
    let path = path.trim();
    let rest = if path == "~" {
        Some("")
    } else {
        path.strip_prefix("~/")
    };
    match rest {
        Some(rest) => {
            let home = crate::capabilities::user_home();
            if home.as_os_str().is_empty() {
                path.to_string()
            } else {
                home.join(rest).to_string_lossy().into_owned()
            }
        }
        None => path.to_string(),
    }
}

/// The part of an absolute `path` below `root`. Matches the given and the resolved
/// spelling of `root`, so `/var/...` and `/private/var/...` are the same on macOS.
/// `..` in the remainder is left for the resolver to check.
pub fn inside(root: &Path, path: &str) -> Option<String> {
    let path = expand_home(path);
    if !is_absolute(&path) || path.contains('\0') {
        return None;
    }
    let given = Path::new(&path);
    if let Some(rel) = relative_to(root, given) {
        return Some(rel);
    }
    let real = fs::canonicalize(root).ok()?;
    if let Some(rel) = relative_to(&real, given) {
        return Some(rel);
    }
    if path.starts_with("\\\\") || path.starts_with("//") {
        return None;
    }
    // The caller may have used another spelling of a parent folder. Resolve only the
    // parents down to `root`, so a symlink inside `root` is still checked later.
    let parts: Vec<_> = given.components().collect();
    let mut prefix = PathBuf::new();
    for (i, part) in parts.iter().enumerate() {
        prefix.push(part);
        if !prefix.has_root() {
            continue;
        }
        let Ok(resolved) = fs::canonicalize(&prefix) else {
            return None;
        };
        if resolved == real {
            let rest: PathBuf = parts[i + 1..].iter().collect();
            return Some(slash_path(&rest));
        }
    }
    None
}

#[derive(Debug, PartialEq)]
pub enum Target {
    /// Relative to the workspace.
    Workspace(String),
    /// Relative to a folder outside the workspace.
    Outside { root: PathBuf, rel: String },
}

/// Route one file tool path. `conversation_id` enables the scratch folder and, for
/// reading, the folders of enabled skills.
pub fn route(workspace: &Path, conversation_id: Option<&str>, tool: &str, path: &str) -> Result<Target> {
    let trimmed = path.trim();
    let alias = trimmed
        .strip_prefix(SCRATCH_ALIAS)
        .or_else(|| (trimmed == "scratch:").then_some(""))
        .or_else(|| trimmed.strip_prefix("$SCRATCH/"))
        .or_else(|| (trimmed == "$SCRATCH").then_some(""));
    if let Some(rest) = alias {
        let Some(id) = conversation_id else {
            return Err(Error::Other("there is no scratch folder here".into()));
        };
        return Ok(Target::Outside {
            root: ensure_scratch(id)?,
            rel: rest.trim_start_matches('/').to_string(),
        });
    }
    let full = expand_home(trimmed);
    if !is_absolute(&full) {
        return Ok(Target::Workspace(path.to_string()));
    }
    if let Some(rel) = inside(workspace, &full) {
        return Ok(Target::Workspace(rel));
    }
    let Some(id) = conversation_id else {
        return Err(outside(workspace, trimmed, None));
    };
    if let Some(rel) = inside(&scratch_dir(id), &full) {
        return Ok(Target::Outside {
            root: ensure_scratch(id)?,
            rel,
        });
    }
    if matches!(tool, "read_file" | "list_dir" | "grep" | "glob") {
        if let Some((root, rel)) = crate::capabilities::skill_path(id, &full) {
            return Ok(Target::Outside { root, rel });
        }
    }
    Err(outside(workspace, trimmed, Some(id)))
}

pub fn outside(workspace: &Path, path: &str, conversation_id: Option<&str>) -> Error {
    let mut text = format!(
        "{path} is outside the workspace {}. Use a path inside it.",
        native_source(&workspace.to_string_lossy())
    );
    if let Some(id) = conversation_id {
        text.push_str(&format!(
            " For temporary files use this chat's scratch folder {} (or {SCRATCH_ALIAS}<name>).",
            scratch_label(id)
        ));
    }
    Error::Other(text)
}

/// Whether `path` needs routing at all.
pub fn needs_route(path: &str) -> bool {
    let path = path.trim();
    is_absolute(path)
        || path == "~"
        || path.starts_with("~/")
        || path.starts_with(SCRATCH_ALIAS)
        || path == "scratch:"
        || path == "$SCRATCH"
        || path.starts_with("$SCRATCH/")
}

/// The path shown back to the model for a file in an outside folder.
pub fn shown(root: &Path, rel: &str) -> String {
    let root = native_source(&root.to_string_lossy());
    if rel.is_empty() {
        return root;
    }
    let joined = format!("{}/{rel}", root.trim_end_matches(['/', '\\']));
    native_source(&joined)
}

/// Put `root` in front of each search hit, so the model can pass it to read_file.
pub fn prefix_hits(text: &str, root: &Path) -> String {
    if text.starts_with("No ") {
        return text.to_string();
    }
    let prefix = format!("{}/", slash_path(root));
    text.lines()
        .map(|line| {
            if line.starts_with('…') || line.starts_with("No ") {
                line.to_string()
            } else {
                format!("{prefix}{line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absolute_paths_inside_the_workspace_become_relative() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        fs::create_dir_all(root.join("src")).unwrap();
        let abs = root.join("src/new.rs").to_string_lossy().into_owned();
        assert_eq!(route(&root, None, "read_file", &abs).unwrap(), Target::Workspace("src/new.rs".into()));
        let real = fs::canonicalize(&root).unwrap().join("src");
        assert_eq!(inside(&root, &real.to_string_lossy()).as_deref(), Some("src"));
        assert_eq!(inside(&real.join("..").canonicalize().unwrap(), &abs).as_deref(), Some("src/new.rs"));
        assert_eq!(inside(&root, &root.to_string_lossy()).as_deref(), Some(""));
        assert_eq!(route(&root, None, "read_file", "src/a.rs").unwrap(), Target::Workspace("src/a.rs".into()));
        let sibling = dir.path().join("app-two/a.rs").to_string_lossy().into_owned();
        let err = route(&root, None, "read_file", &sibling).unwrap_err().to_string();
        assert!(err.contains("outside the workspace"), "{err}");
        let escape = format!("{}/../secret", root.display());
        let Target::Workspace(rel) = route(&root, None, "read_file", &escape).unwrap() else {
            panic!("expected a workspace path");
        };
        assert!(crate::files::resolve(&root, &rel).is_err());
    }

    #[test]
    fn each_chat_has_its_own_scratch_folder() {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let Target::Outside { root, rel } = route(dir.path(), Some(&id), "write_file", "scratch://a/b.md").unwrap() else {
            panic!("expected scratch");
        };
        assert_eq!(rel, "a/b.md");
        assert!(root.is_dir());
        let abs = shown(&root, "a/b.md");
        assert_eq!(
            route(dir.path(), Some(&id), "read_file", &abs).unwrap(),
            Target::Outside { root: root.clone(), rel: "a/b.md".into() }
        );
        assert!(route(dir.path(), Some("another-chat"), "read_file", &abs).is_err());
        assert!(scratch_dir("../../etc").starts_with(scratch_base()));
        with_scratch(&id, || assert!(current_scratch().is_some()));
        assert!(current_scratch().is_none());
        let _ = fs::remove_dir_all(root);
    }
}
