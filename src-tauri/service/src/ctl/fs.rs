//! Project folders and files. Text output has the shape of the Unix scripts it replaces.

use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{args, Ctx, Done, Op};
use crate::error::{Error, Result};
use crate::winpath;

pub(super) const OPS: &[Op] = &[
    Op { name: "project.home", run: home },
    Op { name: "project.list", run: projects },
    Op { name: "project.browse", run: browse },
    Op { name: "project.create", run: create },
    Op { name: "fs.list", run: list },
    Op { name: "fs.tree", run: tree },
    Op { name: "fs.read", run: read },
    Op { name: "fs.write", run: write },
    Op { name: "fs.mkdir", run: mkdir },
    Op { name: "fs.move", run: move_path },
    Op { name: "fs.delete", run: delete },
    Op { name: "fs.grep", run: grep },
    Op { name: "fs.glob", run: glob },
    Op { name: "seed.begin", run: seed_begin },
    Op { name: "seed.put", run: seed_put },
    Op { name: "seed.finish", run: seed_finish },
    Op { name: "seed.abort", run: seed_abort },
];

const HEAVY: &[&str] = &["node_modules", "target", "dist", "build", ".git", "__pycache__", ".next", ".turbo"];
const READ_LIMIT: u64 = 8_000_000;
const TREE_LIMIT: usize = 100_000;
const EXISTS: &str = "something with that name already exists";

fn err<T>(why: &str) -> Result<T> {
    Err(Error::Other(why.into()))
}

pub(super) fn text(text: String) -> Result<Done> {
    Ok(Done { text, data: Value::Null })
}

/// An absolute folder on this machine, below the root of its drive.
pub(super) fn folder(raw: &str) -> Result<PathBuf> {
    if cfg!(windows) {
        return Ok(PathBuf::from(winpath::project(raw)?.replace('/', "\\")));
    }
    let path = Path::new(raw.trim());
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) || path.parent().is_none() {
        return err("path must be an absolute folder");
    }
    Ok(path.to_path_buf())
}

/// The spelling on disk, so two spellings of one folder become one project.
pub(super) fn placed(path: &Path) -> Done {
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let shown = crate::slash_path(&real);
    Done { text: shown.clone(), data: json!({"path": shown}) }
}

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn home_of(ctx: &Ctx) -> Result<&Path> {
    if ctx.home.as_os_str().is_empty() {
        return err("could not find the home folder");
    }
    Ok(&ctx.home)
}

fn home(ctx: &Ctx, _: Value) -> Result<Done> {
    Ok(placed(home_of(ctx)?))
}

fn subfolders(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()) && !hidden(entry))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && winpath::check_name(name).is_ok())
        .collect();
    names.sort_by_key(|name| name.to_lowercase());
    names
}

fn hidden(entry: &fs::DirEntry) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Hidden or system.
        return entry.metadata().is_ok_and(|meta| meta.file_attributes() & 0x6 != 0);
    }
    #[cfg(not(windows))]
    {
        let _ = entry;
        false
    }
}

/// Only the projects folders. A Windows profile is full of folders that are not projects.
fn projects(ctx: &Ctx, _: Value) -> Result<Done> {
    let home = home_of(ctx)?;
    let mut out = String::new();
    for root in [home.join("projects"), home.join("twanagent").join("projects")] {
        for name in subfolders(&root) {
            out.push_str(&placed(&root.join(name)).text);
            out.push('\n');
        }
    }
    text(out)
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct PathArgs {
    path: String,
}

fn browse(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: PathArgs = args(request)?;
    let dir = if req.path.trim().is_empty() {
        home_of(ctx)?.to_path_buf()
    } else if cfg!(windows) {
        PathBuf::from(winpath::normalize(&req.path)?.replace('/', "\\"))
    } else {
        folder(&req.path)?
    };
    if !dir.is_dir() {
        return Err(Error::NotFound("folder was not found".into()));
    }
    let names = subfolders(&dir);
    Ok(Done { text: names.join("\n"), data: json!({"path": placed(&dir).text, "folders": names}) })
}

fn create(_: &Ctx, request: Value) -> Result<Done> {
    let req: PathArgs = args(request)?;
    let dir = folder(&req.path)?;
    fs::create_dir_all(&dir)?;
    Ok(placed(&dir))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct At {
    root: String,
    path: String,
    contents: String,
    to: String,
    paths: Vec<String>,
    pattern: String,
    glob: String,
}

/// A checked place inside a project. `path` keeps a final link unresolved.
struct Place {
    rel: String,
    path: PathBuf,
}

fn place(root: &str, rel: &str) -> Result<Place> {
    let root = folder(root)?;
    let rel = winpath::relative(rel)?;
    let resolved = crate::files::resolve(&root, &rel)?;
    let path = match rel.rsplit_once('/') {
        _ if rel.is_empty() => resolved,
        Some((dir, name)) => crate::files::resolve(&root, dir)?.join(name),
        None => crate::files::resolve(&root, "")?.join(&rel),
    };
    Ok(Place { rel, path })
}

fn inner(root: &str, rel: &str) -> Result<Place> {
    let at = place(root, rel)?;
    if at.rel.is_empty() {
        return err("cannot change the workspace root");
    }
    Ok(at)
}

fn list(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    if !folder(&req.root)?.is_dir() {
        return text(String::new());
    }
    let at = place(&req.root, &req.path)?;
    if !at.path.is_dir() {
        return text(String::new());
    }
    let mut rows: Vec<String> = fs::read_dir(&at.path)?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            winpath::check_name(&name).ok()?;
            let dir = entry.file_type().ok()?.is_dir();
            Some(if dir { format!("{name}/") } else { name })
        })
        .collect();
    rows.sort();
    text(rows.join("\n"))
}

fn walk(dir: &Path, prefix: &str, out: &mut String, count: &mut usize) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        if *count >= TREE_LIMIT {
            return;
        }
        let (Ok(name), Ok(kind)) = (entry.file_name().into_string(), entry.file_type()) else { continue };
        if HEAVY.contains(&name.as_str()) || winpath::check_name(&name).is_err() || kind.is_symlink() {
            continue;
        }
        let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        *count += 1;
        out.push_str(if kind.is_dir() { "d\t" } else { "f\t" });
        out.push_str(&rel);
        out.push('\n');
        if kind.is_dir() {
            walk(&entry.path(), &rel, out, count);
        }
    }
}

fn tree(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    let mut out = String::new();
    walk(&folder(&req.root)?, "", &mut out, &mut 0);
    text(out)
}

fn read(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    let at = place(&req.root, &req.path)?;
    if is_link(&at.path) {
        return err("refusing a link");
    }
    let meta = fs::metadata(&at.path).map_err(|_| Error::NotFound(format!("{} was not found", at.rel)))?;
    if !meta.is_file() {
        return err("not a file");
    }
    if meta.len() > READ_LIMIT {
        return err("file is too large to open from a server");
    }
    let mut bytes = Vec::new();
    fs::File::open(&at.path)?.take(READ_LIMIT).read_to_end(&mut bytes)?;
    text(String::from_utf8_lossy(&bytes).into_owned())
}

fn make_parent(path: &Path) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}

fn write(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    if req.contents.len() > crate::files::WRITE_LIMIT {
        return err("write is larger than 2000000 bytes");
    }
    fs::create_dir_all(folder(&req.root)?)?;
    let at = inner(&req.root, &req.path)?;
    if is_link(&at.path) {
        return err("refusing a link");
    }
    make_parent(&at.path)?;
    fs::write(&at.path, req.contents)?;
    Ok(Done::default())
}

fn mkdir(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    fs::create_dir_all(folder(&req.root)?)?;
    let at = inner(&req.root, &req.path)?;
    if exists(&at.path) {
        return err(EXISTS);
    }
    fs::create_dir_all(&at.path)?;
    text(at.rel)
}

fn move_path(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    let from = inner(&req.root, &req.path)?;
    let to = inner(&req.root, &req.to)?;
    if !exists(&from.path) {
        return Err(Error::NotFound("not found".into()));
    }
    let (a, b) = (from.rel.to_lowercase(), to.rel.to_lowercase());
    if b.starts_with(&format!("{a}/")) {
        return err("cannot move a folder into itself");
    }
    // A change of case alone names the same file on Windows.
    let recase = a == b && fs::canonicalize(&from.path).ok() == fs::canonicalize(&to.path).ok();
    if exists(&to.path) && !recase {
        return err(EXISTS);
    }
    make_parent(&to.path)?;
    fs::rename(&from.path, &to.path)?;
    text(to.rel)
}

fn remove(path: &Path) -> Result<()> {
    if fs::symlink_metadata(path)?.is_dir() {
        fs::remove_dir_all(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn delete(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    if req.paths.is_empty() {
        return err("nothing to delete");
    }
    let mut all = Vec::new();
    for rel in &req.paths {
        let at = inner(&req.root, rel)?;
        if is_link(&at.path) || !exists(&at.path) {
            return Err(Error::NotFound(format!("not found: {}", at.rel)));
        }
        all.push(at.path);
    }
    for path in all {
        if exists(&path) {
            remove(&path)?;
        }
    }
    Ok(Done::default())
}

fn grep(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    let query = crate::GrepQuery { pattern: req.pattern, path: winpath::relative(&req.path)?, glob: req.glob };
    text(crate::search_grep(&folder(&req.root)?, &query)?)
}

/// Hits are relative to the folder searched, as in the Unix script.
fn glob(_: &Ctx, request: Value) -> Result<Done> {
    let req: At = args(request)?;
    let at = place(&req.root, &req.path)?;
    let query = crate::GlobQuery { pattern: req.pattern, path: String::new() };
    text(crate::search_glob(&at.path, &query)?)
}

// Seeding fills a staging folder beside the target and swaps it in at the end,
// so a copy that breaks off leaves the old project alone.

#[derive(Deserialize, Default)]
#[serde(default)]
struct SeedArgs {
    name: String,
    id: String,
    files: Vec<SeedFile>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SeedFile {
    path: String,
    /// Base64.
    data: String,
    append: bool,
}

fn seed_dirs(ctx: &Ctx, req: &SeedArgs) -> Result<(PathBuf, PathBuf)> {
    winpath::check_name(&req.name)?;
    if req.name.starts_with('.') {
        return err("project name is invalid");
    }
    if req.id.len() != 32 || !req.id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return err("seed id is invalid");
    }
    let root = home_of(ctx)?.join("projects");
    Ok((root.join(&req.name), root.join(format!(".seed-{}", req.id))))
}

fn seed_begin(ctx: &Ctx, request: Value) -> Result<Done> {
    let mut req: SeedArgs = args(request)?;
    req.id = uuid::Uuid::new_v4().simple().to_string();
    let (_, stage) = seed_dirs(ctx, &req)?;
    fs::create_dir_all(&stage)?;
    Ok(Done { text: req.id.clone(), data: json!({"id": req.id}) })
}

fn seed_put(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: SeedArgs = args(request)?;
    let (_, stage) = seed_dirs(ctx, &req)?;
    if !stage.is_dir() {
        return err("the copy was not started");
    }
    for file in &req.files {
        let rel = winpath::relative(&file.path)?;
        if rel.is_empty() {
            return err("invalid path");
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&file.data)
            .map_err(|_| Error::Other("seed data is invalid".into()))?;
        let path = winpath::local_child(&stage, &rel)?;
        make_parent(&path)?;
        let mut open = fs::OpenOptions::new();
        if file.append {
            open.append(true);
        } else {
            open.write(true).create_new(true);
        }
        open.open(&path)
            .and_then(|mut out| out.write_all(&bytes))
            .map_err(|e| Error::Other(format!("could not copy {rel}: {e}")))?;
    }
    Ok(Done::default())
}

fn seed_finish(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: SeedArgs = args(request)?;
    let (dest, stage) = seed_dirs(ctx, &req)?;
    if !stage.is_dir() {
        return err("the copy was not started");
    }
    if is_link(&dest) || (exists(&dest) && !dest.is_dir()) {
        return err("refusing to replace that path");
    }
    let old = stage.with_extension("old");
    let had = dest.is_dir();
    if had {
        fs::rename(&dest, &old)
            .map_err(|e| Error::Other(format!("could not replace the project folder; close programs using it ({e})")))?;
    }
    if let Err(e) = fs::rename(&stage, &dest) {
        if had {
            let _ = fs::rename(&old, &dest);
        }
        return Err(e.into());
    }
    if had {
        let _ = fs::remove_dir_all(&old);
    }
    Ok(placed(&dest))
}

fn seed_abort(ctx: &Ctx, request: Value) -> Result<Done> {
    let req: SeedArgs = args(request)?;
    let (_, stage) = seed_dirs(ctx, &req)?;
    let _ = fs::remove_dir_all(stage);
    Ok(Done::default())
}

#[cfg(test)]
pub(super) mod testing {
    use super::*;

    pub struct Temp {
        _dir: tempfile::TempDir,
        pub ctx: Ctx,
    }

    impl Temp {
        pub fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let home = PathBuf::from(placed(dir.path()).text);
            Self { ctx: Ctx { data: home.join(".twanagent"), home }, _dir: dir }
        }
        pub fn path(&self) -> String {
            crate::slash_path(&self.ctx.home)
        }
        pub fn at(&self, rel: &str) -> String {
            format!("{}/{rel}", self.path())
        }
        pub fn run(&self, op: &str, request: Value) -> super::super::wire::Reply {
            super::super::dispatch(&self.ctx, op, request)
        }
        pub fn ok(&self, op: &str, request: Value) -> super::super::wire::Reply {
            let reply = self.run(op, request);
            assert!(reply.ok, "{op}: {}", reply.error);
            reply
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::Temp;
    use super::*;

    #[test]
    fn projects_are_created_and_listed() {
        let t = Temp::new();
        assert_eq!(t.ok("project.home", json!({})).text, t.path());
        let made = t.ok("project.create", json!({"path": t.at("projects/my app")})).text;
        assert_eq!(made, t.at("projects/my app"));
        t.ok("project.create", json!({"path": t.at("projects/.hidden")}));
        assert_eq!(t.ok("project.list", json!({})).text, format!("{made}\n"));
        assert_eq!(t.ok("project.browse", json!({"path": t.at("projects")})).data["folders"], json!(["my app"]));
        assert!(!t.run("project.create", json!({"path": "relative"})).ok);
        assert!(!t.run("project.create", json!({"path": t.at("a/../b")})).ok);
    }

    #[test]
    fn files_round_trip() {
        let t = Temp::new();
        let root = t.ok("project.create", json!({"path": t.at("app")})).text;
        t.ok("fs.write", json!({"root": root, "path": "src/a b.ts", "contents": "one\r\ntwo\r\n"}));
        t.ok("fs.write", json!({"root": root, "path": "node_modules/x.js", "contents": "two"}));
        assert_eq!(t.ok("fs.read", json!({"root": root, "path": "src/a b.ts"})).text, "one\r\ntwo\r\n");
        assert_eq!(t.ok("fs.list", json!({"root": root})).text, "node_modules/\nsrc/");
        assert_eq!(t.ok("fs.list", json!({"root": root, "path": "nope"})).text, "");
        assert_eq!(t.ok("fs.tree", json!({"root": root})).text, "d\tsrc\nf\tsrc/a b.ts\n");
        assert!(t.ok("fs.grep", json!({"root": root, "pattern": "TWO", "glob": "*.ts"})).text.starts_with("src/a b.ts:2:"));
        assert_eq!(t.ok("fs.glob", json!({"root": root, "path": "src", "pattern": "*.ts"})).text, "a b.ts");
        t.ok("fs.mkdir", json!({"root": root, "path": "lib"}));
        assert!(!t.run("fs.mkdir", json!({"root": root, "path": "lib"})).ok);
        t.ok("fs.move", json!({"root": root, "path": "src/a b.ts", "to": "lib/c.ts"}));
        t.ok("fs.move", json!({"root": root, "path": "lib/c.ts", "to": "lib/C.ts"}));
        assert_eq!(t.ok("fs.list", json!({"root": root, "path": "lib"})).text, "C.ts");
        assert!(!t.run("fs.delete", json!({"root": root, "paths": ["lib", "missing"]})).ok);
        t.ok("fs.delete", json!({"root": root, "paths": ["lib", "lib/C.ts"]}));
        assert_eq!(t.run("fs.read", json!({"root": root, "path": "lib/C.ts"})).code, "not_found");
    }

    #[test]
    fn files_stay_inside_the_project() {
        let t = Temp::new();
        let root = t.ok("project.create", json!({"path": t.at("app")})).text;
        fs::write(t.at("secret"), "x").unwrap();
        for path in ["../secret", r"..\secret", "/etc/hosts", "C:/Windows/win.ini", "a:stream", "nul"] {
            assert!(!t.run("fs.read", json!({"root": root, "path": path})).ok, "{path}");
            assert!(!t.run("fs.write", json!({"root": root, "path": path, "contents": "y"})).ok, "{path}");
        }
        assert!(!t.run("fs.delete", json!({"root": root, "paths": [""]})).ok);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(t.at("secret"), format!("{root}/link")).unwrap();
            std::os::unix::fs::symlink(t.path(), format!("{root}/up")).unwrap();
            assert!(!t.run("fs.read", json!({"root": root, "path": "link"})).ok);
            assert!(!t.run("fs.write", json!({"root": root, "path": "up/new", "contents": "y"})).ok);
        }
    }

    #[test]
    fn seeding_swaps_in_only_when_finished() {
        let t = Temp::new();
        let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s);
        fs::create_dir_all(t.at("projects/app")).unwrap();
        fs::write(t.at("projects/app/old"), "old").unwrap();
        let id = t.ok("seed.begin", json!({"name": "app"})).text;
        assert!(!t.run("seed.put", json!({"name": "app", "id": id, "files": [{"path": "../x", "data": ""}]})).ok);
        t.ok("seed.abort", json!({"name": "app", "id": id}));
        assert!(Path::new(&t.at("projects/app/old")).exists());

        let id = t.ok("seed.begin", json!({"name": "app"})).text;
        t.ok("seed.put", json!({"name": "app", "id": id, "files": [{"path": "src/a", "data": b64("he")}]}));
        t.ok("seed.put", json!({"name": "app", "id": id, "files": [{"path": "src/a", "data": b64("llo"), "append": true}]}));
        assert_eq!(t.ok("seed.finish", json!({"name": "app", "id": id})).text, t.at("projects/app"));
        assert_eq!(fs::read_to_string(t.at("projects/app/src/a")).unwrap(), "hello");
        assert_eq!(fs::read_dir(t.at("projects")).unwrap().count(), 1);
        assert!(!t.run("seed.begin", json!({"name": "../x"})).ok);
    }
}
