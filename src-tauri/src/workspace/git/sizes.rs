//! Disk sizes of checkouts, walked once and remembered in parts.
//!
//! A checkout is split into its source files, each generated folder, and each `.git`
//! folder. Every part keeps a stamp of a few cheap markers and the time it was walked.
//! A part is reused while the stamp matches and its time to live lasts. Nothing here
//! decides what may be deleted: `cleanup` always looks at the real folders.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Once;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::cleanup::{self, At, CleanableFolder, Finder, Scope};
use crate::error::{Error, Result};
use crate::paths::{relative_to, same_dir};
use crate::workspace::paths::path_string;

const DAY: u64 = 24 * 60 * 60;
/// Seconds a part is reused at most, even when its markers stay the same.
pub(super) const SOURCE_TTL: u64 = 3 * DAY;
pub(super) const GENERATED_TTL: u64 = 7 * DAY;
pub(super) const GIT_TTL: u64 = 7 * DAY;

const CACHE_VERSION: u32 = 2;
const CACHE_PREFIX: &str = "dir-parts.";
/// The older cache, which kept one stamp per folder.
const LEGACY_PREFIX: &str = "dir-size.";
/// Top-level entries that go into one stamp.
const STAMP_ENTRIES: usize = 256;
pub const CANCELLED: &str = "storage scan cancelled";

/// Lets another thread stop a walk, and says how thorough and how urgent it is.
#[derive(Default)]
pub struct ScanControl {
    cancelled: AtomicBool,
    force: AtomicBool,
    background: AtomicBool,
    ticks: AtomicU32,
    lowered: AtomicBool,
}

impl ScanControl {
    pub fn new(force: bool, background: bool) -> Self {
        Self {
            force: AtomicBool::new(force),
            background: AtomicBool::new(background),
            ..Self::default()
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub fn check(&self) -> Result<()> {
        if self.cancelled() {
            Err(Error::Other(CANCELLED.into()))
        } else {
            Ok(())
        }
    }

    pub fn forced(&self) -> bool {
        self.force.load(Ordering::SeqCst)
    }

    pub fn set_forced(&self) {
        self.force.store(true, Ordering::SeqCst);
    }

    pub fn in_background(&self) -> bool {
        self.background.load(Ordering::SeqCst)
    }

    pub fn promote(&self) {
        self.background.store(false, Ordering::SeqCst);
    }

    /// Called on the walking thread. Lowers or restores its priority to match.
    pub fn apply_priority(&self) {
        let low = self.in_background();
        if self.lowered.swap(low, Ordering::Relaxed) != low {
            set_thread_priority(low);
        }
    }

    fn tick(&self) -> Result<()> {
        if self.ticks.fetch_add(1, Ordering::Relaxed) % 256 == 255 {
            self.apply_priority();
            if self.in_background() {
                // Leave the disk some room for the work in front of the user.
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        self.check()
    }
}

fn set_thread_priority(low: bool) {
    #[cfg(target_os = "macos")]
    {
        let class = if low {
            libc::qos_class_t::QOS_CLASS_UTILITY
        } else {
            libc::qos_class_t::QOS_CLASS_DEFAULT
        };
        // SAFETY: only changes the calling thread's scheduling class.
        unsafe {
            libc::pthread_set_qos_class_self_np(class, 0);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = low;
}

// ---------- plain walks ----------

/// Allocated blocks on Unix. The file length elsewhere, which is what Windows metadata can report.
fn occupied_bytes(meta: &fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.blocks().saturating_mul(512)
    }
    #[cfg(not(unix))]
    {
        meta.len()
    }
}

/// Device and inode for a folder, which catches bind-mount cycles, and for a file with
/// another hard link. `None` means count it every time it is seen.
fn identity(meta: &fs::Metadata) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (meta.is_dir() || meta.nlink() > 1).then(|| (meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

#[derive(Default)]
struct Seen(HashSet<(u64, u64)>);

impl Seen {
    /// Bytes to add for this entry, or `None` when it was counted before.
    fn count(&mut self, meta: &fs::Metadata) -> Option<u64> {
        if let Some(id) = identity(meta) {
            if !self.0.insert(id) {
                return None;
            }
        }
        Some(occupied_bytes(meta))
    }
}

/// Metadata of a child without following links. `None` for a link.
fn child_meta(entry: &fs::DirEntry) -> Option<fs::Metadata> {
    if entry.file_type().ok()?.is_symlink() {
        return None;
    }
    // `DirEntry::metadata` does not follow links either.
    let meta = entry.metadata().ok()?;
    (!meta.file_type().is_symlink()).then_some(meta)
}

fn is_git(name: &std::ffi::OsStr) -> bool {
    name == ".git"
}

/// Bytes under `path`, whose own `meta` is given. `.git` folders met inside are
/// set aside in `git` when that is given, and counted otherwise.
fn walk(
    path: PathBuf,
    meta: &fs::Metadata,
    seen: &mut Seen,
    mut git: Option<&mut Vec<PathBuf>>,
    control: &ScanControl,
) -> Result<u64> {
    let Some(mut total) = seen.count(meta) else {
        return Ok(0);
    };
    if !meta.is_dir() {
        return Ok(total);
    }
    let mut stack = vec![path];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            control.tick()?;
            let Some(meta) = child_meta(&entry) else {
                continue;
            };
            if meta.is_dir() {
                if let Some(git) = git.as_deref_mut() {
                    if is_git(&entry.file_name()) {
                        git.push(entry.path());
                        continue;
                    }
                }
                if let Some(bytes) = seen.count(&meta) {
                    total = total.saturating_add(bytes);
                    stack.push(entry.path());
                }
            } else if let Some(bytes) = seen.count(&meta) {
                total = total.saturating_add(bytes);
            }
        }
    }
    Ok(total)
}

fn whole(path: &Path, control: &ScanControl) -> Result<u64> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(0);
    };
    if meta.file_type().is_symlink() {
        return Ok(0);
    }
    walk(
        path.to_path_buf(),
        &meta,
        &mut Seen::default(),
        None,
        control,
    )
}

fn split_walk(path: &Path, control: &ScanControl) -> Result<(u64, Vec<PathBuf>)> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok((0, Vec::new()));
    };
    if meta.file_type().is_symlink() {
        return Ok((0, Vec::new()));
    }
    if meta.is_dir() && path.file_name().is_some_and(is_git) {
        return Ok((0, vec![path.to_path_buf()]));
    }
    let mut git = Vec::new();
    let bytes = walk(
        path.to_path_buf(),
        &meta,
        &mut Seen::default(),
        Some(&mut git),
        control,
    )?;
    Ok((bytes, git))
}

fn sum_whole(dirs: &[PathBuf], control: &ScanControl) -> Result<u64> {
    let mut total = 0u64;
    for dir in dirs {
        total = total.saturating_add(whole(dir, control)?);
    }
    Ok(total)
}

/// Disk space a folder occupies, leaving out `.git`. A missing folder is zero.
pub(super) fn dir_size(path: &Path) -> u64 {
    split_walk(path, &ScanControl::default()).map_or(0, |(bytes, _)| bytes)
}

/// Disk space a generated folder occupies, including any `.git` a package manager left in it.
pub(super) fn generated_size(path: &Path) -> u64 {
    whole(path, &ScanControl::default()).unwrap_or(0)
}

/// Bytes under `path` and, apart from those, the `.git` folders inside it.
pub(super) fn tree_and_git(path: &Path, control: &ScanControl) -> Result<(u64, u64)> {
    let (bytes, git) = split_walk(path, control)?;
    Ok((bytes, sum_whole(&git, control)?))
}

// ---------- stamps ----------

/// FNV-1a. Stays the same across builds, unlike the standard hasher.
struct Stamp(u64);

impl Stamp {
    fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }

    fn bytes(&mut self, data: &[u8]) {
        for b in data {
            self.0 ^= u64::from(*b);
            self.0 = self.0.wrapping_mul(0x0100_0000_01b3);
        }
        self.0 ^= 0xff;
        self.0 = self.0.wrapping_mul(0x0100_0000_01b3);
    }

    fn num(&mut self, n: u64) {
        self.bytes(&n.to_le_bytes());
    }

    fn meta(&mut self, meta: &fs::Metadata) {
        let at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .unwrap_or_default();
        self.num(at.as_secs());
        self.num(u64::from(at.subsec_nanos()));
        if !meta.is_dir() {
            self.num(meta.len());
        }
    }

    fn path(&mut self, path: &Path) {
        match fs::symlink_metadata(path) {
            Ok(meta) => self.meta(&meta),
            Err(_) => self.bytes(b"-"),
        }
    }

    /// The folder and its direct children. Children named in `apart` count by name only.
    fn shallow(&mut self, dir: &Path, apart: &HashSet<OsString>) {
        self.path(dir);
        self.children(dir, apart);
    }

    fn children(&mut self, dir: &Path, apart: &HashSet<OsString>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut rows: Vec<(OsString, fs::DirEntry)> =
            entries.flatten().map(|e| (e.file_name(), e)).collect();
        self.num(rows.len() as u64);
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in rows.iter().take(STAMP_ENTRIES) {
            self.bytes(name.as_encoded_bytes());
            if is_git(name) || apart.contains(name) {
                continue;
            }
            // Not `entry.metadata()`: on Windows that is the copy NTFS keeps in the parent's
            // listing, which can lag behind and catches up once the child itself is opened.
            // The walk after this stamp opens it, so the next stamp would differ.
            if let Ok(meta) = fs::symlink_metadata(entry.path()) {
                self.meta(&meta);
            }
        }
    }
}

/// The folder holding this checkout's index and HEAD.
fn git_home(root: &Path) -> Option<PathBuf> {
    let dot = root.join(".git");
    let meta = fs::symlink_metadata(&dot).ok()?;
    if meta.is_dir() {
        return Some(dot);
    }
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    let text = fs::read_to_string(&dot).ok()?;
    let target = text.lines().next()?.strip_prefix("gitdir:")?.trim();
    Some(root.join(target))
}

fn source_stamp(root: &Path, scope: Option<&Path>, apart: &[PathBuf]) -> u64 {
    let mut stamp = Stamp::new();
    let names = |dir: &Path| -> HashSet<OsString> {
        apart
            .iter()
            .filter(|p| p.parent() == Some(dir))
            .filter_map(|p| p.file_name().map(OsString::from))
            .collect()
    };
    stamp.shallow(root, &names(root));
    if let Some(scope) = scope.filter(|s| *s != root) {
        stamp.shallow(scope, &names(scope));
    }
    if let Some(home) = git_home(root) {
        for marker in ["HEAD", "index", "logs/HEAD", "info/exclude"] {
            stamp.path(&home.join(marker));
        }
    }
    stamp.0
}

const LOCKFILES: &[&str] = &[
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "deno.lock",
    "Cargo.toml",
    "Cargo.lock",
    "pyproject.toml",
    "requirements.txt",
    "uv.lock",
    "poetry.lock",
    "Pipfile.lock",
    "Podfile.lock",
    "Package.resolved",
    "pubspec.lock",
    "mix.lock",
    "go.sum",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
];

const INNER_MARKERS: &[&str] = &[
    ".package-lock.json",
    ".modules.yaml",
    ".yarn-integrity",
    ".yarn-state.yml",
    ".pnpm/lock.yaml",
    "debug/deps",
    "debug/.fingerprint",
    "debug/incremental",
    "debug/build",
    "release/deps",
    "release/.fingerprint",
    "release/incremental",
    "lib",
    "cache/webpack",
    "server",
];

fn generated_stamp(root: &Path, dir: &Path) -> u64 {
    let mut stamp = Stamp::new();
    stamp.shallow(dir, &HashSet::new());
    for marker in INNER_MARKERS {
        stamp.path(&dir.join(marker));
    }
    if let Some(parent) = dir.parent() {
        for file in LOCKFILES {
            stamp.path(&parent.join(file));
        }
        if parent != root {
            // A workspace keeps one lockfile at its root.
            for file in LOCKFILES {
                stamp.path(&root.join(file));
            }
        }
    }
    stamp.0
}

fn git_stamp(dir: &Path) -> u64 {
    let mut stamp = Stamp::new();
    // These change on nearly every git command without moving the size much.
    let volatile = ["index", "FETCH_HEAD", "ORIG_HEAD", "COMMIT_EDITMSG", "HEAD"]
        .into_iter()
        .map(OsString::from)
        .collect();
    stamp.children(dir, &volatile);
    for marker in [
        "objects",
        "objects/pack",
        "objects/info",
        "packed-refs",
        "refs/heads",
        "refs/remotes",
        "refs/tags",
        "logs/HEAD",
        "lfs/objects",
        "modules",
        "worktrees",
    ] {
        stamp.path(&dir.join(marker));
    }
    stamp.shallow(&dir.join("objects/pack"), &HashSet::new());
    stamp.0
}

// ---------- cache ----------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
struct Part {
    bytes: u64,
    stamp: u64,
    /// Unix seconds when it was walked.
    at: u64,
}

impl Part {
    fn fresh(&self, now: u64, ttl: u64, stamp: impl FnOnce() -> u64) -> bool {
        now >= self.at && now - self.at < ttl && self.stamp == stamp()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Generated {
    /// Relative to the checkout, with `/`.
    rel: String,
    /// Relative to the scope the folder was found in.
    shown: String,
    kind: String,
    /// `.git` folders inside it.
    git: u64,
    part: Part,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct GitPart {
    rel: String,
    part: Part,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    version: u32,
    /// Nested checkouts left out.
    skip: String,
    /// Where generated folders were looked for. Empty when nowhere.
    search: String,
    /// The scope root relative to the checkout.
    scope: String,
    source: Part,
    generated: Vec<Generated>,
    git: Vec<GitPart>,
    /// `.git` folders whose names could not be stored.
    loose_git: u64,
}

fn cache_key(root: &Path) -> String {
    format!(
        "{CACHE_PREFIX}{}",
        crate::workspace::paths::workspace_id(&path_string(root))
    )
}

fn parse_entry(raw: &str) -> Option<Entry> {
    let entry: Entry = serde_json::from_str(raw).ok()?;
    (entry.version == CACHE_VERSION).then_some(entry)
}

fn under(root: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .filter(|s| !s.is_empty())
        .fold(root.to_path_buf(), |path, s| path.join(s))
}

/// A stored relative path, only when every name in it is valid text.
fn rel_of(root: &Path, path: &Path) -> Option<String> {
    path.to_str()?;
    let rel = relative_to(root, path)?;
    (!rel.is_empty()).then_some(rel)
}

/// True when `rel` leads to a real folder without passing through a link.
fn real_dir(root: &Path, rel: &str) -> bool {
    let mut path = root.to_path_buf();
    for name in rel.split('/') {
        if name.is_empty() || name == "." || name == ".." {
            return false;
        }
        path.push(name);
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
            return false;
        }
    }
    true
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

pub(super) enum Search<'a> {
    /// Only sizes matter. Reuse whatever search the cache holds.
    Any,
    In(&'a Scope),
}

pub(super) struct CheckoutSize {
    root: PathBuf,
    /// Source and generated folders, without `.git`.
    pub bytes: u64,
    pub history: u64,
    generated: Vec<Generated>,
}

impl CheckoutSize {
    pub fn cleanable(&self, scope: &Scope) -> Vec<CleanableFolder> {
        self.generated
            .iter()
            .map(|g| CleanableFolder {
                path: path_string(&under(&self.root, &g.rel)),
                rel: g.shown.clone(),
                kind: g.kind.clone(),
                worktree: scope.worktree.clone(),
                bytes: g.part.bytes.saturating_add(g.git),
            })
            .filter(|row| row.bytes > 0)
            .collect()
    }
}

pub(super) struct SizeCache<'a> {
    conn: Option<crate::appdb::Conn>,
    control: &'a ScanControl,
    now: u64,
    /// Parts walked, for tests.
    walked: Vec<String>,
}

impl<'a> SizeCache<'a> {
    pub fn open(data_dir: &Path, control: &'a ScanControl) -> Self {
        let conn = crate::appdb::open(data_dir).ok();
        static DROP_LEGACY: Once = Once::new();
        if let Some(conn) = &conn {
            DROP_LEGACY.call_once(|| drop_legacy(conn));
        }
        Self {
            conn,
            control,
            now: now_secs(),
            walked: Vec::new(),
        }
    }

    fn read(&self, root: &Path) -> Option<Entry> {
        let raw = crate::appdb::get_setting(self.conn.as_ref()?, &cache_key(root)).ok()??;
        parse_entry(&raw)
    }

    fn write(&self, root: &Path, entry: &Entry) {
        if let (Some(conn), Ok(raw)) = (&self.conn, serde_json::to_string(entry)) {
            let _ = crate::appdb::set_setting(conn, &cache_key(root), &raw);
        }
    }

    /// `root` and `skip` are canonical.
    pub fn measure(
        &mut self,
        root: &Path,
        skip: &[PathBuf],
        search: Search<'_>,
    ) -> Result<CheckoutSize> {
        self.control.check()?;
        let Ok(meta) = fs::symlink_metadata(root) else {
            return Ok(CheckoutSize::empty(root));
        };
        if !meta.is_dir() {
            return Ok(CheckoutSize::empty(root));
        }
        let skip: Vec<PathBuf> = skip
            .iter()
            .filter_map(|s| relative_to(root, s))
            .filter(|rel| !rel.is_empty())
            .map(|rel| under(root, &rel))
            .collect();
        let mut names: Vec<String> = skip.iter().map(|s| path_string(s).to_lowercase()).collect();
        names.sort();
        let skip_sig = names.join("|");

        let saved = self.read(root).filter(|e| e.skip == skip_sig);
        let fallback;
        let scope: Option<&Scope> = match search {
            Search::In(scope) => Some(scope),
            Search::Any => {
                fallback = cleanup::scopes(root, &[], &skip).into_iter().next();
                fallback.as_ref()
            }
        };
        let search_sig = scope.map(Scope::signature).unwrap_or_default();
        let any = matches!(search, Search::Any);
        let saved = saved.filter(|e| any || e.search == search_sig);
        let saved = if self.control.forced() { None } else { saved };

        let (entry, changed) = match saved {
            Some(entry) if self.source_fresh(root, &entry) => self.refresh_parts(root, entry)?,
            saved => {
                let reuse = saved.filter(|e| e.search == search_sig);
                (
                    self.walk_checkout(root, &meta, &skip, skip_sig, scope, search_sig, reuse)?,
                    true,
                )
            }
        };
        self.control.check()?;
        if changed {
            self.write(root, &entry);
        }
        Ok(CheckoutSize::of(root, entry))
    }

    fn source_fresh(&self, root: &Path, entry: &Entry) -> bool {
        let apart: Vec<PathBuf> = entry
            .generated
            .iter()
            .map(|g| under(root, &g.rel))
            .collect();
        let scope = under(root, &entry.scope);
        entry.source.fresh(self.now, SOURCE_TTL, || {
            source_stamp(root, Some(&scope), &apart)
        }) && entry.generated.iter().all(|g| real_dir(root, &g.rel))
            && entry.git.iter().all(|g| real_dir(root, &g.rel))
    }

    fn refresh_parts(&mut self, root: &Path, mut entry: Entry) -> Result<(Entry, bool)> {
        let mut changed = false;
        for g in &mut entry.generated {
            let dir = under(root, &g.rel);
            let stamp = generated_stamp(root, &dir);
            if !g.part.fresh(self.now, GENERATED_TTL, || stamp) {
                let (bytes, git) = tree_and_git(&dir, self.control)?;
                g.git = git;
                g.part = Part {
                    bytes,
                    stamp,
                    at: self.now,
                };
                self.note(&g.rel);
                changed = true;
            }
        }
        for g in &mut entry.git {
            let dir = under(root, &g.rel);
            let stamp = git_stamp(&dir);
            if !g.part.fresh(self.now, GIT_TTL, || stamp) {
                g.part = Part {
                    bytes: whole(&dir, self.control)?,
                    stamp,
                    at: self.now,
                };
                self.note(&g.rel);
                changed = true;
            }
        }
        Ok((entry, changed))
    }

    fn note(&mut self, what: &str) {
        if cfg!(test) {
            self.walked.push(what.to_string());
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_checkout(
        &mut self,
        root: &Path,
        meta: &fs::Metadata,
        skip: &[PathBuf],
        skip_sig: String,
        scope: Option<&Scope>,
        search_sig: String,
        reuse: Option<Entry>,
    ) -> Result<Entry> {
        let now = self.now;
        let (old_generated, old_git) =
            reuse.map_or_else(Default::default, |e| (e.generated, e.git));
        let mut walker = Walker {
            root,
            skip,
            control: self.control,
            seen: Seen::default(),
            finder: scope.map(Finder::new),
            buckets: vec![Bucket::default()],
            reuse: old_generated
                .into_iter()
                .filter(|g| {
                    g.part.fresh(now, GENERATED_TTL, || {
                        generated_stamp(root, &under(root, &g.rel))
                    })
                })
                .map(|g| (under(root, &g.rel), g))
                .collect(),
        };
        // Take the stamp before walking, so a change during the walk is seen next time.
        let before: Vec<PathBuf> = walker.reuse.keys().cloned().collect();
        let scope_root = scope.map(|s| s.root.as_path());
        let early = source_stamp(root, scope_root, &before);
        walker.visit(root, meta, 0, None)?;
        self.note("");

        let Walker {
            finder,
            mut buckets,
            ..
        } = walker;
        let accepted = finder.map(Finder::vetted).unwrap_or_default();
        let mut kept: HashMap<usize, (String, cleanup::Vetted)> = accepted
            .into_iter()
            .filter_map(|(index, found)| Some((index + 1, (rel_of(root, &found.path)?, found))))
            .collect();
        // Fold what git refused back into its parent, deepest first.
        for index in (1..buckets.len()).rev() {
            if kept.contains_key(&index) {
                continue;
            }
            let bucket = std::mem::take(&mut buckets[index]);
            let parent = &mut buckets[bucket.parent];
            parent.bytes = parent.bytes.saturating_add(bucket.bytes);
            parent.git_bytes = parent.git_bytes.saturating_add(bucket.git_bytes);
            parent.git.extend(bucket.git);
            if let Some(old) = bucket.reused {
                parent.bytes = parent.bytes.saturating_add(old.part.bytes);
                parent.git_bytes = parent.git_bytes.saturating_add(old.git);
            }
        }
        let mut generated = Vec::new();
        for (index, bucket) in buckets.iter_mut().enumerate().skip(1) {
            let Some((rel, found)) = kept.remove(&index) else {
                continue;
            };
            let bucket = std::mem::take(bucket);
            let (kind, shown) = (found.kind.to_string(), found.rel);
            generated.push(match bucket.reused {
                Some(old) => Generated { shown, kind, ..old },
                None => {
                    self.note(&rel);
                    let git = bucket
                        .git_bytes
                        .saturating_add(sum_whole(&bucket.git, self.control)?);
                    Generated {
                        rel,
                        shown,
                        kind,
                        git,
                        part: Part {
                            bytes: bucket.bytes,
                            stamp: bucket.stamp,
                            at: now,
                        },
                    }
                }
            });
        }
        let source = std::mem::take(&mut buckets[0]);
        let mut loose_git = source.git_bytes;

        let mut old_git: HashMap<String, Part> =
            old_git.into_iter().map(|g| (g.rel, g.part)).collect();
        let mut git = Vec::new();
        for dir in source.git {
            let Some(rel) = rel_of(root, &dir) else {
                loose_git = loose_git.saturating_add(whole(&dir, self.control)?);
                continue;
            };
            let stamp = git_stamp(&dir);
            let part = match old_git.remove(&rel) {
                Some(part) if part.fresh(now, GIT_TTL, || stamp) => part,
                _ => {
                    self.note(&rel);
                    Part {
                        bytes: whole(&dir, self.control)?,
                        stamp,
                        at: now,
                    }
                }
            };
            git.push(GitPart { rel, part });
        }

        let apart: Vec<PathBuf> = generated.iter().map(|g| under(root, &g.rel)).collect();
        let same = apart.len() == before.len() && apart.iter().all(|p| before.contains(p));
        let stamp = if same {
            early
        } else {
            source_stamp(root, scope_root, &apart)
        };
        Ok(Entry {
            version: CACHE_VERSION,
            skip: skip_sig,
            search: search_sig,
            scope: scope_root
                .and_then(|s| relative_to(root, s))
                .unwrap_or_default(),
            source: Part {
                bytes: source.bytes,
                stamp,
                at: now,
            },
            generated,
            git,
            loose_git,
        })
    }
}

impl CheckoutSize {
    fn empty(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            bytes: 0,
            history: 0,
            generated: Vec::new(),
        }
    }

    fn of(root: &Path, entry: Entry) -> Self {
        let mut bytes = entry.source.bytes;
        let mut history = entry.loose_git;
        for g in &entry.generated {
            bytes = bytes.saturating_add(g.part.bytes);
            history = history.saturating_add(g.git);
        }
        for g in &entry.git {
            history = history.saturating_add(g.part.bytes);
        }
        Self {
            root: root.to_path_buf(),
            bytes,
            history,
            generated: entry.generated,
        }
    }
}

fn drop_legacy(conn: &rusqlite::Connection) {
    let _ = conn.execute(
        "DELETE FROM settings WHERE key >= ?1 AND key < ?2",
        [LEGACY_PREFIX, "dir-size/"],
    );
}

/// Bring the remembered sizes in line after a cleanup. Removed folders leave the cache.
/// After a failure the next scan walks that checkout again.
pub fn forget_cleaned(data_dir: &Path, checkouts: &[PathBuf], report: &cleanup::CleanReport) {
    if report.removed.is_empty() && report.failed.is_empty() {
        return;
    }
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let gone: HashSet<&str> = report.removed.iter().map(String::as_str).collect();
    for checkout in checkouts {
        let root = fs::canonicalize(checkout).unwrap_or_else(|_| checkout.clone());
        let key = cache_key(&root);
        let Some(mut entry) = crate::appdb::get_setting(&conn, &key)
            .ok()
            .flatten()
            .and_then(|raw| parse_entry(&raw))
        else {
            continue;
        };
        if !report.failed.is_empty() {
            let _ = conn.execute("DELETE FROM settings WHERE key = ?1", [&key]);
            continue;
        }
        let apart = |e: &Entry| -> Vec<PathBuf> {
            e.generated.iter().map(|g| under(&root, &g.rel)).collect()
        };
        let count = entry.generated.len();
        entry
            .generated
            .retain(|g| !gone.contains(path_string(&under(&root, &g.rel)).as_str()));
        if entry.generated.len() == count {
            continue;
        }
        // Removing a folder moves its parent's mtime. The source files did not change.
        let scope = under(&root, &entry.scope);
        entry.source.stamp = source_stamp(&root, Some(&scope), &apart(&entry));
        if let Ok(raw) = serde_json::to_string(&entry) {
            let _ = crate::appdb::set_setting(&conn, &key, &raw);
        }
    }
}

// ---------- the one walk ----------

#[derive(Default)]
struct Bucket {
    parent: usize,
    bytes: u64,
    git: Vec<PathBuf>,
    git_bytes: u64,
    stamp: u64,
    reused: Option<Generated>,
}

struct Walker<'a> {
    root: &'a Path,
    skip: &'a [PathBuf],
    control: &'a ScanControl,
    seen: Seen,
    finder: Option<Finder>,
    buckets: Vec<Bucket>,
    reuse: HashMap<PathBuf, Generated>,
}

impl Walker<'_> {
    fn add(&mut self, bucket: usize, bytes: u64) {
        let b = &mut self.buckets[bucket];
        b.bytes = b.bytes.saturating_add(bytes);
    }

    /// True when a skipped checkout or the scope root lies below `dir`.
    fn must_look(&self, dir: &Path) -> bool {
        self.skip.iter().any(|s| s.starts_with(dir))
            || self
                .finder
                .as_ref()
                .is_some_and(|f| f.root() != dir && f.root().starts_with(dir))
    }

    fn visit(
        &mut self,
        dir: &Path,
        meta: &fs::Metadata,
        bucket: usize,
        at: Option<At>,
    ) -> Result<()> {
        let at = at.or_else(|| {
            self.finder
                .as_ref()
                .filter(|f| f.root() == dir || same_dir(f.root(), dir))
                .map(Finder::start)
        });
        if at.is_none() && !self.must_look(dir) {
            let mut git = Vec::new();
            let bytes = walk(
                dir.to_path_buf(),
                meta,
                &mut self.seen,
                Some(&mut git),
                self.control,
            )?;
            self.add(bucket, bytes);
            self.buckets[bucket].git.extend(git);
            return Ok(());
        }
        let Some(bytes) = self.seen.count(meta) else {
            return Ok(());
        };
        self.add(bucket, bytes);
        let Ok(entries) = fs::read_dir(dir) else {
            return Ok(());
        };
        let mut files = HashSet::new();
        let mut dirs = Vec::new();
        for entry in entries.flatten() {
            self.control.tick()?;
            let Some(meta) = child_meta(&entry) else {
                continue;
            };
            let name = entry.file_name();
            if meta.is_dir() {
                dirs.push((name, meta));
                continue;
            }
            if let Some(bytes) = self.seen.count(&meta) {
                self.add(bucket, bytes);
            }
            if at.is_some() {
                if let Ok(name) = name.into_string() {
                    files.insert(name);
                }
            }
        }
        // Parents before children and siblings in order, as vetting expects.
        dirs.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, meta) in dirs {
            let path = dir.join(&name);
            if is_git(&name) {
                self.buckets[bucket].git.push(path);
                continue;
            }
            if self.skip.iter().any(|s| s == &path || same_dir(s, &path)) {
                continue;
            }
            let step = match (&at, self.finder.as_mut(), name.to_str()) {
                (Some(at), Some(finder), Some(name)) => {
                    finder.step(dir, at, name, &files, Some(&meta))
                }
                _ => {
                    self.visit(&path, &meta, bucket, None)?;
                    continue;
                }
            };
            let Some(index) = step.candidate else {
                self.visit(&path, &meta, bucket, step.inside)?;
                continue;
            };
            debug_assert_eq!(index + 1, self.buckets.len());
            let mut own = Bucket {
                parent: bucket,
                ..Bucket::default()
            };
            if step.inside.is_none() {
                if let Some(old) = self.reuse.remove(&path) {
                    own.reused = Some(old);
                    self.buckets.push(own);
                    continue;
                }
            }
            own.stamp = generated_stamp(self.root, &path);
            self.buckets.push(own);
            self.visit(&path, &meta, index + 1, step.inside)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        data: PathBuf,
    }

    fn put(root: &Path, rel: &str, kb: usize) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, vec![b'x'; kb * 1024]).unwrap();
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(dir.path()).unwrap();
        let root = base.join("app");
        let data = base.join("data");
        put(&root, "package.json", 4);
        put(&root, "src/deep/main.js", 8);
        put(&root, "node_modules/pkg/lib/index.js", 32);
        put(&root, "vendor/lib/.git/objects/pack/a.pack", 16);
        Fixture {
            _dir: dir,
            root,
            data,
        }
    }

    fn run(f: &Fixture, now: u64, force: bool) -> (CheckoutSize, Vec<String>) {
        let control = ScanControl::new(force, false);
        let mut cache = SizeCache::open(&f.data, &control);
        cache.now = now;
        let scope = cleanup::scopes(&f.root, &[], &[]).remove(0);
        let size = cache.measure(&f.root, &[], Search::In(&scope)).unwrap();
        (size, cache.walked)
    }

    const T0: u64 = 1_000_000;

    /// Move a folder's mtime far back, so the next change in it shows on any clock.
    fn backdate(dir: &Path) {
        let mut open = fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_WRITE_ATTRIBUTES, and FILE_FLAG_BACKUP_SEMANTICS to open a folder.
            open.access_mode(0x100).custom_flags(0x0200_0000);
        }
        #[cfg(not(windows))]
        open.read(true);
        let then = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        open.open(dir).unwrap().set_modified(then).unwrap();
    }

    #[test]
    fn one_walk_matches_separate_walks() {
        let f = fixture();
        put(&f.root, "node_modules/pkg/.git/HEAD", 8);
        put(&f.root, "dist/out.js", 8);
        put(&f.root, "dist/inner/package.json", 4);
        put(&f.root, "dist/inner/node_modules/a.js", 8);
        let (size, _) = run(&f, T0, false);
        assert_eq!(
            (size.bytes, size.history),
            tree_and_git(&f.root, &ScanControl::default()).unwrap()
        );
        let scope = cleanup::scopes(&f.root, &[], &[]).remove(0);
        let mut rows = size.cleanable(&scope);
        rows.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path)));
        let target = super::super::GitTarget::local(&f.root).unwrap();
        assert_eq!(rows, cleanup::cleanable_folders(&target, &[]).unwrap());
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn unchanged_markers_reuse_every_part() {
        let f = fixture();
        let (first, walked) = run(&f, T0, false);
        assert_eq!(walked.len(), 3);
        // A change no marker sees stays hidden until the time to live ends.
        put(&f.root, "src/deep/more.js", 64);
        let (second, walked) = run(&f, T0 + 60, false);
        assert!(walked.is_empty(), "{walked:?}");
        assert_eq!(first.bytes, second.bytes);
        let (third, walked) = run(&f, T0 + SOURCE_TTL, false);
        assert_eq!(walked, vec![""]);
        assert!(third.bytes >= first.bytes + 64 * 1024);
        let (_, walked) = run(&f, T0 + GENERATED_TTL, false);
        assert_eq!(walked.len(), 3);
    }

    #[test]
    fn each_marker_invalidates_only_its_part() {
        let f = fixture();
        run(&f, T0, false);
        put(&f.root, "node_modules/.package-lock.json", 4);
        assert_eq!(run(&f, T0, false).1, vec!["node_modules"]);
        put(&f.root, "vendor/lib/.git/objects/pack/b.pack", 4);
        assert_eq!(run(&f, T0, false).1, vec!["vendor/lib/.git"]);
        put(&f.root, "README.md", 4);
        assert_eq!(run(&f, T0, false).1, vec![""]);
        put(&f.root, "yarn.lock", 4);
        assert_eq!(run(&f, T0, false).1, vec!["", "node_modules"]);
        assert_eq!(run(&f, T0, true).1.len(), 3);
        // A clock that went backwards trusts nothing.
        assert_eq!(run(&f, T0 - 1, false).1.len(), 3);
    }

    #[test]
    fn stamps_read_children_as_they_are_now() {
        let f = fixture();
        let pkg = f.root.join("node_modules/pkg");
        put(&f.root, "node_modules/shared.js", 4);
        let other = f.root.parent().unwrap().join("shared.js");
        fs::hard_link(f.root.join("node_modules/shared.js"), &other).unwrap();
        backdate(&pkg);
        run(&f, T0, false);
        let (_, walked) = run(&f, T0, false);
        assert!(walked.is_empty(), "{walked:?}");

        // Only the child's own mtime tells of this. The listing on NTFS may not show it.
        put(&pkg, "more.js", 4);
        assert_eq!(run(&f, T0, false).1, vec!["node_modules"]);
        let (_, walked) = run(&f, T0, false);
        assert!(walked.is_empty(), "{walked:?}");

        // Grown through another name, which leaves that listing behind as well.
        fs::write(&other, vec![b'x'; 16 * 1024]).unwrap();
        assert_eq!(run(&f, T0, false).1, vec!["node_modules"]);
    }

    #[test]
    fn a_vanished_nested_folder_is_noticed() {
        let f = fixture();
        put(&f.root, "web/app/package.json", 4);
        put(&f.root, "web/app/node_modules/a.js", 4);
        assert_eq!(run(&f, T0, false).0.generated.len(), 2);
        fs::remove_dir_all(f.root.join("web/app/node_modules")).unwrap();
        assert_eq!(run(&f, T0, false).0.generated.len(), 1);
    }

    #[test]
    fn old_or_broken_cache_data_is_ignored() {
        let f = fixture();
        let conn = crate::appdb::open(&f.data).unwrap();
        let legacy = r#"{"bytes":1,"stamps":[]}"#;
        crate::appdb::set_setting(&conn, "dir-size.abc", legacy).unwrap();
        crate::appdb::set_setting(&conn, "theme", "dark").unwrap();
        drop_legacy(&conn);
        assert!(crate::appdb::get_setting(&conn, "dir-size.abc")
            .unwrap()
            .is_none());
        assert!(crate::appdb::get_setting(&conn, "theme").unwrap().is_some());
        for raw in [legacy, "not json"] {
            crate::appdb::set_setting(&conn, &cache_key(&f.root), raw).unwrap();
            let (size, walked) = run(&f, T0, false);
            assert_eq!(walked.len(), 3);
            assert!(size.bytes > 1);
        }
    }

    #[test]
    fn cleanup_drops_removed_parts_and_keeps_the_rest() {
        let f = fixture();
        let (before, _) = run(&f, T0, false);
        let target = super::super::GitTarget::local(&f.root).unwrap();
        let chosen = vec![path_string(&f.root.join("node_modules"))];
        let report = cleanup::clean_generated(&target, &[], &chosen).unwrap();
        forget_cleaned(&f.data, std::slice::from_ref(&f.root), &report);
        let (after, walked) = run(&f, T0, false);
        assert!(walked.is_empty(), "{walked:?}");
        assert_eq!(after.bytes, before.bytes - report.freed);
    }

    #[test]
    fn a_cancelled_walk_saves_nothing() {
        let f = fixture();
        let control = ScanControl::default();
        control.cancel();
        let mut cache = SizeCache::open(&f.data, &control);
        assert!(cache.measure(&f.root, &[], Search::Any).is_err());
        assert!(cache.read(&f.root).is_none());
        assert!(tree_and_git(&f.root, &control).is_err());
    }

    #[test]
    fn nested_checkouts_are_left_out() {
        let f = fixture();
        let control = ScanControl::default();
        let mut cache = SizeCache::open(&f.data, &control);
        let inner = f.root.join("src");
        let size = cache
            .measure(&f.root, std::slice::from_ref(&inner), Search::Any)
            .unwrap();
        assert_eq!(size.bytes, dir_size(&f.root) - dir_size(&inner));
    }

    #[cfg(unix)]
    #[test]
    fn links_and_cycles_are_not_followed() {
        use std::os::unix::fs::symlink;
        let f = fixture();
        let outside = f.root.parent().unwrap().join("outside");
        put(&outside, "big.bin", 256);
        let (before, _) = run(&f, T0, true);
        symlink(&f.root, f.root.join("src/loop")).unwrap();
        symlink(&outside, f.root.join("src/out")).unwrap();
        symlink(&f.root, f.root.join("node_modules/loop")).unwrap();
        let (after, _) = run(&f, T0, true);
        assert_eq!(before.bytes, after.bytes);
        // A cached folder swapped for a link is not trusted.
        fs::remove_dir_all(f.root.join("node_modules")).unwrap();
        symlink(&outside, f.root.join("node_modules")).unwrap();
        assert!(run(&f, T0, false).0.generated.is_empty());
    }
}
