//! Markdown files a captain's chat refers to, for reading on a phone.
//!
//! A phone names a file by an opaque id. The id is looked up among the files
//! that conversation's own messages refer to, so nothing else can be read.
//! Only text the agents wrote counts: a phone can type user messages itself.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::Value;

use super::clean::{base_name, Cleaner};
use super::crypto::{hex, sha256};
use super::doc_refs::{self, is_markdown, mentions, Form, Place, Ref};
use super::gateway::lock;
use super::images;
use super::map::{self, field, rows};
use super::proto::{Doc, DocData, Message, RpcError, RpcResult};
use crate::paths::slash_path;

/// Most references listed on one message or document.
const MOST: usize = 40;
/// Most bytes of a document sent.
pub(crate) const MAX_TEXT: usize = 256 * 1024;
/// Read past the cut so half a secret can't slip through.
const SLACK: usize = 8 * 1024;
/// Most distinct lookups while listing one conversation.
const LOOKUPS: usize = 600;
/// Most files remembered from tool calls.
const TOUCHED: usize = 200;
const FRESH: Duration = Duration::from_secs(5);

pub(crate) fn missing() -> RpcError {
    RpcError::not_found("This file is no longer available.")
}

fn unreadable() -> RpcError {
    RpcError::unavailable("This file can't be shown here.")
}

// ---------- Where files may live ----------

/// One folder files may be read from.
#[derive(Debug, Clone)]
struct Root {
    real: PathBuf,
    /// Ways an absolute path may spell it, with `/`.
    names: Vec<String>,
    /// Shown before paths inside it: a group member's alias and `/`.
    prefix: String,
}

fn names_of(given: &Path, real: &Path) -> Vec<String> {
    let mut out = vec![slash_path(real)];
    let g = slash_path(given);
    if !out.contains(&g) {
        out.push(g);
    }
    out
}

/// The part of absolute `path` below `root`.
fn below<'a>(root: &str, path: &'a str) -> Option<&'a str> {
    let head = path.get(..root.len())?;
    let same = if cfg!(any(windows, target_os = "macos")) { head.eq_ignore_ascii_case(root) } else { head == root };
    (same && path[root.len()..].starts_with('/')).then(|| &path[root.len() + 1..])
}

fn real_or(p: &Path) -> PathBuf {
    p.canonicalize().unwrap_or_else(|_| p.to_path_buf())
}

fn forbidden_part(part: &str) -> bool {
    let p = part.trim_end_matches(['.', ' ']).to_ascii_lowercase();
    matches!(p.as_str(), ".git" | ".twanagent" | ".ssh" | ".gnupg" | ".aws") || p.starts_with("app.twanagent.")
}

/// `rel` joined onto `base` without `.` or `..`. None when it climbs out.
fn join(base: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = base.split('/').filter(|p| !p.is_empty()).collect();
    for part in rel.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p if p.contains([':', '\\', '\0']) || forbidden_part(p) => return None,
            p => parts.push(p),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Folders of app data that hold checkouts of their own.
fn checkout_in_data(rel: &Path, real: &Path) -> bool {
    let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    match parts.first().map(String::as_str) {
        // Desktop worktrees: `<data>/worktrees/<project>/<branch>`.
        Some("worktrees") => parts.len() >= 3,
        // Older desktop projects. A server keeps conversations there instead.
        Some("projects") => parts.len() >= 2 && !real.join("store.db").exists() && !real.join("conversations.json").exists(),
        _ => false,
    }
}

/// The folders one captain's documents may come from.
#[derive(Debug, Clone, Default)]
pub(crate) struct Grounds {
    roots: Vec<Root>,
    /// The project folder itself, also for a group.
    project: Vec<String>,
    group: bool,
    data: PathBuf,
    /// App data that is never read as project files.
    denied: Vec<PathBuf>,
    home: Option<PathBuf>,
}

impl Grounds {
    pub fn new(project: &Path, data: &Path, store: &Path, group: Option<Vec<(String, PathBuf)>>) -> Self {
        let data_real = real_or(data);
        let home = crate::home_dir().map(|h| real_or(&h));
        let mut denied = vec![data_real.clone(), real_or(store)];
        if let Some(h) = &home {
            denied.push(real_or(&h.join(".twanagent")));
        }
        // The release and dev desktops keep their data side by side.
        if let (Some(parent), Some(name)) = (data_real.parent(), data_real.file_name()) {
            if name.to_string_lossy().starts_with("app.twanagent") {
                denied.push(parent.join("app.twanagent.desktop"));
                denied.push(parent.join("app.twanagent.desktop-dev"));
            }
        }
        let root = |given: &Path, prefix: String| -> Option<Root> {
            let real = given.canonicalize().ok().filter(|r| r.is_dir() && r.parent().is_some())?;
            for d in &denied {
                if let Ok(rel) = real.strip_prefix(d) {
                    if *d != data_real || !checkout_in_data(rel, &real) {
                        return None;
                    }
                }
            }
            Some(Root { names: names_of(given, &real), real, prefix })
        };
        let project_real = real_or(project);
        let is_group = group.is_some();
        let roots = match group {
            Some(members) => members.into_iter().filter(|(a, _)| !a.is_empty() && !a.contains(['/', '\\'])).filter_map(|(a, p)| root(&p, format!("{a}/"))).collect(),
            None => root(project, String::new()).into_iter().collect(),
        };
        Self { roots, project: names_of(project, &project_real), group: is_group, data: data.to_path_buf(), denied, home }
    }

    /// Teach `c` to show this captain's folders without absolute paths.
    pub fn teach(c: Cleaner, project: &Path, group: &[(String, PathBuf)]) -> Cleaner {
        let mut c = c;
        let mut add = |p: &Path, with: &str| {
            c = std::mem::take(&mut c).with_alias(&p.to_string_lossy(), with);
            if let Ok(real) = p.canonicalize() {
                c = std::mem::take(&mut c).with_alias(&real.to_string_lossy(), with);
            }
        };
        for (alias, p) in group {
            add(p, &format!("{alias}/"));
        }
        add(project, "");
        // Keeps the folder's name, so a member's file stays apart from the captain's.
        add(&crate::tool_paths::scratch_place("x").0, crate::tool_paths::SCRATCH_ALIAS);
        c
    }

    fn allowed(&self, root: &Root, real: &Path) -> bool {
        let Ok(rel) = real.strip_prefix(&root.real) else { return false };
        if rel.components().any(|c| forbidden_part(&c.as_os_str().to_string_lossy())) {
            return false;
        }
        if self.denied.iter().any(|d| real.starts_with(d) && !root.real.starts_with(d)) {
            return false;
        }
        // A project that holds the home folder doesn't open its private corners.
        if let Some(h) = self.home.as_ref().filter(|h| h.starts_with(&root.real)) {
            if let Some(top) = real.strip_prefix(h).ok().and_then(|r| r.components().next()) {
                let top = top.as_os_str().to_string_lossy();
                if top.starts_with('.') || top.eq_ignore_ascii_case("Library") || top.eq_ignore_ascii_case("AppData") {
                    return false;
                }
            }
        }
        true
    }
}

/// The regular markdown file `rel` names inside `root`, after following links.
fn inside(root: &Path, rel: &str) -> Option<PathBuf> {
    if !is_markdown(rel) {
        return None;
    }
    let mut path = root.to_path_buf();
    path.extend(rel.split('/'));
    let real = path.canonicalize().ok()?;
    let inner = real.strip_prefix(root).ok()?;
    if inner.components().any(|c| forbidden_part(&c.as_os_str().to_string_lossy())) {
        return None;
    }
    (is_markdown(&real.file_name()?.to_string_lossy()) && std::fs::metadata(&real).ok()?.is_file()).then_some(real)
}

type Seen = HashMap<(PathBuf, String), (Instant, Option<PathBuf>)>;

fn seen() -> &'static Mutex<Seen> {
    static SEEN: OnceLock<Mutex<Seen>> = OnceLock::new();
    SEEN.get_or_init(Mutex::default)
}

fn inside_cached(root: &Path, rel: &str) -> Option<PathBuf> {
    let key = (root.to_path_buf(), rel.to_string());
    if let Some((at, hit)) = lock(seen()).get(&key) {
        if at.elapsed() < FRESH {
            return hit.clone();
        }
    }
    let hit = inside(root, rel);
    let mut all = lock(seen());
    if all.len() > 4000 {
        all.retain(|_, (at, _)| at.elapsed() < FRESH);
        if all.len() > 4000 {
            all.clear();
        }
    }
    all.insert(key, (Instant::now(), hit.clone()));
    hit
}

// ---------- What a conversation refers to ----------

/// Markdown paths the file tools of a transcript opened or wrote.
pub(crate) fn touched(all: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let any = all.iter().any(|r| rows(r, "tool_calls").iter().any(|k| matches!(field(k, "name"), "read_file" | "write_file" | "edit_file") && mentions(field(k, "arguments"))));
    if !any {
        return out;
    }
    for (_, name, args, result) in crate::captain_plan::answered(all).into_iter().rev() {
        if out.len() >= TOUCHED {
            break;
        }
        if !matches!(name, "read_file" | "write_file" | "edit_file") || !mentions(args) || map::failed(result) {
            continue;
        }
        let a: Value = serde_json::from_str(args).unwrap_or_default();
        let p = field(&a, "path");
        if is_markdown(p) && !out.iter().any(|o| o == p) {
            out.push(p.into());
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
enum Home {
    /// Index into the roots.
    Project(usize),
    /// The conversation whose scratch folder it is.
    Scratch(String),
    Attached,
}

#[derive(Debug, Clone)]
struct Found {
    id: String,
    real: PathBuf,
    root: PathBuf,
    /// Below `root`.
    rel: String,
    home: Home,
    name: String,
    path: String,
}

/// Text of one message that agents wrote.
struct Source<'a> {
    text: &'a str,
    whole: bool,
    /// Whose scratch folder `scratch://` means first.
    by: &'a str,
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

struct Gather<'a> {
    out: Vec<Source<'a>>,
    by: &'a str,
}

impl<'a> Gather<'a> {
    fn prose(&mut self, text: &'a str) {
        if mentions(text) {
            self.out.push(Source { text, whole: false, by: self.by });
        }
    }
    fn whole(&mut self, text: &'a str) {
        if mentions(text) {
            self.out.push(Source { text, whole: true, by: self.by });
        }
    }
    fn plan(&mut self, p: &'a Value) {
        self.prose(s(p, "title"));
        for step in rows(p, "steps") {
            self.prose(s(step, "text"));
        }
    }
    fn card(&mut self, kind: &str, d: &'a Value) {
        match kind {
            "plan" => return self.plan(d),
            "files" => {
                for f in rows(d, "files") {
                    self.whole(s(f, "path"));
                }
                for f in rows(d, "files") {
                    self.prose(s(f, "note"));
                }
            }
            "findings" => {
                for f in rows(d, "findings") {
                    self.whole(s(f, "path"));
                }
                for f in rows(d, "findings") {
                    self.prose(s(f, "title"));
                    self.prose(s(f, "detail"));
                }
            }
            _ => {}
        }
        self.prose(s(d, "note"));
    }
}

fn agent_wrote(report: &str) -> bool {
    crate::captain_plan::outcome(report) != crate::captain_plan::Outcome::Failed
}

/// Only fields known to hold what an agent wrote. `foreign` is what
/// `feed::Around::foreign` collected.
fn sources<'a>(m: &'a Message, foreign: &HashSet<String>) -> Vec<Source<'a>> {
    let mut g = Gather { out: Vec::new(), by: "" };
    let Some(f) = &m.feed else {
        if matches!(m.role.as_str(), "captain" | "member") {
            if let Some(k) = &m.card {
                g.card(&k.kind, &k.data);
            }
            if m.role == "captain" || agent_wrote(&m.text) {
                g.prose(&m.text);
            }
        }
        return g.out;
    };
    match s(f, "kind") {
        "captain" if f["failed"] != true && m.role == "captain" => g.prose(&m.text),
        "brief" => g.prose(&m.text),
        "steps" => {
            for n in rows(f, "notes") {
                g.prose(s(n, "text"));
            }
        }
        "card" | "plan" => {
            if let Some(k) = &m.card {
                g.card(&k.kind, &k.data);
            }
        }
        "event" => match s(f, "type") {
            "memory" | "job" => g.prose(s(f, "subject")),
            "handoff" => g.prose(s(f, "detail")),
            _ => {}
        },
        "child" => {
            if !foreign.contains(&m.id) {
                g.prose(s(f, "summary"));
            }
            g.prose(s(f, "task"));
        }
        "team" => {
            let runs = rows(f, "runs");
            for r in runs {
                g.by = s(r, "id");
                for p in rows(&r["work"], "paths").iter().filter_map(Value::as_str) {
                    g.whole(p);
                }
                for k in rows(r, "cards") {
                    g.card(s(k, "kind"), &k["data"]);
                }
            }
            for r in runs {
                g.by = s(r, "id");
                if s(r, "outcome") != "failed" {
                    g.prose(s(r, "report"));
                }
                g.plan(&r["plan"]);
            }
            for r in runs {
                g.by = s(r, "id");
                if r["by_user"] != true && !foreign.contains(s(r, "key")) {
                    g.prose(s(r, "task"));
                }
                // Notes from the user have no sender.
                for n in rows(r, "notes").iter().filter(|n| !s(n, "from").is_empty()) {
                    g.prose(s(n, "text"));
                }
            }
        }
        _ => {}
    }
    g.out
}

/// The documents one conversation makes reachable.
pub(crate) struct Shelf {
    grounds: Arc<Grounds>,
    c: Cleaner,
    captain: String,
    /// The member whose transcript this is, or empty.
    scope: String,
    /// Conversations whose scratch folders count.
    family: Vec<String>,
    scratch: HashMap<String, Option<PathBuf>>,
    attached: Vec<(String, Found)>,
    touched: Vec<String>,
    known: Option<Vec<Found>>,
    memo: HashMap<(String, Form, String), Option<Found>>,
    found: HashMap<String, Found>,
}

impl Shelf {
    /// `family` is the captain and the members whose scratch and attachment folders count.
    pub fn new(grounds: Arc<Grounds>, c: &Cleaner, captain: &str, scope: &str, family: Vec<String>) -> Self {
        Self { grounds, c: c.clone(), captain: captain.into(), scope: scope.into(), family, scratch: HashMap::new(), attached: Vec::new(), touched: Vec::new(), known: None, memo: HashMap::new(), found: HashMap::new() }
    }

    pub fn attach(&mut self, all: &[Value]) {
        let family = self.family.clone();
        let owners: Vec<&str> = family.iter().map(String::as_str).collect();
        for (image, name, path) in all.iter().flat_map(images::attached) {
            if self.attached.len() >= 100 {
                break;
            }
            if !is_markdown(path) || self.attached.iter().any(|(i, _)| *i == image) {
                continue;
            }
            let Some(real) = images::attachment(&self.grounds.data, path, &owners) else { continue };
            let Some(root) = real.parent().map(Path::to_path_buf) else { continue };
            let rel = base_name(&real.to_string_lossy());
            let shown = self.c.label(&base_name(name), 120);
            let shown = if shown.is_empty() { rel.clone() } else { shown };
            let f = Found { id: self.id(&real), real, root, rel, home: Home::Attached, name: shown, path: String::new() };
            self.attached.push((image, f));
        }
    }

    pub fn touch(&mut self, paths: &[String]) {
        for p in paths {
            if self.touched.len() < TOUCHED && !self.touched.contains(p) {
                self.touched.push(p.clone());
            }
        }
    }

    fn id(&self, real: &Path) -> String {
        format!("d{}", hex(&sha256(&[b"doc", self.captain.as_bytes(), &[0], self.scope.as_bytes(), &[0], real.to_string_lossy().as_bytes()])[..10]))
    }

    fn in_root(&self, at: usize, rel: &str) -> Option<Found> {
        let root = &self.grounds.roots[at];
        let real = inside_cached(&root.real, rel)?;
        if !self.grounds.allowed(root, &real) {
            return None;
        }
        let rel = slash_path(real.strip_prefix(&root.real).ok()?);
        let path = self.c.line(&format!("{}{rel}", root.prefix), 300);
        Some(Found { id: self.id(&real), name: self.c.label(&base_name(&rel), 120), real, root: root.real.clone(), rel, home: Home::Project(at), path })
    }

    /// A path relative to the project, or to a group as `alias/rest`.
    fn in_project(&self, rel: &str, guess: bool) -> Option<Found> {
        let rel = join("", rel)?;
        if !self.grounds.group {
            return self.grounds.roots.first().and_then(|_| self.in_root(0, &rel));
        }
        if let Some((alias, rest)) = rel.split_once('/') {
            if let Some(at) = self.grounds.roots.iter().position(|r| r.prefix[..r.prefix.len() - 1].eq_ignore_ascii_case(alias)) {
                return self.in_root(at, rest);
            }
        }
        if !guess {
            return None;
        }
        // Without an alias, only a file just one member of the group has.
        let mut hits = (0..self.grounds.roots.len()).filter_map(|at| self.in_root(at, &rel));
        let one = hits.next()?;
        hits.next().is_none().then_some(one)
    }

    fn scratch_root(&mut self, owner: &str) -> Option<PathBuf> {
        if !self.family.iter().any(|f| f == owner) {
            return None;
        }
        self.scratch.entry(owner.into()).or_insert_with(|| crate::tool_paths::existing_scratch(owner)).clone()
    }

    fn in_scratch(&mut self, owner: &str, rel: &str) -> Option<Found> {
        let rel = join("", rel)?;
        let root = self.scratch_root(owner)?;
        let real = inside_cached(&root, &rel)?;
        let rel = slash_path(real.strip_prefix(&root).ok()?);
        Some(Found { id: self.id(&real), name: self.c.label(&base_name(&rel), 120), real, root, rel, home: Home::Scratch(owner.into()), path: String::new() })
    }

    fn scratch_owner(&self, folder: &str) -> Option<String> {
        self.family.iter().find(|f| f.as_str() == folder || crate::tool_paths::scratch_place(f).1 == folder).cloned()
    }

    fn scratch(&mut self, rel: &str, by: &str) -> Option<Found> {
        if let Some((folder, rest)) = rel.split_once('/') {
            if let Some(owner) = self.scratch_owner(folder) {
                if let Some(f) = self.in_scratch(&owner, rest) {
                    return Some(f);
                }
            }
        }
        let first = if by.is_empty() { self.scope.clone() } else { by.to_string() };
        if !first.is_empty() {
            if let Some(f) = self.in_scratch(&first, rel) {
                return Some(f);
            }
        }
        let captain = self.captain.clone();
        self.in_scratch(&captain, rel)
    }

    fn absolute(&mut self, path: &str) -> Option<Found> {
        let path = match path.strip_prefix("~/") {
            Some(rest) => format!("{}/{rest}", slash_path(&crate::home_dir()?)),
            None => path.to_string(),
        };
        let grounds = self.grounds.clone();
        for (at, root) in grounds.roots.iter().enumerate() {
            if let Some(rest) = root.names.iter().find_map(|n| below(n, &path)) {
                return self.in_root(at, &join("", rest)?);
            }
        }
        if let Some(rest) = grounds.project.iter().find_map(|n| below(n, &path)) {
            return self.in_project(rest, false);
        }
        let (base, _) = crate::tool_paths::scratch_place(&self.captain);
        let names = names_of(&base, &real_or(&base));
        if let Some(rest) = names.iter().find_map(|n| below(n, &path)) {
            let (folder, rest) = rest.split_once('/')?;
            let owner = self.scratch_owner(folder)?;
            return self.in_scratch(&owner, rest);
        }
        self.attached.iter().find(|(_, f)| slash_path(&f.real) == path).map(|(_, f)| f.clone())
    }

    fn direct(&mut self, place: &Place, by: &str) -> Option<Found> {
        match place {
            Place::Relative(p) => self.in_project(p, true),
            Place::Absolute(p) => self.absolute(p),
            Place::Scratch(p) => self.scratch(p, by),
        }
    }

    /// A short name for a file this conversation's tools used, or an attachment's name.
    fn shortened(&mut self, rel: &str) -> Option<Found> {
        let rel = join("", rel)?;
        if self.known.is_none() {
            let mut known: Vec<Found> = Vec::new();
            for p in self.touched.clone() {
                let Some(place) = doc_refs::read(&Ref { text: p, form: Form::Field }) else { continue };
                if matches!(place, Place::Scratch(_)) {
                    continue;
                }
                if let Some(f) = self.direct(&place, "") {
                    if !known.iter().any(|k| k.id == f.id) {
                        known.push(f);
                    }
                }
            }
            self.known = Some(known);
        }
        let tail = format!("/{}", rel.to_lowercase());
        let mut hits = self.known.iter().flatten().filter(|f| {
            let full = match f.home {
                Home::Project(at) => format!("/{}{}", self.grounds.roots[at].prefix, f.rel),
                _ => format!("/{}", f.rel),
            };
            full.to_lowercase().ends_with(&tail)
        });
        match (hits.next(), hits.next()) {
            (Some(one), None) => return Some(one.clone()),
            (Some(_), Some(_)) => return None,
            _ => {}
        }
        self.attached.iter().rev().find(|(_, f)| f.name == rel).map(|(_, f)| f.clone())
    }

    fn resolve(&mut self, r: &Ref, by: &str) -> Option<Found> {
        // The text keeps an absolute path only when it isn't one of ours.
        if doc_refs::rooted(&r.text) {
            return None;
        }
        let by = if r.text.to_ascii_lowercase().contains("scratch") { by } else { "" };
        let key = (by.to_string(), r.form, r.text.clone());
        if let Some(hit) = self.memo.get(&key) {
            return hit.clone();
        }
        if self.memo.len() >= LOOKUPS {
            return None;
        }
        let hit = doc_refs::read(r).and_then(|place| {
            self.direct(&place, by).or_else(|| match &place {
                Place::Relative(p) if !p.starts_with("..") => self.shortened(p),
                _ => None,
            })
        });
        self.memo.insert(key, hit.clone());
        hit
    }

    fn doc(&self, f: &Found, reference: &str) -> Doc {
        Doc { id: f.id.clone(), reference: reference.into(), name: f.name.clone(), path: f.path.clone(), member_id: self.scope.clone() }
    }

    /// List the documents each message refers to. Newer messages go first.
    pub fn fill(&mut self, messages: &mut [Message], foreign: &HashSet<String>) {
        for m in messages.iter_mut().rev() {
            if !self.attached.is_empty() {
                for i in m.images.iter_mut().filter(|i| i.file) {
                    if let Some((_, f)) = self.attached.iter().find(|(id, _)| *id == i.id) {
                        i.doc_id = f.id.clone();
                        self.found.insert(f.id.clone(), f.clone());
                    }
                }
            }
            let mut docs: Vec<Doc> = Vec::new();
            'all: for src in sources(m, foreign) {
                let refs = if src.whole { vec![Ref { text: src.text.into(), form: Form::Field }] } else { doc_refs::scan(src.text) };
                for r in refs {
                    if docs.len() >= MOST {
                        break 'all;
                    }
                    if docs.iter().any(|d| d.reference == r.text) {
                        continue;
                    }
                    if let Some(f) = self.resolve(&r, src.by) {
                        docs.push(self.doc(&f, &r.text));
                        self.found.entry(f.id.clone()).or_insert(f);
                    }
                }
            }
            m.docs = docs;
        }
    }

    /// A reference inside document `from`, among the files already reachable.
    fn within(&mut self, from: &Found, r: &Ref) -> Option<Found> {
        let place = doc_refs::read(r)?;
        let folder = from.rel.rsplit_once('/').map_or("", |(d, _)| d);
        let held = |me: &Self, f: Option<Found>| f.and_then(|f| me.found.get(&f.id).cloned());
        match (&from.home, place) {
            (_, Place::Scratch(p)) => {
                let by = if let Home::Scratch(o) = &from.home { o.clone() } else { String::new() };
                let f = self.scratch(&p, &by);
                held(self, f)
            }
            (Home::Project(at), Place::Relative(p)) => {
                let root = &self.grounds.roots[*at];
                let near = join(&format!("{}{folder}", root.prefix), &p).and_then(|j| self.in_project(&j, false));
                let rooted = || self.in_project(&p, false).or_else(|| self.in_root(*at, &join("", &p)?));
                let f = if near.is_some() { near } else { rooted() };
                held(self, f)
            }
            (Home::Project(at), Place::Absolute(p)) => {
                // `/docs/a.md` in a repository's documents starts at its root.
                let f = self.absolute(&p).or_else(|| p.strip_prefix('/').and_then(|rest| self.in_root(*at, &join("", rest)?)));
                held(self, f)
            }
            (Home::Scratch(owner), Place::Relative(p)) => {
                let owner = owner.clone();
                let f = join(folder, &p).and_then(|j| self.in_scratch(&owner, &j)).or_else(|| self.in_project(&p, false));
                held(self, f)
            }
            (Home::Attached, Place::Relative(p)) => {
                let f = self.attached.iter().find(|(_, f)| f.name == p).map(|(_, f)| f.clone()).or_else(|| self.in_project(&p, false));
                held(self, f)
            }
            (_, Place::Absolute(p)) => {
                let f = self.absolute(&p);
                held(self, f)
            }
        }
    }

    pub fn open(&mut self, id: &str) -> RpcResult<DocData> {
        let f = self.found.get(id).cloned().ok_or_else(missing)?;
        // Checked again now: the listing may be a few seconds old.
        let again = inside(&f.root, &f.rel).filter(|r| *r == f.real).ok_or_else(missing)?;
        if let Home::Project(at) = f.home {
            if !self.grounds.allowed(&self.grounds.roots[at], &again) {
                return Err(missing());
            }
        }
        let (raw, bytes, modified_at, cut) = load(&again)?;
        let (text, cut_more) = clip(self.c.text(&raw));
        let mut docs: Vec<Doc> = Vec::new();
        let mut tried: HashSet<(Form, String)> = HashSet::new();
        for r in doc_refs::scan(&text) {
            if docs.len() >= MOST || tried.len() >= LOOKUPS {
                break;
            }
            if docs.iter().any(|d| d.reference == r.text) || !tried.insert((r.form, r.text.clone())) {
                continue;
            }
            if let Some(hit) = self.within(&f, &r) {
                docs.push(self.doc(&hit, &r.text));
            }
        }
        Ok(DocData { id: f.id, name: f.name, path: f.path, text, bytes, modified_at, truncated: cut || cut_more, docs })
    }
}

/// Whether any of these messages could list a document.
pub(crate) fn wanted(messages: &[Message], foreign: &HashSet<String>) -> bool {
    messages.iter().any(|m| m.images.iter().any(|i| i.file) || !sources(m, foreign).is_empty())
}

/// At most `MAX_TEXT` bytes, ending after a whole line where one is near.
pub(crate) fn clip(mut text: String) -> (String, bool) {
    if text.len() <= MAX_TEXT {
        return (text, false);
    }
    let mut end = MAX_TEXT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    if let Some(nl) = text[..end].rfind('\n').filter(|&nl| nl > MAX_TEXT / 2) {
        end = nl + 1;
    }
    text.truncate(end);
    (text, true)
}

fn open_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    // Never wait on a pipe swapped in after the check.
    #[cfg(all(unix, any(target_os = "linux", target_os = "macos")))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(if cfg!(target_os = "macos") { 0x0004 } else if cfg!(any(target_arch = "mips", target_arch = "mips64")) { 0x80 } else { 0x800 });
    }
    o.open(path)
}

fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        a.len() == b.len() && a.modified().ok() == b.modified().ok()
    }
}

fn load(path: &Path) -> RpcResult<(String, u64, Option<i64>, bool)> {
    let file = open_file(path).map_err(|_| unreadable())?;
    let meta = file.metadata().map_err(|_| unreadable())?;
    if !meta.is_file() {
        return Err(unreadable());
    }
    // The handle must be the file that was checked.
    let still = path.canonicalize().ok().filter(|p| p == path).and_then(|p| std::fs::symlink_metadata(p).ok());
    if !still.is_some_and(|m| m.is_file() && same_file(&m, &meta)) {
        return Err(missing());
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_TEXT + SLACK));
    file.take((MAX_TEXT + SLACK) as u64).read_to_end(&mut buf).map_err(|_| unreadable())?;
    let more = meta.len() > buf.len() as u64;
    if buf.contains(&0) {
        return Err(unreadable());
    }
    let body = buf.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(&buf);
    let text = match std::str::from_utf8(body) {
        Ok(t) => t,
        Err(e) if more && e.error_len().is_none() => std::str::from_utf8(&body[..e.valid_up_to()]).map_err(|_| unreadable())?,
        Err(_) => return Err(unreadable()),
    };
    let controls = text.chars().take(4096).filter(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}' | '\u{1b}')).count();
    if controls > 8 {
        return Err(unreadable());
    }
    let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).filter(|&t| t > 0);
    Ok((text.to_string(), meta.len(), modified, more))
}

#[cfg(test)]
#[path = "docs_tests.rs"]
mod tests;
