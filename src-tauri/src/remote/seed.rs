//! Copy a local project onto a server before the first message of a chat.
//! The archive is the working tree with Git's ignored files and `.git` left out.

use std::fs;
use std::path::Path;
use std::process::Command;

use super::config::validate_remote_path;
use super::ssh::shell_single_quote;
use crate::error::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
struct GitRule {
    negated: bool,
    directory: bool,
    pattern: String,
}

pub fn seed_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(Error::Other("project name is empty".into()));
    }
    let mut kept = String::new();
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' || ch == '-' || ch == ' ' {
            kept.push(ch);
        }
    }
    let collapsed = kept.split_whitespace().collect::<Vec<_>>().join("-");
    let name: String = collapsed
        .trim_matches(|ch| ch == '.' || ch == '-')
        .chars()
        .take(80)
        .collect();
    if name.is_empty() || name == "." || name == ".." {
        return Err(Error::Other("project name is empty".into()));
    }
    Ok(name)
}

/// `~/projects/<name>` on the server. The home directory must already be absolute.
pub fn seed_remote_dir(home: &str, name: &str) -> Result<String> {
    let home = validate_remote_path(home)?;
    let name = seed_name(name)?;
    if super::config::is_windows_path(&home) {
        return Ok(twanagent_service::winpath::join(&home, &format!("projects/{name}"))?);
    }
    Ok(format!("{home}/projects/{name}"))
}

/// Replace that project folder with the archive on stdin. Refuses any other directory.
pub fn seed_extract_command(remote_path: &str) -> Result<String> {
    let remote = validate_remote_path(remote_path)?;
    if super::config::is_windows_path(&remote) {
        return Err(Error::Other("a Windows path needs a Windows machine".into()));
    }
    let marker = "/projects/";
    let Some(at) = remote.rfind(marker) else {
        return Err(Error::Other(
            "refusing to replace a folder outside projects".into(),
        ));
    };
    let name = &remote[at + marker.len()..];
    if name.is_empty() || name.contains('/') || name == "." || name == ".." {
        return Err(Error::Other(
            "refusing to replace a folder outside projects".into(),
        ));
    }
    let quoted = shell_single_quote(&remote);
    Ok(format!(
        "rm -rf {quoted} && mkdir -p {quoted} && tar -xzf - -C {quoted}"
    ))
}

fn seed_keeps(relative: &str) -> bool {
    let path = relative.trim_matches('/');
    if path.is_empty() || path == ".git" || path.starts_with(".git/") {
        return false;
    }
    !path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
}

fn parse_gitignore(text: &str) -> Vec<GitRule> {
    let mut rules = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let negated = line.starts_with('!');
        let body = if negated { &line[1..] } else { line };
        let directory = body.ends_with('/');
        let body = body.trim_end_matches('/');
        let pattern = body.trim_start_matches('/');
        if pattern.is_empty() {
            continue;
        }
        rules.push(GitRule {
            negated,
            directory,
            pattern: pattern.to_string(),
        });
    }
    rules
}

fn path_ignored(rules: &[GitRule], relative: &str, is_dir: bool) -> bool {
    let path = relative.trim_matches('/');
    let mut ignored = false;
    for rule in rules {
        if rule_hits(rule, path, is_dir) {
            ignored = !rule.negated;
        }
    }
    ignored
}

fn rule_hits(rule: &GitRule, path: &str, is_dir: bool) -> bool {
    if rule.pattern.contains('/') {
        if (!rule.directory || is_dir) && glob_match(&rule.pattern, path) {
            return true;
        }
        return rule.directory
            && ancestor_paths(path, is_dir)
                .iter()
                .any(|dir| glob_match(&rule.pattern, dir));
    }
    if rule.directory {
        return directory_names(path, is_dir)
            .iter()
            .any(|name| glob_match(&rule.pattern, name));
    }
    let base = path.rsplit('/').next().unwrap_or(path);
    glob_match(&rule.pattern, base)
}

fn directory_names(path: &str, is_dir: bool) -> Vec<&str> {
    let mut names: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if !is_dir {
        names.pop();
    }
    names
}

fn ancestor_paths(path: &str, is_dir: bool) -> Vec<String> {
    let names = directory_names(path, is_dir);
    let mut out = Vec::new();
    let mut current = String::new();
    for (index, name) in names.iter().enumerate() {
        if index > 0 {
            current.push('/');
        }
        current.push_str(name);
        if index + 1 != names.len() || !is_dir {
            out.push(current.clone());
        }
    }
    out
}

fn glob_match(pattern: &str, text: &str) -> bool {
    glob_at(pattern.as_bytes(), text.as_bytes())
}

fn glob_at(pattern: &[u8], text: &[u8]) -> bool {
    if pattern.is_empty() {
        return text.is_empty();
    }
    if pattern[0] == b'*' {
        let double = pattern.get(1) == Some(&b'*');
        let mut rest = if double { &pattern[2..] } else { &pattern[1..] };
        if double && rest.first() == Some(&b'/') {
            rest = &rest[1..];
        }
        if glob_at(rest, text) {
            return true;
        }
        for (index, byte) in text.iter().enumerate() {
            if !double && *byte == b'/' {
                break;
            }
            if glob_at(rest, &text[index + 1..]) {
                return true;
            }
        }
        return false;
    }
    if text.is_empty() {
        return false;
    }
    if pattern[0] == b'?' {
        return text[0] != b'/' && glob_at(&pattern[1..], &text[1..]);
    }
    pattern[0] == text[0] && glob_at(&pattern[1..], &text[1..])
}

pub fn project_files(root: &Path) -> Result<Vec<String>> {
    if root.join(".git").is_dir() {
        if let Some(files) = git_listed(root)? {
            return Ok(files);
        }
    }
    let rules = fs::read_to_string(root.join(".gitignore")).unwrap_or_default();
    let parsed = parse_gitignore(&rules);
    let mut out = Vec::new();
    walk_files(root, root, &parsed, &mut out)?;
    out.sort();
    out.dedup();
    Ok(out)
}

fn git_listed(root: &Path) -> Result<Option<Vec<String>>> {
    let out = Command::new("git")
        .args([
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ])
        .current_dir(root)
        .output()
        .map_err(|err| Error::Other(format!("could not list project files: {err}")))?;
    if !out.status.success() {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut files = Vec::new();
    for raw in text.split('\0') {
        let path = raw.trim().replace('\\', "/");
        if seed_keeps(&path) {
            files.push(path);
        }
    }
    files.sort();
    files.dedup();
    Ok(Some(files))
}

fn walk_files(root: &Path, dir: &Path, rules: &[GitRule], out: &mut Vec<String>) -> Result<()> {
    let entries =
        fs::read_dir(dir).map_err(|err| Error::Other(format!("could not read project: {err}")))?;
    for entry in entries {
        let entry = entry.map_err(|err| Error::Other(format!("could not read project: {err}")))?;
        let path = entry.path();
        let relative = match path.strip_prefix(root) {
            Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
            Err(_) => continue,
        };
        if !seed_keeps(&relative) {
            continue;
        }
        let kind = entry
            .file_type()
            .map_err(|err| Error::Other(format!("could not read project: {err}")))?;
        if kind.is_symlink() {
            continue;
        }
        let is_dir = kind.is_dir();
        if path_ignored(rules, &relative, is_dir) {
            continue;
        }
        if is_dir {
            walk_files(root, &path, rules, out)?;
        } else if kind.is_file() {
            out.push(relative);
        }
    }
    Ok(())
}

pub fn gzip_project(root: &Path) -> Result<Vec<u8>> {
    let files = project_files(root)?;
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    {
        let mut archive = tar::Builder::new(&mut encoder);
        for relative in files {
            let path = root.join(&relative);
            if !path.is_file() || !stays_inside(root, &path) {
                continue;
            }
            archive
                .append_path_with_name(&path, &relative)
                .map_err(|err| Error::Other(format!("could not pack {relative}: {err}")))?;
        }
        archive
            .finish()
            .map_err(|err| Error::Other(format!("could not pack the project: {err}")))?;
    }
    encoder
        .finish()
        .map_err(|err| Error::Other(format!("could not pack the project: {err}")))
}

/// The files `gzip_project` would pack.
pub fn copyable_files(root: &Path) -> Result<Vec<String>> {
    let mut files = project_files(root)?;
    files.retain(|relative| {
        let path = root.join(relative);
        path.is_file() && stays_inside(root, &path)
    });
    Ok(files)
}

fn stays_inside(root: &Path, path: &Path) -> bool {
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    path.starts_with(root)
}

/// Where the unpacked project should open, plus the name shown in the sidebar.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct SeededProject {
    pub workspace: String,
    pub name: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn remote_dir_uses_the_servers_projects_folder() {
        assert_eq!(
            seed_remote_dir("/root", "ascii-train-map").unwrap(),
            "/root/projects/ascii-train-map"
        );
        assert!(seed_remote_dir("relative", "demo").is_err());
        assert!(seed_remote_dir("/root", "..").is_err());
        assert!(seed_remote_dir("/root", "").is_err());
    }

    #[test]
    fn extract_replaces_only_that_project_folder() {
        assert_eq!(
            seed_extract_command("/root/projects/demo").unwrap(),
            "rm -rf '/root/projects/demo' && mkdir -p '/root/projects/demo' && tar -xzf - -C '/root/projects/demo'"
        );
        assert!(seed_extract_command("/root").is_err());
        assert!(seed_extract_command("/root/projects/demo/nested").is_err());
    }

    #[test]
    fn gitignore_drops_ignored_files_and_keeps_the_rest() {
        let rules = parse_gitignore("node_modules/\n.env\n*.log\n!keep.log\n# comment\n\n");
        assert!(path_ignored(&rules, "node_modules/leftpad/index.js", false));
        assert!(path_ignored(&rules, ".env", false));
        assert!(path_ignored(&rules, "notes.log", false));
        assert!(!path_ignored(&rules, "keep.log", false));
        assert!(!path_ignored(&rules, "src/main.ts", false));
        assert!(!path_ignored(&rules, "README.md", false));
        assert!(!seed_keeps(".git/config"));
        assert!(!seed_keeps(".git"));
    }

    #[test]
    fn archive_skips_gitignore_and_git_metadata() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join(".gitignore"),
            "node_modules/\n.env\n*.log\n!keep.log\n",
        )
        .unwrap();
        fs::write(root.path().join("README.md"), "hi\n").unwrap();
        fs::create_dir_all(root.path().join("src")).unwrap();
        fs::write(root.path().join("src/main.ts"), "export {}\n").unwrap();
        fs::create_dir_all(root.path().join("node_modules/pkg")).unwrap();
        fs::write(root.path().join("node_modules/pkg/index.js"), "nope\n").unwrap();
        fs::write(root.path().join(".env"), "SECRET=1\n").unwrap();
        fs::write(root.path().join("notes.log"), "noise\n").unwrap();
        fs::write(root.path().join("keep.log"), "keep\n").unwrap();
        fs::create_dir_all(root.path().join(".git")).unwrap();
        fs::write(root.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

        let names = archive_names(&gzip_project(root.path()).unwrap());
        assert!(names.iter().any(|path| path == "README.md"));
        assert!(names.iter().any(|path| path == "src/main.ts"));
        assert!(names.iter().any(|path| path == "keep.log"));
        assert!(names.iter().any(|path| path == ".gitignore"));
        assert!(!names.iter().any(|path| path.contains("node_modules")));
        assert!(!names
            .iter()
            .any(|path| path.ends_with(".env") || path.contains("/.env")));
        assert!(!names.iter().any(|path| path == "notes.log"));
        assert!(!names
            .iter()
            .any(|path| path == ".git" || path.starts_with(".git/")));
    }

    #[test]
    fn git_listing_skips_ignored_and_untracked_build_output() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        fs::write(dir.join(".gitignore"), "node_modules/\n.env*\nskip/\n").unwrap();
        fs::write(dir.join("README.md"), "hello\n").unwrap();
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        fs::write(dir.join("node_modules/pkg.js"), "nope\n").unwrap();
        fs::write(dir.join(".env"), "SECRET=1\n").unwrap();
        git(dir, &["init", "-b", "main"]);
        git(dir, &["config", "--local", "commit.gpgsign", "false"]);
        git(dir, &["config", "user.email", "dev@example.com"]);
        git(dir, &["config", "user.name", "Dev"]);
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "init"]);
        fs::write(dir.join("new.txt"), "fresh\n").unwrap();
        fs::create_dir_all(dir.join("skip")).unwrap();
        fs::write(dir.join("skip/left.txt"), "nope\n").unwrap();

        let files = project_files(dir).unwrap();
        assert!(files.iter().any(|path| path == "README.md"));
        assert!(files.iter().any(|path| path == ".gitignore"));
        assert!(files.iter().any(|path| path == "new.txt"));
        assert!(!files.iter().any(|path| path.contains("node_modules")));
        assert!(!files
            .iter()
            .any(|path| path == ".env" || path.ends_with("/.env")));
        assert!(!files.iter().any(|path| path.starts_with("skip/")));
        assert!(!files
            .iter()
            .any(|path| path == ".git" || path.starts_with(".git/")));
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn archive_names(bytes: &[u8]) -> Vec<String> {
        let decoder = flate2::read::GzDecoder::new(bytes);
        let mut archive = tar::Archive::new(decoder);
        let mut names = Vec::new();
        for entry in archive.entries().unwrap() {
            let entry = entry.unwrap();
            let path = entry.path().unwrap().to_string_lossy().replace('\\', "/");
            if path.ends_with('/') {
                continue;
            }
            names.push(path);
        }
        names.sort();
        names
    }
}
