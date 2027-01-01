//! Projects on a Windows host. Every operation is a ctl op on the installed server.
//! A stored `C:/…` path is what sends a call here instead of to a POSIX script.

use std::io::Read;
use std::path::Path;

use base64::Engine;
use serde_json::{json, Value};
use twanagent_service::ctl::wire::{self, Reply};
use twanagent_service::winpath;

use super::config::Machine;
use super::platform::{self, Platform};
use super::ssh::{ExecResult, Pool, SshSession};
use super::windows;
use crate::error::{Error, Result};

const FILE_TIMEOUT: u64 = 60;
const SEED_CHUNK: usize = 6 * 1024 * 1024;

pub struct Host<'a> {
    session: &'a dyn SshSession,
    platform: Platform,
}

impl<'a> Host<'a> {
    pub fn new(session: &'a dyn SshSession, platform: Platform) -> Self {
        Self { session, platform }
    }

    /// For a call that already holds a Windows path.
    pub fn on(session: &'a dyn SshSession) -> Result<Self> {
        let platform = platform::detect(session)?;
        if !platform.is_windows() {
            return Err(Error::Other("a Windows path such as C:/projects/app only works on a Windows machine".into()));
        }
        Ok(Self::new(session, platform))
    }

    fn ctl(&self, op: &str, request: Value, timeout: u64) -> Result<Reply> {
        windows::ctl(self.session, self.platform, op, request, timeout)
    }

    fn text(&self, op: &str, request: Value, timeout: u64) -> Result<String> {
        self.ctl(op, request, timeout).map(|reply| reply.text)
    }

    pub fn home(&self) -> Result<String> {
        Ok(winpath::project(&self.text("project.home", json!({}), 20)?)?)
    }

    pub fn projects(&self) -> Result<Vec<String>> {
        Ok(parse_projects(&self.text("project.list", json!({}), 20)?))
    }

    /// Returns the path as the host spells it.
    pub fn create(&self, path: &str) -> Result<String> {
        let path = winpath::project(path)?;
        Ok(winpath::project(&self.text("project.create", json!({"path": path}), 30)?)?)
    }

    pub fn clone_repo(&self, url: &str, path: &str) -> Result<String> {
        let path = winpath::project(path)?;
        let made = self.text("git.clone", json!({"url": url, "path": path, "timeout": 600}), 630)?;
        Ok(winpath::project(&made)?)
    }

    pub fn git_version(&self) -> Result<String> {
        self.text("git.version", json!({}), 20)
    }

    pub fn git(&self, root: &str, args: &[&str], timeout: u64) -> Result<ExecResult> {
        super::git::git_command(args)?;
        let root = winpath::project(root)?;
        ran(self.ctl("git.run", json!({"root": root, "args": args, "timeout": timeout}), timeout + 15)?)
    }

    pub fn exec(&self, root: &str, command: &str, timeout: u64) -> Result<ExecResult> {
        let root = winpath::project(root)?;
        if command.trim().is_empty() {
            return Err(Error::Other("command is empty".into()));
        }
        ran(self.ctl("exec.run", json!({"root": root, "command": command, "timeout": timeout}), timeout + 15)?)
    }

    /// Whether a GitHub token is saved. `Some` saves one first, or removes it when empty.
    pub fn github_token(&self, change: Option<&str>) -> Result<bool> {
        let reply = match change.map(str::trim) {
            None => self.ctl("github.status", json!({}), 20)?,
            Some("") => self.ctl("github.clear", json!({}), 20)?,
            Some(token) => self.ctl("github.set", json!({"token": token}), 20)?,
        };
        Ok(reply.data["set"].as_bool().unwrap_or(false))
    }

    pub fn cli_probe(&self) -> Result<String> {
        self.text("cli.probe", json!({}), 30)
    }

    pub fn capabilities(&self) -> Result<String> {
        Ok(self.ctl("caps.read", json!({}), 30)?.data.to_string())
    }

    pub fn write_capabilities(&self, bundle: Value) -> Result<()> {
        self.ctl("caps.write", bundle, 90).map(|_| ())
    }

    fn file(&self, op: &str, root: &str, mut request: Value) -> Result<String> {
        request["root"] = json!(winpath::project(root)?);
        self.text(op, request, FILE_TIMEOUT)
    }

    pub fn read(&self, root: &str, rel: &str) -> Result<String> {
        self.file("fs.read", root, json!({"path": winpath::relative(rel)?}))
    }

    pub fn write(&self, root: &str, rel: &str, contents: &str) -> Result<()> {
        self.file("fs.write", root, json!({"path": inner(rel)?, "contents": contents})).map(|_| ())
    }

    pub fn grep(&self, root: &str, pattern: &str, rel: &str, glob: &str) -> Result<String> {
        self.file("fs.grep", root, json!({"pattern": pattern, "path": winpath::relative(rel)?, "glob": glob}))
    }

    pub fn glob(&self, root: &str, pattern: &str, rel: &str) -> Result<String> {
        self.file("fs.glob", root, json!({"pattern": pattern, "path": winpath::relative(rel)?}))
    }

    pub fn list(&self, root: &str, rel: &str) -> Result<Vec<(String, bool)>> {
        let rel = winpath::relative(rel)?;
        let text = self.file("fs.list", root, json!({"path": rel}))?;
        Ok(contained(super::files::parse_remote_list(&text, &rel)))
    }

    pub fn tree(&self, root: &str) -> Result<Vec<(String, bool)>> {
        Ok(contained(super::files::parse_remote_tree(&self.file("fs.tree", root, json!({}))?)))
    }

    pub fn mkdir(&self, root: &str, parent: &str, name: &str) -> Result<String> {
        let rel = child(&winpath::relative(parent)?, name)?;
        self.file("fs.mkdir", root, json!({"path": rel}))?;
        Ok(rel)
    }

    pub fn rename(&self, root: &str, rel: &str, name: &str) -> Result<String> {
        let from = inner(rel)?;
        let parent = from.rsplit_once('/').map_or("", |(dir, _)| dir);
        let to = child(parent, name)?;
        self.move_path(root, &from, &to)
    }

    pub fn move_path(&self, root: &str, from: &str, to: &str) -> Result<String> {
        let (from, to) = (inner(from)?, inner(to)?);
        if from == to {
            return Ok(to);
        }
        if to.to_lowercase().starts_with(&format!("{}/", from.to_lowercase())) {
            return Err(Error::Other("cannot move a folder into itself".into()));
        }
        self.file("fs.move", root, json!({"path": from, "to": to}))?;
        Ok(to)
    }

    pub fn delete(&self, root: &str, rels: &[String]) -> Result<()> {
        let paths = rels.iter().map(|rel| inner(rel)).collect::<Result<Vec<_>>>()?;
        self.file("fs.delete", root, json!({"paths": paths})).map(|_| ())
    }

    /// Copy a local project to `~/projects/<name>`. Returns the path on the host.
    pub fn seed(&self, local: &Path, name: &str) -> Result<String> {
        winpath::check_name(name)?;
        let files = seed_files(local)?;
        let id = self.text("seed.begin", json!({"name": name}), 30)?;
        let copied = (|| {
            let mut batch = Vec::new();
            let mut size = 0usize;
            let send = |batch: &mut Vec<Value>| -> Result<()> {
                if !batch.is_empty() {
                    let files = std::mem::take(batch);
                    self.ctl("seed.put", json!({"name": name, "id": id, "files": files}), 300)?;
                }
                Ok(())
            };
            for rel in &files {
                let mut file = std::fs::File::open(local.join(rel))?;
                let mut append = false;
                loop {
                    let mut bytes = Vec::new();
                    (&mut file).take(SEED_CHUNK as u64).read_to_end(&mut bytes)?;
                    if append && bytes.is_empty() {
                        break;
                    }
                    if size + bytes.len() > SEED_CHUNK {
                        send(&mut batch)?;
                        size = 0;
                    }
                    size += bytes.len() + rel.len() + 40;
                    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    batch.push(json!({"path": rel, "data": data, "append": append}));
                    if bytes.len() < SEED_CHUNK {
                        break;
                    }
                    append = true;
                }
            }
            send(&mut batch)?;
            let made = self.text("seed.finish", json!({"name": name, "id": id}), 120)?;
            Ok(winpath::project(&made)?)
        })();
        if copied.is_err() {
            let _ = self.ctl("seed.abort", json!({"name": name, "id": id}), 60);
        }
        copied
    }
}

/// Borrow the pooled session for one call.
pub fn with<T>(pool: &Pool, machine: &Machine, secret: Option<&str>, work: impl FnOnce(&Host) -> Result<T>) -> Result<T> {
    let session = pool.session(machine, secret)?;
    work(&Host::on(session.as_ref())?)
}

fn seed_files(local: &Path) -> Result<Vec<String>> {
    let files = super::seed::copyable_files(local)?;
    let mut seen = std::collections::HashSet::new();
    for rel in &files {
        if winpath::relative(rel).ok().as_deref() != Some(rel.as_str()) {
            return Err(Error::Other(format!("\"{rel}\" cannot be stored on Windows. Rename or ignore it first.")));
        }
        if !seen.insert(rel.to_lowercase()) {
            return Err(Error::Other(format!("\"{rel}\" differs from another file only by case, which Windows does not allow.")));
        }
    }
    Ok(files)
}

fn inner(rel: &str) -> Result<String> {
    let rel = winpath::relative(rel)?;
    if rel.is_empty() {
        return Err(Error::Other("cannot change the workspace root".into()));
    }
    Ok(rel)
}

fn child(parent: &str, name: &str) -> Result<String> {
    let name = name.trim();
    winpath::check_name(name)?;
    Ok(if parent.is_empty() { name.to_string() } else { format!("{parent}/{name}") })
}

/// Drop any listed path that could point outside a local folder.
fn contained(rows: Vec<(String, bool)>) -> Vec<(String, bool)> {
    rows.into_iter()
        .filter(|(path, _)| !path.is_empty() && winpath::local_child(Path::new(""), path).is_ok())
        .collect()
}

pub fn parse_projects(text: &str) -> Vec<String> {
    let mut rows: Vec<String> = Vec::new();
    for path in text.lines().filter_map(|line| winpath::project(line).ok()) {
        if !rows.iter().any(|row| winpath::same(row, &path)) {
            rows.push(path);
        }
    }
    rows.sort_by_key(|row| row.to_lowercase());
    rows
}

fn ran(reply: Reply) -> Result<ExecResult> {
    let field = |key: &str| reply.data[key].as_str().unwrap_or("").to_string();
    let stdout = field("stdout");
    Ok(ExecResult {
        stdout_bytes: stdout.clone().into_bytes(),
        stdout,
        stderr: field("stderr"),
        exit_code: reply.data["exit_code"].as_i64().map(|code| code as i32),
        timed_out: reply.data["timed_out"].as_bool().unwrap_or(false),
    })
}

/// An interactive PowerShell in the project. The path travels as base64 inside an
/// encoded command, so neither cmd.exe nor PowerShell reads any of it as syntax.
pub fn terminal_command(root: &str) -> Result<String> {
    let root = winpath::project(root)?.replace('/', "\\");
    let packed = base64::engine::general_purpose::STANDARD.encode(root);
    let script = format!(
        "$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{packed}'));\
         [void][IO.Directory]::CreateDirectory($p);Set-Location -LiteralPath $p"
    );
    let command = format!("powershell -NoLogo -NoExit -EncodedCommand {}", wire::encode_powershell(&script));
    if command.len() > 8000 {
        return Err(Error::Other("the project path is too long to open a terminal".into()));
    }
    Ok(command)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::remote::platform::testing::FakeHost;
    use crate::remote::platform::Shell;

    /// The real ctl ops, with `C:/` mapped onto a temporary folder.
    fn served(root: &Path) -> FakeHost {
        let real = real(root);
        FakeHost::windows("SSH-2.0-OpenSSH_for_Windows_9.5", Shell::Cmd, move |command, stdin| {
            let Some((_, op)) = command.split_once(" ctl ") else { return (1, vec![]) };
            let mut request = wire::read_request(&mut &stdin[..]).unwrap();
            let key = if op == "project.create" { "path" } else { "root" };
            if let Some(path) = request.get(key).and_then(Value::as_str) {
                request[key] = json!(path.replacen("C:/", &format!("{real}/"), 1));
            }
            let home = Path::new(&real).join("home");
            let mut reply = twanagent_service::ctl::answer(&home.join(".twanagent"), &home, op, request);
            reply.text = reply.text.replace(&real, "C:");
            (i32::from(!reply.ok), wire::encode_reply(&reply).unwrap())
        })
    }

    fn real(root: &Path) -> String {
        std::fs::create_dir_all(root.join("home")).unwrap();
        root.canonicalize().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn a_project_works_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let fake = served(dir.path());
        let host = Host::on(&fake).unwrap();
        assert_eq!(host.home().unwrap(), "C:/home");
        let root = host.create(r"c:\home\projects\my app").unwrap();
        assert_eq!(root, "C:/home/projects/my app");
        assert_eq!(host.projects().unwrap(), [root.clone()]);
        host.write(&root, "src/a.txt", "hello").unwrap();
        assert_eq!(host.read(&root, r"src\a.txt").unwrap(), "hello");
        assert_eq!(host.list(&root, "").unwrap(), [("src".to_string(), true)]);
        assert_eq!(host.tree(&root).unwrap().len(), 2);
        assert_eq!(host.rename(&root, "src/a.txt", "b.txt").unwrap(), "src/b.txt");
        assert_eq!(host.mkdir(&root, "", "lib").unwrap(), "lib");
        assert!(host.move_path(&root, "src", "SRC/in").is_err());
        assert!(host.grep(&root, "hello", "", "").unwrap().contains("src/b.txt:1:"));
        assert_eq!(host.glob(&root, "*.txt", "").unwrap(), "src/b.txt");
        assert_eq!(host.exec(&root, "pwd", 10).unwrap().exit_code, Some(0));
        assert!(host.git(&root, &["--version"], 10).unwrap().stdout.contains("git"));
        host.delete(&root, &["src".into()]).unwrap();
        assert!(host.read(&root, "../x").is_err());
        assert!(host.mkdir(&root, "", "con").is_err());
        assert!(fake.commands().iter().all(|command| !command.contains("my app")));
    }

    #[test]
    fn seeding_copies_files() {
        let (dir, local) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::create_dir(local.path().join("src")).unwrap();
        std::fs::write(local.path().join("src/a.bin"), [0u8, 255, 7]).unwrap();
        std::fs::write(local.path().join("empty"), "").unwrap();
        let fake = served(dir.path());
        let host = Host::on(&fake).unwrap();
        assert_eq!(host.seed(local.path(), "app").unwrap(), "C:/home/projects/app");
        assert_eq!(std::fs::read(dir.path().join("home/projects/app/src/a.bin")).unwrap(), [0, 255, 7]);
        std::fs::write(local.path().join("aux.txt"), "").unwrap();
        assert!(host.seed(local.path(), "app").unwrap_err().to_string().contains("aux.txt"));
    }

    #[test]
    fn host_output_cannot_escape() {
        let rows = ["ok/a", "../a", "C:/a", "/a", r"..\a"].map(|p| (p.to_string(), false)).to_vec();
        assert_eq!(contained(rows), [("ok/a".to_string(), false)]);
        assert_eq!(parse_projects("C:/a/B\nc:/a/b\n/srv/x\nC:/\n"), ["C:/a/B"]);
    }

    #[test]
    fn the_terminal_command_carries_no_raw_path() {
        let command = terminal_command("C:/it's & $(x)").unwrap();
        let encoded = command.strip_prefix("powershell -NoLogo -NoExit -EncodedCommand ").unwrap();
        assert!(encoded.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)));
    }
}
