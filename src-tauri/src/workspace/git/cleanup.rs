//! Generated folders a project can rebuild: `node_modules`, Cargo's `target`, caches.
//!
//! A folder is only offered when its name and a marker beside or inside it agree,
//! and git tracks nothing in it. Generic names such as `dist` or `build` also need
//! git to ignore the whole folder. Cleaning looks again and never trusts a path
//! the caller sends.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::sizes::generated_size;
use super::{git_worktrees, local_git, GitTarget, GitWorktree, OUTPUT_LIMIT};
use crate::error::{Error, Result};
use crate::paths::{is_under, same_dir};
use crate::workspace::paths::{home_dir, path_string};

/// Deeper than this is rarely a build folder worth the walk.
const MAX_DEPTH: usize = 10;
/// Paths per git call, so the command line stays short.
const GIT_BATCH: usize = 100;

/// Vendored code and test fixtures hold look-alikes that must stay.
const KEEP_OUT: &[&str] = &[
    "vendor",
    "third_party",
    "third-party",
    "thirdparty",
    "fixtures",
    "__fixtures__",
    "testdata",
    "test-data",
    "test_data",
    "node_modules",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CleanableFolder {
    /// Absolute path. `clean_generated` takes this back.
    pub path: String,
    /// Path inside its checkout, with `/`.
    pub rel: String,
    /// `deps`, `rust`, `build`, `venv`, or `cache`.
    pub kind: String,
    /// The linked worktree holding it. Absent in the project folder itself.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CleanFailure {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct CleanReport {
    pub freed: u64,
    pub removed: Vec<String>,
    pub failed: Vec<CleanFailure>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Need {
    /// The name and marker are proof enough. Git must still track nothing inside.
    Untracked,
    /// A generic name. Git must ignore the whole folder.
    Ignored,
}

struct Candidate {
    path: PathBuf,
    rel: String,
    kind: &'static str,
    need: Need,
    /// Where git runs for this folder, and the path from there.
    repo: Option<(PathBuf, String)>,
}

struct Found {
    path: PathBuf,
    rel: String,
    kind: &'static str,
    worktree: Option<String>,
}

/// Generated folders in the project and its linked worktrees, largest first.
/// `others` are other saved projects. One nested inside this project is left to itself.
pub fn cleanable_folders(target: &GitTarget, others: &[PathBuf]) -> Result<Vec<CleanableFolder>> {
    let mut rows: Vec<CleanableFolder> = find(target, others)?
        .into_iter()
        .map(|found| CleanableFolder {
            bytes: generated_size(&found.path),
            path: path_string(&found.path),
            rel: found.rel,
            kind: found.kind.to_string(),
            worktree: found.worktree,
        })
        .filter(|row| row.bytes > 0)
        .collect();
    rows.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path)));
    Ok(rows)
}

/// Delete the chosen folders. Each must still be one `cleanable_folders` would offer.
pub fn clean_generated(
    target: &GitTarget,
    others: &[PathBuf],
    chosen: &[String],
) -> Result<CleanReport> {
    let found: HashMap<String, Found> = find(target, others)?
        .into_iter()
        .map(|found| (path_string(&found.path), found))
        .collect();
    let mut report = CleanReport::default();
    let mut done = HashSet::new();
    for path in chosen {
        if !done.insert(path.as_str()) {
            continue;
        }
        let Some(folder) = found.get(path) else {
            if fs::symlink_metadata(path).is_err() {
                // Already gone.
                report.removed.push(path.clone());
            } else {
                report.failed.push(CleanFailure {
                    path: path.clone(),
                    error: "this folder is no longer safe to remove".into(),
                });
            }
            continue;
        };
        let before = generated_size(&folder.path);
        match remove_tree(&folder.path) {
            Ok(()) => {
                report.freed = report.freed.saturating_add(before);
                report.removed.push(path.clone());
            }
            Err(err) => {
                let left = generated_size(&folder.path);
                report.freed = report.freed.saturating_add(before.saturating_sub(left));
                report.failed.push(CleanFailure {
                    path: path.clone(),
                    error: err.to_string(),
                });
            }
        }
    }
    Ok(report)
}

fn real(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// A home folder or a disk root holds far more than one project.
pub fn too_broad(root: &Path) -> bool {
    if root.parent().is_none() {
        return true;
    }
    home_dir().is_some_and(|home| is_under(&real(&home), root))
}

/// Where generated folders are looked for: one checkout and the folders inside it left alone.
#[derive(Debug, Clone)]
pub(super) struct Scope {
    /// Canonical checkout root.
    pub root: PathBuf,
    pub worktree: Option<String>,
    skip: Vec<PathBuf>,
}

impl Scope {
    /// Changes whenever the folders this scope covers change.
    pub fn signature(&self) -> String {
        let mut skip: Vec<String> = self.skip.iter().map(|p| path_string(p)).collect();
        skip.sort();
        format!("{}|{}", path_string(&self.root), skip.join("|"))
    }
}

/// The project folder and, when it is a main checkout, its linked worktrees.
/// `listed` is `git worktree list` for the project.
pub(super) fn scopes(root: &Path, listed: &[GitWorktree], others: &[PathBuf]) -> Vec<Scope> {
    let root = real(root);
    if too_broad(&root) {
        return Vec::new();
    }
    let listed = if in_repo(&root) { listed } else { &[] };
    // A project that is one folder of a larger repo only cleans that folder.
    let is_main = listed
        .iter()
        .any(|row| row.main && !row.bare && same_dir(&real(Path::new(&row.path)), &root));
    let linked: Vec<(PathBuf, String)> = listed
        .iter()
        .filter(|row| is_main && !row.main && !row.bare)
        .filter_map(|row| Some((fs::canonicalize(&row.path).ok()?, row.path.clone())))
        .filter(|(path, _)| path.is_dir() && !too_broad(path))
        .collect();

    let mut checkouts: Vec<(PathBuf, Option<String>)> = vec![(root.clone(), None)];
    checkouts.extend(linked.into_iter().map(|(path, shown)| (path, Some(shown))));
    let mut guarded: Vec<PathBuf> = checkouts.iter().map(|(path, _)| path.clone()).collect();
    guarded.extend(others.iter().map(|path| real(path)));

    checkouts
        .into_iter()
        .map(|(checkout, worktree)| {
            let skip = guarded
                .iter()
                .filter(|path| !same_dir(path, &checkout) && is_under(path, &checkout))
                .cloned()
                .collect();
            Scope {
                root: checkout,
                worktree,
                skip,
            }
        })
        .collect()
}

fn find(target: &GitTarget, others: &[PathBuf]) -> Result<Vec<Found>> {
    if target.remote.is_some() {
        return Err(Error::Other(
            "only projects on this computer can be cleaned".into(),
        ));
    }
    let root = real(&target.root);
    if too_broad(&root) {
        return Ok(Vec::new());
    }
    let listed = if in_repo(&root) {
        git_worktrees(target).unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut out = Vec::new();
    for scope in scopes(&root, &listed, others) {
        let mut walk = Finder::new(&scope);
        let at = walk.start();
        walk.visit(&scope.root, &at);
        out.extend(walk.vetted().into_iter().map(|(_, c)| Found {
            path: c.path,
            rel: c.rel,
            kind: c.kind,
            worktree: scope.worktree.clone(),
        }));
    }
    Ok(out)
}

fn in_repo(path: &Path) -> bool {
    path.ancestors()
        .any(|dir| fs::symlink_metadata(dir.join(".git")).is_ok())
}

fn device(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fs::symlink_metadata(path).ok().map(|meta| meta.dev())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn join_rel(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_string()
    } else {
        format!("{base}/{name}")
    }
}

/// Where a walk stands inside a scope.
#[derive(Clone)]
pub(super) struct At {
    rel: String,
    repo: Option<(PathBuf, String)>,
    depth: usize,
}

/// What to do with one child folder.
pub(super) struct Step {
    /// Index of the candidate this folder is.
    pub candidate: Option<usize>,
    /// Set when the search goes on inside it.
    pub inside: Option<At>,
}

/// A generated folder git agreed to. `rel` is relative to the scope root.
pub(super) struct Vetted {
    pub path: PathBuf,
    pub rel: String,
    pub kind: &'static str,
}

/// Collects candidates from folders some walk has read. Cleaning and sizing share these rules.
pub(super) struct Finder {
    root: PathBuf,
    skip: Vec<PathBuf>,
    device: Option<u64>,
    found: Vec<Candidate>,
}

impl Finder {
    pub fn new(scope: &Scope) -> Self {
        Self {
            root: scope.root.clone(),
            skip: scope.skip.clone(),
            device: device(&scope.root),
            found: Vec::new(),
        }
    }

    pub fn start(&self) -> At {
        At {
            rel: String::new(),
            repo: in_repo(&self.root).then(|| (self.root.clone(), String::new())),
            depth: 0,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Judge the child folder `name` of `dir`. `files` are the files beside it.
    /// `meta` is the child's own metadata when the caller already has it.
    pub fn step(
        &mut self,
        dir: &Path,
        at: &At,
        name: &str,
        files: &HashSet<String>,
        meta: Option<&fs::Metadata>,
    ) -> Step {
        let none = Step {
            candidate: None,
            inside: None,
        };
        let path = dir.join(name);
        if self.skip.iter().any(|skip| same_dir(skip, &path)) {
            return none;
        }
        let here = match meta {
            Some(meta) => meta_device(meta),
            None => device(&path),
        };
        if self.device.is_some() && here != self.device {
            return none;
        }
        let child_rel = join_rel(&at.rel, name);
        let own_repo = fs::symlink_metadata(path.join(".git")).is_ok();
        let child_repo = at
            .repo
            .as_ref()
            .map(|(base, rel)| (base.clone(), join_rel(rel, name)));
        let mut candidate = None;
        if !own_repo {
            if let Some((kind, need)) = classify(name, &path, files) {
                if self.skip.iter().any(|skip| is_under(skip, &path)) {
                    return none;
                }
                candidate = Some(self.found.len());
                self.found.push(Candidate {
                    path: path.clone(),
                    rel: child_rel.clone(),
                    kind,
                    need,
                    repo: child_repo.clone(),
                });
                if need == Need::Untracked {
                    return Step {
                        candidate,
                        inside: None,
                    };
                }
                // A generic folder git keeps may hold packages of its own.
            }
        }
        if at.depth + 1 >= MAX_DEPTH
            || name.starts_with('.')
            || KEEP_OUT.contains(&name.to_ascii_lowercase().as_str())
        {
            return Step {
                candidate,
                inside: None,
            };
        }
        Step {
            candidate,
            inside: Some(At {
                rel: child_rel,
                repo: if own_repo {
                    Some((path, String::new()))
                } else {
                    child_repo
                },
                depth: at.depth + 1,
            }),
        }
    }

    /// Accepted candidates with their index. Candidates must arrive parent first, in walk order.
    pub fn vetted(self) -> Vec<(usize, Vetted)> {
        vet(self.found)
            .into_iter()
            .map(|(index, c)| {
                (
                    index,
                    Vetted {
                        path: c.path,
                        rel: c.rel,
                        kind: c.kind,
                    },
                )
            })
            .collect()
    }

    fn visit(&mut self, dir: &Path, at: &At) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut files = HashSet::new();
        let mut dirs = Vec::new();
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                dirs.push(name);
            } else {
                files.insert(name);
            }
        }
        dirs.sort();
        for name in dirs {
            if let Some(next) = self.step(dir, at, &name, &files, None).inside {
                self.visit(&dir.join(&name), &next);
            }
        }
    }
}

fn meta_device(meta: &fs::Metadata) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(meta.dev())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

fn has_file(dir: &Path, name: &str) -> bool {
    fs::symlink_metadata(dir.join(name)).is_ok_and(|meta| meta.is_file())
}

fn has_dir(dir: &Path, name: &str) -> bool {
    fs::symlink_metadata(dir.join(name)).is_ok_and(|meta| meta.is_dir())
}

fn cargo_target(dir: &Path) -> bool {
    if has_file(dir, ".rustc_info.json") {
        return true;
    }
    has_file(dir, "CACHEDIR.TAG")
        && fs::read_to_string(dir.join("CACHEDIR.TAG")).is_ok_and(|tag| {
            tag.starts_with("Signature: 8a477f597d28d172789f06886806bc55")
                && tag.to_ascii_lowercase().contains("cargo")
        })
}

/// What kind of generated folder this is, and how much proof git must add.
fn classify(name: &str, dir: &Path, files: &HashSet<String>) -> Option<(&'static str, Need)> {
    use Need::{Ignored, Untracked};
    let has = |file: &str| files.contains(file);
    let any = |list: &[&str]| list.iter().any(|file| files.contains(*file));
    let node = has("package.json");
    let gradle = any(&[
        "build.gradle",
        "build.gradle.kts",
        "settings.gradle",
        "settings.gradle.kts",
    ]);
    let dotnet = || {
        files
            .iter()
            .any(|f| f.ends_with(".csproj") || f.ends_with(".fsproj") || f.ends_with(".vbproj"))
    };
    let hit = match name {
        "node_modules" if node => ("deps", Untracked),
        "target" => {
            if cargo_target(dir) {
                ("rust", Untracked)
            } else if has("Cargo.toml")
                && ["debug", "release", "doc"].iter().any(|d| has_dir(dir, d))
            {
                ("rust", Ignored)
            } else if any(&["pom.xml", "build.sbt"]) {
                ("build", Ignored)
            } else {
                return None;
            }
        }
        ".next" | ".nuxt" | ".svelte-kit" | ".docusaurus" if node => {
            ("build", Untracked)
        }
        ".turbo" | ".parcel-cache" | ".angular" | ".astro" | ".vite" | ".rpt2_cache" if node => {
            ("cache", Untracked)
        }
        ".output" | "dist" | "out" | "coverage" | "storybook-static" | ".nyc_output"
            if node =>
        {
            ("build", Ignored)
        }
        "build"
            if node
                || gradle
                || has("pubspec.yaml")
                || (has("CMakeLists.txt") && has_file(dir, "CMakeCache.txt")) =>
        {
            ("build", Ignored)
        }
        _ if name.starts_with("cmake-build-") && has_file(dir, "CMakeCache.txt") => {
            ("build", Untracked)
        }
        "__pycache__" | ".pytest_cache" | ".mypy_cache" | ".ruff_cache" | ".pytype" => {
            ("cache", Untracked)
        }
        ".tox" | ".nox" => ("venv", Untracked),
        _ if name.to_ascii_lowercase().contains("env") && has_file(dir, "pyvenv.cfg") => {
            ("venv", Untracked)
        }
        ".gradle" if gradle => ("cache", Untracked),
        "Pods" if has("Podfile") => ("deps", Ignored),
        ".build" if has("Package.swift") => ("build", Untracked),
        "DerivedData" if has_dir(dir, "Build") || has_dir(dir, "ModuleCache.noindex") => {
            ("build", Untracked)
        }
        ".dart_tool" if has("pubspec.yaml") => ("cache", Untracked),
        "_build" if has("mix.exs") => ("build", Untracked),
        "deps" if has("mix.exs") => ("deps", Ignored),
        ".zig-cache" | "zig-cache" if has("build.zig") => ("cache", Untracked),
        "zig-out" if has("build.zig") => ("build", Ignored),
        ".stack-work" if has("stack.yaml") => ("build", Untracked),
        "bin" | "obj" if dotnet() => ("build", Ignored),
        _ => return None,
    };
    Some(hit)
}

/// Drop what git tracks, what needs to be ignored and is not, and anything inside a kept folder.
fn vet(found: Vec<Candidate>) -> Vec<(usize, Candidate)> {
    let mut by_repo: HashMap<PathBuf, Vec<usize>> = HashMap::new();
    let mut keep: Vec<bool> = found.iter().map(|c| c.need == Need::Untracked).collect();
    for (index, c) in found.iter().enumerate() {
        if let Some((repo, _)) = &c.repo {
            by_repo.entry(repo.clone()).or_default().push(index);
        }
    }
    let at = |index: usize| found[index].repo.as_ref().map(|(_, at)| at.as_str()).unwrap_or("");
    for (repo, indexes) in &by_repo {
        for batch in indexes.chunks(GIT_BATCH) {
            let paths: Vec<&str> = batch.iter().map(|&i| at(i)).collect();
            let Some(tracked) = tracked_among(repo, &paths) else {
                // Without an answer from git, nothing here is offered.
                for &i in batch {
                    keep[i] = false;
                }
                continue;
            };
            let mut ask = Vec::new();
            for &i in batch {
                if tracked.contains(&at(i).to_lowercase()) {
                    keep[i] = false;
                } else if found[i].need == Need::Ignored {
                    ask.push(i);
                }
            }
            if ask.is_empty() {
                continue;
            }
            let paths: Vec<&str> = ask.iter().map(|&i| at(i)).collect();
            let ignored = ignored_among(repo, &paths);
            for i in ask {
                keep[i] = ignored.contains(at(i));
            }
        }
    }
    // Parents come before their children in the walk.
    let mut out: Vec<(usize, Candidate)> = Vec::new();
    for (index, (c, keep)) in found.into_iter().zip(keep).enumerate() {
        if keep && !out.last().is_some_and(|(_, last)| c.path.starts_with(&last.path)) {
            out.push((index, c));
        }
    }
    out
}

fn git_lines(repo: &Path, args: &[&str], paths: &[String]) -> Option<String> {
    let mut all: Vec<&str> = args.to_vec();
    all.push("--");
    all.extend(paths.iter().map(String::as_str));
    let text = local_git(repo, &all).ok()?;
    (!text.starts_with("ERR\n")).then_some(text)
}

/// Lowercased paths among `paths` that hold a tracked file. `None` when git cannot say.
fn tracked_among(repo: &Path, paths: &[&str]) -> Option<HashSet<String>> {
    let specs: Vec<String> = paths.iter().map(|p| format!(":(icase,literal){p}")).collect();
    let text = git_lines(repo, &["ls-files", "-z", "--cached"], &specs)?;
    if text.len() + 8 >= OUTPUT_LIMIT {
        if paths.len() == 1 {
            return Some(HashSet::from([paths[0].to_lowercase()]));
        }
        let mut out = HashSet::new();
        for path in paths {
            out.extend(tracked_among(repo, &[path])?);
        }
        return Some(out);
    }
    let wanted: HashSet<String> = paths.iter().map(|p| p.to_lowercase()).collect();
    let mut out = HashSet::new();
    for file in text.split('\0').filter(|f| !f.is_empty()) {
        let file = file.to_lowercase();
        let mut end = file.len();
        loop {
            if wanted.contains(&file[..end]) {
                out.insert(file[..end].to_string());
            }
            match file[..end].rfind('/') {
                Some(cut) => end = cut,
                None => break,
            }
        }
    }
    Some(out)
}

/// Paths among `paths` that git ignores as a whole.
fn ignored_among(repo: &Path, paths: &[&str]) -> HashSet<String> {
    let specs: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
    let args = [
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
    ];
    let Some(text) = git_lines(repo, &args, &specs) else {
        return HashSet::new();
    };
    text.split('\0')
        .filter_map(|line| line.strip_suffix('/'))
        .map(str::to_string)
        .collect()
}

/// `remove_dir_all` never follows a link. Read-only folders inside get one more try.
fn remove_tree(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
            make_writable(path);
            fs::remove_dir_all(path)
        }
        other => other,
    }
}

fn make_writable(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Files need no write bit on Unix, and changing one could reach a hard link elsewhere.
        if !meta.is_dir() {
            return;
        }
        let mode = meta.permissions().mode();
        if mode & 0o700 != 0o700 {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o700));
        }
    }
    #[cfg(not(unix))]
    {
        let mut perms = meta.permissions();
        if perms.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
    if meta.is_dir() {
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                make_writable(&entry.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn put(root: &Path, rel: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, vec![b'x'; 4096]).unwrap();
    }

    fn git(root: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(["-c", "user.email=dev@example.com", "-c", "user.name=Dev"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(root)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo(root: &Path, ignore: &str) {
        fs::create_dir_all(root).unwrap();
        git(root, &["init", "-b", "main"]);
        fs::write(root.join(".gitignore"), ignore).unwrap();
        git(root, &["add", "."]);
        git(root, &["commit", "-m", "init"]);
    }

    fn rels(root: &Path) -> Vec<String> {
        let mut out: Vec<String> = cleanable_folders(&GitTarget::local(root).unwrap(), &[])
            .unwrap()
            .into_iter()
            .map(|row| row.rel)
            .collect();
        out.sort();
        out
    }

    #[test]
    fn finds_generated_folders_and_leaves_sources() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        repo(&root, "node_modules\ndist/\ntarget\n.venv\n");
        for rel in [
            "package.json",
            "node_modules/a/package.json",
            "node_modules/a/node_modules/b.js",
            "dist/main.js",
            "build/script.sh",
            "src/index.ts",
            "native/Cargo.toml",
            "native/target/.rustc_info.json",
            "native/target/debug/app",
            "py/.venv/pyvenv.cfg",
            "py/__pycache__/a.pyc",
            "fixtures/package.json",
            "fixtures/node_modules/a.js",
            "loose/node_modules/a.js",
            "game/target/level.txt",
        ] {
            put(&root, rel);
        }
        assert_eq!(
            rels(&root),
            ["dist", "native/target", "node_modules", "py/.venv", "py/__pycache__"]
        );
    }

    #[test]
    fn never_offers_tracked_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        repo(&root, "dist/\n");
        for rel in ["package.json", "node_modules/kept.js", "dist/kept.js", "dist/pkg/package.json"] {
            put(&root, rel);
        }
        git(&root, &["add", "-f", "."]);
        put(&root, "dist/pkg/node_modules/a.js");
        assert_eq!(rels(&root), ["dist/pkg/node_modules"]);
    }

    #[test]
    fn without_git_only_clear_cases_count() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        for rel in ["package.json", "node_modules/a.js", "dist/a.js", "Cargo.toml", "target/debug/a"] {
            put(&root, rel);
        }
        repo(&root.join("inner"), "dist\n");
        put(&root.join("inner"), "package.json");
        put(&root.join("inner"), "dist/a.js");
        assert_eq!(rels(&root), ["inner/dist", "node_modules"]);
    }

    #[test]
    fn cleans_worktrees_and_refuses_other_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        repo(&root, "node_modules\n");
        put(&root, "package.json");
        put(&root, "src/main.js");
        git(&root, &["add", "."]);
        git(&root, &["commit", "-m", "app"]);
        let tree = dir.path().join("tree");
        git(&root, &["worktree", "add", "-b", "feat", tree.to_str().unwrap()]);
        put(&root, "node_modules/a.js");
        put(&tree, "node_modules/a.js");

        let target = GitTarget::local(&root).unwrap();
        let rows = cleanable_folders(&target, &[]).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows.iter().filter(|row| row.worktree.is_some()).count(), 1);

        let source = path_string(&real(&root).join("src"));
        let mut chosen: Vec<String> = rows.iter().map(|row| row.path.clone()).collect();
        chosen.push(source.clone());
        let report = clean_generated(&target, &[], &chosen).unwrap();
        assert_eq!(report.removed.len(), 2);
        assert_eq!(report.freed, rows.iter().map(|row| row.bytes).sum::<u64>());
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].path, source);
        assert!(!root.join("node_modules").exists());
        assert!(!tree.join("node_modules").exists());
        assert!(root.join("src/main.js").exists());
    }

    #[test]
    fn a_subfolder_project_and_nested_projects_keep_to_themselves() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        repo(&root, "node_modules\n");
        for base in ["", "web/", "web/inner/"] {
            put(&root, &format!("{base}package.json"));
            put(&root, &format!("{base}node_modules/a.js"));
        }
        let tree = dir.path().join("tree");
        git(&root, &["worktree", "add", "-b", "feat", tree.to_str().unwrap()]);
        put(&tree, "package.json");
        put(&tree, "node_modules/a.js");
        let target = GitTarget::local(&root.join("web")).unwrap();
        let rows = cleanable_folders(&target, &[root.join("web/inner")]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].rel, "node_modules");
    }

    #[cfg(unix)]
    #[test]
    fn links_are_neither_offered_nor_followed() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("app");
        let outside = dir.path().join("outside");
        put(&outside, "keep.txt");
        put(&root, "package.json");
        put(&root, "node_modules/locked/a.js");
        symlink(&outside, root.join("node_modules/link")).unwrap();
        fs::set_permissions(root.join("node_modules/locked"), fs::Permissions::from_mode(0o555))
            .unwrap();
        put(&root, "other/package.json");
        symlink(&outside, root.join("other/node_modules")).unwrap();

        let target = GitTarget::local(&root).unwrap();
        let rows = cleanable_folders(&target, &[]).unwrap();
        assert_eq!(rows.len(), 1);
        let report = clean_generated(&target, &[], &[rows[0].path.clone()]).unwrap();
        assert!(report.failed.is_empty());
        assert!(!root.join("node_modules").exists());
        assert!(outside.join("keep.txt").exists());
    }
}
