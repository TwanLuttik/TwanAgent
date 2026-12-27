//! Workspace search shared by the desktop and the hosted server.
//!
//! `grep` finds lines. `glob` finds paths. Both stay inside the workspace and skip the
//! same heavy trees `list_dir` already ignores. The result is plain text the model reads.

use std::fs;
use std::path::Path;

use crate::error::{Error, Result};
use crate::files;

const MAX_MATCHES: usize = 100;
const MAX_FILES: usize = 200;
const MAX_OUTPUT: usize = 40_000;
const SNIPPET: usize = 240;

const HEAVY_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    ".git",
    "worktrees",
    "__pycache__",
    ".next",
    ".turbo",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrepQuery {
    pub pattern: String,
    pub path: String,
    pub glob: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobQuery {
    pub pattern: String,
    pub path: String,
}

pub fn grep(workspace: &Path, query: &GrepQuery) -> Result<String> {
    let pattern = query.pattern.trim();
    if pattern.is_empty() {
        return Err(Error::Other("pattern is empty".into()));
    }
    let needle = pattern.to_ascii_lowercase();
    let glob = query.glob.trim();
    let workspace = files::resolve(workspace, "")?;
    let root = files::resolve(&workspace, &query.path)?;
    if !root.exists() {
        return Err(Error::Other("path was not found".into()));
    }
    let mut hits: Vec<String> = Vec::new();
    let mut truncated = false;
    if root.is_file() {
        scan_file(&workspace, &root, &needle, glob, &mut hits, &mut truncated)?;
    } else if root.is_dir() {
        walk_grep(&workspace, &root, &needle, glob, &mut hits, &mut truncated)?;
    } else {
        return Err(Error::Other("path was not found".into()));
    }
    Ok(finish(
        &hits,
        truncated || hits.len() >= MAX_MATCHES,
        &grep_empty(pattern, query.path.trim(), glob),
    ))
}

pub fn glob(workspace: &Path, query: &GlobQuery) -> Result<String> {
    let pattern = query.pattern.trim();
    if pattern.is_empty() {
        return Err(Error::Other("pattern is empty".into()));
    }
    let workspace = files::resolve(workspace, "")?;
    let root = files::resolve(&workspace, &query.path)?;
    if !root.is_dir() {
        return Err(Error::Other("path is not a folder".into()));
    }
    let mut hits: Vec<String> = Vec::new();
    let mut truncated = false;
    walk_glob(&workspace, &root, pattern, &mut hits, &mut truncated)?;
    hits.sort();
    Ok(finish(
        &hits,
        truncated || hits.len() >= MAX_FILES,
        "No files.",
    ))
}

/// First batch stays small so a common word stops after a few files.
/// Later batches are wide enough that a rare word is not one thread.
const FIRST_WAVE: usize = 32;
const LATER_WAVE: usize = 256;

fn walk_grep(
    workspace: &Path,
    dir: &Path,
    needle: &str,
    glob: &str,
    hits: &mut Vec<String>,
    truncated: &mut bool,
) -> Result<()> {
    let mut batch = Vec::new();
    let mut queued = 0usize;
    walk_grep_into(
        workspace,
        dir,
        needle,
        glob,
        hits,
        truncated,
        &mut batch,
        &mut queued,
    )?;
    if hits.len() >= MAX_MATCHES {
        *truncated = true;
        return Ok(());
    }
    flush_wave(
        workspace,
        needle,
        glob,
        &mut batch,
        &mut queued,
        hits,
        truncated,
    )
}

fn walk_grep_into(
    workspace: &Path,
    dir: &Path,
    needle: &str,
    glob: &str,
    hits: &mut Vec<String>,
    truncated: &mut bool,
    batch: &mut Vec<std::path::PathBuf>,
    queued: &mut usize,
) -> Result<()> {
    if hits.len() >= MAX_MATCHES {
        *truncated = true;
        return Ok(());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    let mut rows: Vec<_> = entries.filter_map(|entry| entry.ok()).collect();
    rows.sort_by_key(|entry| entry.file_name());
    for entry in rows {
        if hits.len() >= MAX_MATCHES {
            *truncated = true;
            return Ok(());
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if HEAVY_DIRS.contains(&name.as_str()) {
            continue;
        }
        let full = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if is_dir {
            walk_grep_into(
                workspace, &full, needle, glob, hits, truncated, batch, queued,
            )?;
        } else if entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            let rel = relative(workspace, &full);
            if !matches_glob(glob, &rel) {
                continue;
            }
            batch.push(full);
            if batch.len() >= wave_limit(*queued) {
                flush_wave(workspace, needle, glob, batch, queued, hits, truncated)?;
            }
        }
    }
    Ok(())
}

fn wave_limit(queued: usize) -> usize {
    if queued < FIRST_WAVE {
        FIRST_WAVE
    } else {
        LATER_WAVE
    }
}

fn flush_wave(
    workspace: &Path,
    needle: &str,
    glob: &str,
    batch: &mut Vec<std::path::PathBuf>,
    queued: &mut usize,
    hits: &mut Vec<String>,
    truncated: &mut bool,
) -> Result<()> {
    let files = std::mem::take(batch);
    if files.is_empty() || hits.len() >= MAX_MATCHES {
        return Ok(());
    }
    *queued += files.len();
    if files.len() < 8 {
        for path in &files {
            scan_file(workspace, path, needle, glob, hits, truncated)?;
            if hits.len() >= MAX_MATCHES {
                *truncated = true;
                return Ok(());
            }
        }
        return Ok(());
    }
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
        .clamp(2, 8);
    let width = (files.len() + workers - 1) / workers;
    let parts = std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for group in files.chunks(width.max(1)) {
            handles.push(scope.spawn(|| scan_group(workspace, group, needle, glob)));
        }
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap_or_else(|_| (Vec::new(), false)))
            .collect::<Vec<_>>()
    });
    for (local, local_truncated) in parts {
        if local_truncated {
            *truncated = true;
        }
        for hit in local {
            if hits.len() >= MAX_MATCHES {
                *truncated = true;
                return Ok(());
            }
            hits.push(hit);
        }
    }
    Ok(())
}

fn scan_group(
    workspace: &Path,
    files: &[std::path::PathBuf],
    needle: &str,
    glob: &str,
) -> (Vec<String>, bool) {
    let mut hits = Vec::new();
    let mut truncated = false;
    for path in files {
        if hits.len() >= MAX_MATCHES {
            truncated = true;
            break;
        }
        if scan_file(workspace, path, needle, glob, &mut hits, &mut truncated).is_err() {
            break;
        }
        if truncated {
            break;
        }
    }
    (hits, truncated)
}

fn scan_file(
    workspace: &Path,
    path: &Path,
    needle: &str,
    glob: &str,
    hits: &mut Vec<String>,
    truncated: &mut bool,
) -> Result<()> {
    if hits.len() >= MAX_MATCHES {
        *truncated = true;
        return Ok(());
    }
    let rel = relative(workspace, path);
    if !matches_glob(glob, &rel) {
        return Ok(());
    }
    // The walk already stayed inside the workspace and did not follow links.
    // `read_file` would resolve that path again, once per file.
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() <= files::READ_LIMIT as u64 => {}
        _ => return Ok(()),
    }
    let bytes = match fs::read(path) {
        Ok(bytes) if bytes.len() <= files::READ_LIMIT && !bytes.contains(&0) => bytes,
        _ => return Ok(()),
    };
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return Ok(()),
    };
    for (index, line) in text.lines().enumerate() {
        if hits.len() >= MAX_MATCHES {
            *truncated = true;
            return Ok(());
        }
        if contains_ascii_ignore(line, needle) {
            hits.push(format!("{rel}:{}:{}", index + 1, clip(line)));
        }
    }
    Ok(())
}

/// `needle` is already ASCII-lowercased. Avoids a fresh String per line.
fn contains_ascii_ignore(haystack: &str, needle: &str) -> bool {
    let hay = haystack.as_bytes();
    let needle = needle.as_bytes();
    if needle.is_empty() || needle.len() > hay.len() {
        return needle.is_empty();
    }
    let last = hay.len() - needle.len();
    let mut index = 0;
    while index <= last {
        if hay[index..index + needle.len()]
            .iter()
            .zip(needle)
            .all(|(byte, want)| byte.to_ascii_lowercase() == *want)
        {
            return true;
        }
        index += 1;
    }
    false
}

fn walk_glob(
    workspace: &Path,
    dir: &Path,
    pattern: &str,
    hits: &mut Vec<String>,
    truncated: &mut bool,
) -> Result<()> {
    if hits.len() >= MAX_FILES {
        *truncated = true;
        return Ok(());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    let mut rows: Vec<_> = entries.filter_map(|entry| entry.ok()).collect();
    rows.sort_by_key(|entry| entry.file_name());
    for entry in rows {
        if hits.len() >= MAX_FILES {
            *truncated = true;
            return Ok(());
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if HEAVY_DIRS.contains(&name.as_str()) {
            continue;
        }
        let full = entry.path();
        let rel = relative(workspace, &full);
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if matches_glob(pattern, &rel) {
            hits.push(rel);
        }
        if is_dir {
            walk_glob(workspace, &full, pattern, hits, truncated)?;
        }
    }
    Ok(())
}

fn relative(workspace: &Path, path: &Path) -> String {
    path.strip_prefix(workspace)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn clip(line: &str) -> String {
    let trimmed = line.trim();
    let mut chars = trimmed.chars();
    let taken: String = chars.by_ref().take(SNIPPET).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

/// What the model reads when nothing matched. Names the pattern and glob so a
/// miss is not mistaken for a file type the search skipped.
fn grep_empty(pattern: &str, path: &str, glob: &str) -> String {
    let where_text = if path.is_empty() {
        "the workspace"
    } else {
        path
    };
    let mut text = format!("No matches for \"{pattern}\" in {where_text}.");
    if glob.is_empty() {
        text.push_str(" Searched every text file. .ts, .tsx, and other source files are included.");
    } else {
        text.push_str(&format!(" File glob: {glob}."));
    }
    text.push_str(" This is a case-insensitive substring, not a regular expression. Nothing was skipped because of its extension.");
    text
}

fn finish(hits: &[String], truncated: bool, empty: &str) -> String {
    if hits.is_empty() {
        return empty.to_string();
    }
    let mut text = hits.join("\n");
    if truncated {
        text.push_str("\n…results truncated");
    }
    if text.len() > MAX_OUTPUT {
        let mut end = MAX_OUTPUT;
        while !text.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        text.truncate(end);
        text.push_str("\n…results truncated");
    }
    text
}

/// A file glob matches the whole path, or just the file name when it has no slash.
/// `*.ts` finds `src/app.ts`. `src/**/*.ts` does not match `other/app.ts`.
pub fn matches_glob(pattern: &str, rel: &str) -> bool {
    let pattern = pattern.trim();
    if pattern.is_empty() {
        return true;
    }
    // `*.rs` and `**/*.rs` are what tool calls send. The general matcher allocates.
    if let Some(ext) = bare_extension_glob(pattern) {
        return file_name_has_ext(rel, ext);
    }
    if glob_match(pattern, rel) {
        return true;
    }
    if pattern.contains('/') {
        return false;
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name != rel && glob_match(pattern, name)
}

/// `*` matches inside one path segment. `**` matches across segments, including none.
pub fn glob_match(pattern: &str, path: &str) -> bool {
    let pattern = pattern.trim().trim_start_matches("./");
    let path = path.trim().trim_start_matches("./");
    if pattern.is_empty() {
        return false;
    }
    match_parts(
        &split_glob(pattern),
        &path
            .split('/')
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>(),
    )
}

fn bare_extension_glob(pattern: &str) -> Option<&str> {
    let body = pattern.strip_prefix("**/").unwrap_or(pattern);
    let ext = body.strip_prefix("*.")?;
    if ext.is_empty() || ext.contains(['*', '?', '/', '\\']) {
        None
    } else {
        Some(ext)
    }
}

fn file_name_has_ext(rel: &str, ext: &str) -> bool {
    let name = rel.rsplit(['/', '\\']).next().unwrap_or(rel);
    let Some(dot) = name.len().checked_sub(ext.len() + 1) else {
        return false;
    };
    name.as_bytes().get(dot) == Some(&b'.') && name[dot + 1..].eq_ignore_ascii_case(ext)
}

fn split_glob(pattern: &str) -> Vec<&str> {
    pattern.split('/').filter(|part| !part.is_empty()).collect()
}

fn match_parts(pattern: &[&str], path: &[&str]) -> bool {
    if pattern.is_empty() {
        return path.is_empty();
    }
    if pattern[0] == "**" {
        if match_parts(&pattern[1..], path) {
            return true;
        }
        return !path.is_empty() && match_parts(pattern, &path[1..]);
    }
    if path.is_empty() {
        return false;
    }
    segment_match(pattern[0], path[0]) && match_parts(&pattern[1..], &path[1..])
}

/// `*` and `?` match Unicode scalar values, not bytes. A byte-wise `*` would
/// fail to match `*.ts` against a name that contains a multibyte character.
fn segment_match(pattern: &str, text: &str) -> bool {
    segment_at(
        &pattern.chars().collect::<Vec<_>>(),
        &text.chars().collect::<Vec<_>>(),
    )
}

fn segment_at(pattern: &[char], text: &[char]) -> bool {
    let mut pi = 0;
    let mut ti = 0;
    let mut star: Option<(usize, usize)> = None;
    while ti < text.len() {
        if pi < pattern.len() && (pattern[pi] == '?' || eq_ignore_char(pattern[pi], text[ti])) {
            pi += 1;
            ti += 1;
            continue;
        }
        if pi < pattern.len() && pattern[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
            continue;
        }
        if let Some((sp, st)) = star {
            pi = sp + 1;
            ti = st + 1;
            star = Some((sp, ti));
            continue;
        }
        return false;
    }
    while pi < pattern.len() && pattern[pi] == '*' {
        pi += 1;
    }
    pi == pattern.len()
}

fn eq_ignore_char(left: char, right: char) -> bool {
    left.to_ascii_lowercase() == right.to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
        fs::write(dir.path().join("src/app.ts"), "export const answer = 42;\n").unwrap();
        fs::write(dir.path().join("src/note.md"), "Answer lives in app.ts\n").unwrap();
        fs::write(
            dir.path().join("node_modules/pkg/skip.ts"),
            "export const answer = 1;\n",
        )
        .unwrap();
        fs::create_dir_all(dir.path().join("worktrees/copy")).unwrap();
        fs::write(
            dir.path().join("worktrees/copy/app.ts"),
            "export const answer = 7;\n",
        )
        .unwrap();
        fs::write(dir.path().join("README.md"), "# Demo\n").unwrap();
        dir
    }

    #[test]
    fn grep_finds_lines_and_skips_heavy_dirs() {
        let dir = sample();
        let text = grep(
            dir.path(),
            &GrepQuery {
                pattern: "answer".into(),
                path: String::new(),
                glob: "*.ts".into(),
            },
        )
        .unwrap();
        assert!(text.contains("src/app.ts:1:"), "{text}");
        assert!(!text.contains("node_modules"));
        assert!(!text.contains("worktrees"));
        assert!(!text.contains("note.md"));
        let none = grep(
            dir.path(),
            &GrepQuery {
                pattern: "missing-symbol".into(),
                path: "src".into(),
                glob: String::new(),
            },
        )
        .unwrap();
        assert!(
            none.contains("No matches for \"missing-symbol\" in src."),
            "{none}"
        );
        assert!(none.contains(".ts"), "{none}");
        assert!(none.contains("not a regular expression"), "{none}");
        let err = grep(
            dir.path(),
            &GrepQuery {
                pattern: "  ".into(),
                path: String::new(),
                glob: String::new(),
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("empty"));
    }

    #[test]
    fn grep_truncates_in_walk_order() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a", "b", "c"] {
            let folder = dir.path().join(name);
            fs::create_dir_all(&folder).unwrap();
            for file in 0..40 {
                fs::write(folder.join(format!("f{file:02}.rs")), "fn value() {}\n").unwrap();
            }
        }
        let text = grep(
            dir.path(),
            &GrepQuery {
                pattern: "value".into(),
                path: String::new(),
                glob: "*.rs".into(),
            },
        )
        .unwrap();
        let first = text.lines().next().unwrap_or("");
        assert!(first.starts_with("a/f00.rs:"), "{first}");
        assert!(text.contains("results truncated"), "{text}");
        assert!(!text.contains("c/f39.rs"), "{text}");
    }

    #[test]
    fn glob_lists_matching_paths() {
        let dir = sample();
        let text = glob(
            dir.path(),
            &GlobQuery {
                pattern: "**/*.ts".into(),
                path: String::new(),
            },
        )
        .unwrap();
        assert!(text.contains("src/app.ts"));
        assert!(!text.contains("node_modules"));
        assert!(!text.contains("worktrees"));
        assert!(!text.contains("README.md"));
        let none = glob(
            dir.path(),
            &GlobQuery {
                pattern: "*.rs".into(),
                path: String::new(),
            },
        )
        .unwrap();
        assert_eq!(none, "No files.");
    }

    #[test]
    fn bench_grep_many_files() {
        let dir = tempfile::tempdir().unwrap();
        for bucket in 0..40 {
            let folder = dir.path().join(format!("pkg{bucket}"));
            fs::create_dir_all(&folder).unwrap();
            for file in 0..40 {
                let body = format!("fn item_{bucket}_{file}() {{}}\nlet value = {file};\n");
                fs::write(folder.join(format!("file{file}.rs")), body).unwrap();
            }
        }
        let started = std::time::Instant::now();
        let text = grep(
            dir.path(),
            &GrepQuery {
                pattern: "item_39_39".into(),
                path: String::new(),
                glob: "*.rs".into(),
            },
        )
        .unwrap();
        eprintln!(
            "BENCH grep {} files in {} ms",
            40 * 40,
            started.elapsed().as_millis()
        );
        assert!(text.contains("pkg39/file39.rs"), "{text}");
        let batch = std::time::Instant::now();
        for pattern in ["item_0_0", "item_10_10", "item_20_20", "item_30_30"] {
            grep(
                dir.path(),
                &GrepQuery {
                    pattern: pattern.into(),
                    path: String::new(),
                    glob: "*.rs".into(),
                },
            )
            .unwrap();
        }
        eprintln!(
            "BENCH 4 greps sequential {} ms",
            batch.elapsed().as_millis()
        );
        let parallel = std::time::Instant::now();
        let patterns = ["item_1_1", "item_11_11", "item_21_21", "item_31_31"];
        std::thread::scope(|scope| {
            for pattern in patterns {
                scope.spawn(|| {
                    grep(
                        dir.path(),
                        &GrepQuery {
                            pattern: pattern.into(),
                            path: String::new(),
                            glob: "*.rs".into(),
                        },
                    )
                    .unwrap();
                });
            }
        });
        eprintln!(
            "BENCH 4 greps parallel {} ms",
            parallel.elapsed().as_millis()
        );
        let dense = std::time::Instant::now();
        let dense_text = grep(
            dir.path(),
            &GrepQuery {
                pattern: "value".into(),
                path: String::new(),
                glob: "*.rs".into(),
            },
        )
        .unwrap();
        eprintln!(
            "BENCH dense grep {} ms, {} lines",
            dense.elapsed().as_millis(),
            dense_text.lines().count()
        );
        assert!(dense_text.contains("pkg0/file0.rs"), "{dense_text}");
        assert!(dense_text.contains("results truncated"), "{dense_text}");
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let workspace = std::time::Instant::now();
        let found = grep(
            &root,
            &GrepQuery {
                pattern: "foldToolTrailRows".into(),
                path: String::new(),
                glob: "*.ts".into(),
            },
        )
        .unwrap();
        eprintln!(
            "BENCH workspace grep {} ms, {} lines",
            workspace.elapsed().as_millis(),
            found.lines().count()
        );
    }

    #[test]
    fn glob_match_covers_stars_and_double_stars() {
        assert!(glob_match("*.ts", "app.ts"));
        assert!(!glob_match("*.ts", "src/app.ts"));
        assert!(matches_glob("*.ts", "src/app.ts"));
        assert!(matches_glob("src/*.ts", "src/app.ts"));
        assert!(!matches_glob("src/*.ts", "other/app.ts"));
        assert!(glob_match("**/*.ts", "src/app.ts"));
        assert!(glob_match("src/**/*.ts", "src/lib/app.ts"));
        assert!(glob_match("**/app.ts", "app.ts"));
        assert!(!glob_match("*.ts", "src/app.ts"));
        assert!(!glob_match("src/*.ts", "src/lib/app.ts"));
        assert!(glob_match("App.TS", "app.ts"));
        // A byte-wise `*` stops inside the multibyte character and misses `.ts`.
        assert!(matches_glob("*.ts", "src/café.ts"));
        assert!(matches_glob("*.tsx", "pages/コンピューター.tsx"));
        assert!(glob_match("*.ts", "café.ts"));
        assert!(!matches_glob("*.ts", "src/café.tsx"));
    }
}
