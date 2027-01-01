//! Credentials TwanAgent keeps for agent commands.
//!
//! Names and rules live in `credentials.json`. Values live in the keychain and
//! only ever leave it as environment variables of one command. No call returns a value.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, RwLock};

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

const FILE: &str = "credentials.json";
const MAX_CREDENTIALS: usize = 100;
/// Shorter values would blank out ordinary output.
pub(crate) const MIN_VALUE: usize = 4;
/// The Windows credential store holds 2560 bytes of UTF-16.
const MAX_VALUE: usize = if cfg!(windows) { 1200 } else { 16_000 };

/// Variables that change how the shell itself runs.
const RESERVED: &[&str] = &[
    "PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "IFS", "ENV", "BASH_ENV", "PS1", "PS4", "TERM",
    "TMPDIR", "SCRATCH", "SHELLOPTS", "BASHOPTS", "NODE_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "PERL5OPT",
    "RUBYOPT", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS", "COMSPEC", "PATHEXT", "SYSTEMROOT",
    "USERPROFILE", "PROMPT_COMMAND", "ZDOTDIR", "EDITOR", "VISUAL", "PAGER", "GIT_PAGER", "GIT_CONFIG_PARAMETERS",
];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Credential {
    pub id: String,
    /// The environment variable commands read it from.
    pub name: String,
    pub note: String,
    /// Folder this is limited to. Empty means every project.
    pub project: String,
    /// `ask` before each use, or `always` allow.
    pub access: String,
    pub created_at: i64,
    pub used_at: i64,
}

impl Credential {
    pub fn asks(&self) -> bool {
        self.access != "always"
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Draft {
    pub id: String,
    pub name: String,
    pub note: String,
    pub project: String,
    pub access: String,
    /// Empty keeps the saved value.
    pub value: String,
}

trait Vault {
    fn set(&self, id: &str, value: &str) -> Result<()>;
    fn delete(&self, id: &str) -> Result<()>;
}

struct Keychain;

impl Vault for Keychain {
    fn set(&self, id: &str, value: &str) -> Result<()> {
        crate::secrets::set_credential(id, value)
    }
    fn delete(&self, id: &str) -> Result<()> {
        crate::secrets::delete_credential(id)
    }
}

fn err(text: impl Into<String>) -> Error {
    Error::Other(text.into())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn file_lock() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    lock(&LOCK)
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `npm token` becomes `NPM_TOKEN`.
pub(crate) fn clean_name(raw: &str) -> Result<String> {
    let name: String = raw
        .trim()
        .trim_start_matches('$')
        .chars()
        .map(|c| if matches!(c, ' ' | '-' | '.') { '_' } else { c.to_ascii_uppercase() })
        .collect();
    let valid = !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
    if !valid {
        return Err(err("Use a name like NPM_TOKEN: letters, digits, and underscores, starting with a letter."));
    }
    if RESERVED.contains(&name.as_str()) || ["LD_", "DYLD_", "BASH_FUNC_", "GIT_CONFIG_"].iter().any(|p| name.starts_with(p)) {
        return Err(err(format!("{name} controls how commands run and can't hold a credential.")));
    }
    Ok(name)
}

fn clean_value(raw: &str) -> Result<String> {
    let value = raw.trim().replace("\r\n", "\n");
    if value.chars().count() < MIN_VALUE {
        return Err(err(format!("The value needs at least {MIN_VALUE} characters.")));
    }
    if value.len() > MAX_VALUE {
        return Err(err("That value is too long to store."));
    }
    if value.contains('\0') {
        return Err(err("That value has characters a command can't receive."));
    }
    Ok(value)
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn path_text(path: &Path) -> String {
    crate::workspace::paths::path_string(&canonical(path))
}

/// The main checkout behind a linked worktree, so both share credentials.
fn main_checkout(root: &Path) -> PathBuf {
    let root = canonical(root);
    let linked = || -> Option<PathBuf> {
        let text = std::fs::read_to_string(root.join(".git")).ok()?;
        let admin = canonical(&root.join(text.trim().strip_prefix("gitdir:")?.trim()));
        let trees = admin.parent()?;
        let common = trees.parent()?;
        if trees.file_name()? != "worktrees" || common.file_name()? != ".git" {
            return None;
        }
        // The repository has to name this folder back.
        let back = std::fs::read_to_string(admin.join("gitdir")).ok()?;
        let back = canonical(admin.join(back.trim()).parent()?);
        (back == root).then(|| common.parent().map(Path::to_path_buf))?
    };
    linked().unwrap_or(root)
}

/// How a project is recorded on a credential.
pub(crate) fn project_scope(root: &Path) -> String {
    path_text(&main_checkout(root))
}

fn read(dir: &Path) -> Result<Vec<Credential>> {
    match std::fs::read(dir.join(FILE)) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

fn write(dir: &Path, rows: &mut [Credential]) -> Result<()> {
    rows.sort_by(|a, b| (&a.name, &a.project).cmp(&(&b.name, &b.project)));
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, serde_json::to_vec_pretty(rows)?)?;
    std::fs::rename(&tmp, dir.join(FILE))?;
    Ok(())
}

pub(crate) fn list(dir: &Path) -> Result<Vec<Credential>> {
    let _guard = file_lock();
    read(dir)
}

/// What commands in `root` may use. A project's own credential hides a shared one of the same name.
pub(crate) fn available(dir: &Path, root: &Path) -> Vec<Credential> {
    let rows = list(dir).unwrap_or_default();
    if rows.is_empty() {
        return rows;
    }
    let here = project_scope(root);
    let mut out: Vec<Credential> = rows.iter().filter(|row| row.project == here).cloned().collect();
    for row in rows {
        if row.project.is_empty() && !out.iter().any(|own| own.name == row.name) {
            out.push(row);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

pub(crate) fn save(dir: &Path, draft: Draft) -> Result<Credential> {
    save_in(dir, &Keychain, draft)
}

fn save_in(dir: &Path, vault: &dyn Vault, draft: Draft) -> Result<Credential> {
    let name = clean_name(&draft.name)?;
    let project = if draft.project.trim().is_empty() { String::new() } else { project_scope(Path::new(draft.project.trim())) };
    let value = if draft.value.trim().is_empty() { None } else { Some(clean_value(&draft.value)?) };
    let _guard = file_lock();
    let mut rows = read(dir)?;
    if rows.iter().any(|row| row.id != draft.id && row.name == name && row.project == project) {
        return Err(Error::Conflict(format!("{name} is already saved for {}.", if project.is_empty() { "all projects" } else { "this project" })));
    }
    let mut row = if draft.id.is_empty() {
        if value.is_none() {
            return Err(err("Enter the value to save."));
        }
        if rows.len() >= MAX_CREDENTIALS {
            return Err(err("Too many credentials are saved. Delete one first."));
        }
        Credential { id: uuid::Uuid::new_v4().simple().to_string(), created_at: now(), ..Credential::default() }
    } else {
        rows.iter().find(|row| row.id == draft.id).cloned().ok_or_else(|| Error::NotFound("That credential no longer exists.".into()))?
    };
    if let Some(value) = &value {
        vault.set(&row.id, value)?;
    }
    row.name = name;
    row.note = draft.note.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(200).collect();
    row.project = project;
    row.access = if draft.access == "always" { "always".into() } else { "ask".into() };
    rows.retain(|other| other.id != row.id);
    rows.push(row.clone());
    if let Err(e) = write(dir, &mut rows) {
        if draft.id.is_empty() {
            let _ = vault.delete(&row.id);
        }
        return Err(e);
    }
    forget_grants(&row.id);
    Ok(row)
}

pub(crate) fn remove(dir: &Path, id: &str) -> Result<()> {
    remove_in(dir, &Keychain, id)
}

fn remove_in(dir: &Path, vault: &dyn Vault, id: &str) -> Result<()> {
    let _guard = file_lock();
    let mut rows = read(dir)?;
    if !rows.iter().any(|row| row.id == id) {
        return Ok(());
    }
    vault.delete(id)?;
    rows.retain(|row| row.id != id);
    forget_grants(id);
    write(dir, &mut rows)
}

pub(crate) fn reveal_for_command(dir: &Path, row: &Credential) -> Result<String> {
    let value = crate::secrets::get_credential(&row.id)?
        .ok_or_else(|| err(format!("the saved value of {} is missing. Call request_credential with replace set to true.", row.name)))?;
    {
        let _guard = file_lock();
        if let Ok(mut rows) = read(dir) {
            if let Some(saved) = rows.iter_mut().find(|saved| saved.id == row.id) {
                saved.used_at = now();
                let _ = write(dir, &mut rows);
            }
        }
    }
    remember_secret(&row.name, &value);
    Ok(value)
}

// ---------- Session state ----------

#[derive(Default)]
struct Session {
    /// (chat, credential id) the user allowed until the app quits.
    grants: Vec<(String, String)>,
    /// (chat, name) -> value for one command.
    once: HashMap<(String, String), String>,
}

fn session() -> MutexGuard<'static, Session> {
    static SESSION: OnceLock<Mutex<Session>> = OnceLock::new();
    lock(SESSION.get_or_init(Default::default))
}

pub(crate) fn grant(chat: &str, id: &str) {
    let key = (chat.to_string(), id.to_string());
    let mut s = session();
    if !s.grants.contains(&key) {
        s.grants.push(key);
    }
}

pub(crate) fn granted(chat: &str, id: &str) -> bool {
    session().grants.iter().any(|(c, i)| c == chat && i == id)
}

fn forget_grants(id: &str) {
    session().grants.retain(|(_, i)| i != id);
}

pub(crate) fn hold_once(chat: &str, name: &str, value: &str) -> Result<()> {
    let value = clean_value(value)?;
    session().once.insert((chat.into(), name.into()), value);
    Ok(())
}

pub(crate) fn once_names(chat: &str) -> Vec<String> {
    let mut names: Vec<String> = session().once.keys().filter(|(c, _)| c == chat).map(|(_, n)| n.clone()).collect();
    names.sort();
    names
}

pub(crate) fn take_once(chat: &str, name: &str) -> Option<String> {
    let value = session().once.remove(&(chat.to_string(), name.to_string()))?;
    remember_secret(name, &value);
    Some(value)
}

// ---------- Use in commands ----------

/// Whether `command` reads the variable `name`.
pub(crate) fn mentions(command: &str, name: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let whole = |rest: &str| rest.strip_prefix(name).is_some_and(|after| !after.starts_with(word));
    command.match_indices('$').any(|(at, _)| {
        let rest = &command[at + 1..];
        whole(rest) || rest.strip_prefix('{').is_some_and(whole) || rest.strip_prefix("env:").is_some_and(whole)
    }) || command.contains(&format!("%{name}%"))
}

/// Names a command asks for, listed or referenced.
pub(crate) fn wanted(command: &str, listed: &[String], known: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for raw in listed.iter().filter(|raw| !raw.trim().is_empty()) {
        let name = clean_name(raw)?;
        if !known.contains(&name) {
            let have = if known.is_empty() { "None are saved.".to_string() } else { format!("Available: {}.", known.join(", ")) };
            return Err(err(format!("no credential named {name}. {have} Call request_credential to ask the user for it.")));
        }
        if !out.contains(&name) {
            out.push(name);
        }
    }
    for name in known {
        if !out.contains(name) && mentions(command, name) {
            out.push(name.clone());
        }
    }
    Ok(out)
}

// ---------- Redaction ----------

#[derive(Clone, Default)]
pub(crate) struct Redactor {
    /// Longest first, so a whole value wins over one of its lines.
    pairs: Vec<(String, String)>,
}

fn percent(value: &str) -> String {
    value
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

impl Redactor {
    pub fn add(&mut self, name: &str, value: &str) {
        use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
        let mask = format!("[{name} hidden]");
        let json = serde_json::to_string(value).unwrap_or_default();
        let mut forms = vec![
            value.to_string(),
            json.trim_matches('"').to_string(),
            percent(value),
            percent(value).replace("%20", "+"),
            STANDARD.encode(value),
            STANDARD_NO_PAD.encode(value),
            URL_SAFE_NO_PAD.encode(value),
            hex::encode(value),
        ];
        if value.contains('\n') {
            forms.push(value.replace('\n', "\r\n"));
            forms.extend(value.lines().map(str::trim).filter(|l| l.len() >= 12 && !l.starts_with("-----")).map(String::from));
        }
        for form in forms {
            if form.len() >= MIN_VALUE && !self.pairs.iter().any(|(f, _)| *f == form) {
                self.pairs.push((form, mask.clone()));
            }
        }
        self.pairs.sort_by_key(|(form, _)| std::cmp::Reverse(form.len()));
    }

    pub fn is_empty(&self) -> bool {
        self.pairs.is_empty()
    }

    pub fn apply(&self, text: &str) -> String {
        let mut out = text.to_string();
        for (form, mask) in &self.pairs {
            if out.contains(form.as_str()) {
                out = out.replace(form.as_str(), mask);
            }
        }
        out
    }

    pub fn apply_bytes(&self, bytes: &mut Vec<u8>) {
        if self.is_empty() || bytes.is_empty() {
            return;
        }
        let text = String::from_utf8_lossy(bytes);
        let clean = self.apply(&text);
        if clean != text {
            *bytes = clean.into_bytes();
        }
    }

    /// Bytes at the end that may be the start of a value.
    fn held(&self, text: &str) -> usize {
        let mut most = 0;
        for (form, _) in &self.pairs {
            let limit = (form.len() - 1).min(text.len());
            if let Some(n) = (most + 1..=limit).rev().find(|&n| form.is_char_boundary(n) && text.ends_with(&form[..n])) {
                most = n;
            }
        }
        most
    }
}

/// Redacts output that arrives in pieces, where a value can straddle two.
#[derive(Default)]
pub(crate) struct StreamRedactor {
    pending: String,
}

impl StreamRedactor {
    pub fn push(&mut self, redactor: &Redactor, chunk: &str) -> String {
        if redactor.is_empty() {
            return chunk.to_string();
        }
        self.pending.push_str(chunk);
        let clean = redactor.apply(&self.pending);
        let cut = clean.len() - redactor.held(&clean);
        self.pending = clean[cut..].to_string();
        clean[..cut].to_string()
    }

    pub fn finish(&mut self, redactor: &Redactor) -> String {
        redactor.apply(&std::mem::take(&mut self.pending))
    }
}

/// Every value handed to a command since launch, so one written to a file stays hidden when read back.
fn seen() -> &'static RwLock<Redactor> {
    static SEEN: OnceLock<RwLock<Redactor>> = OnceLock::new();
    SEEN.get_or_init(Default::default)
}

fn remember_secret(name: &str, value: &str) {
    seen().write().unwrap_or_else(|e| e.into_inner()).add(name, value);
}

pub(crate) fn seen_redactor() -> Redactor {
    seen().read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn redact_seen(text: String) -> String {
    let redactor = seen().read().unwrap_or_else(|e| e.into_inner());
    if redactor.is_empty() {
        text
    } else {
        redactor.apply(&text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Memory(RefCell<HashMap<String, String>>);
    impl Vault for Memory {
        fn set(&self, id: &str, value: &str) -> Result<()> {
            self.0.borrow_mut().insert(id.into(), value.into());
            Ok(())
        }
        fn delete(&self, id: &str) -> Result<()> {
            self.0.borrow_mut().remove(id);
            Ok(())
        }
    }

    fn draft(name: &str, project: &str, value: &str) -> Draft {
        Draft { name: name.into(), project: project.into(), value: value.into(), ..Draft::default() }
    }

    #[test]
    fn names_become_variables_and_shell_controls_are_refused() {
        assert_eq!(clean_name(" npm-token ").unwrap(), "NPM_TOKEN");
        assert_eq!(clean_name("$gh_token").unwrap(), "GH_TOKEN");
        for bad in ["", "1ABC", "A=B", "PATH", "ld_preload", "DYLD_INSERT_LIBRARIES", "A;rm"] {
            assert!(clean_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn values_stay_out_of_the_index_and_survive_edits() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Memory::default();
        let row = save_in(dir.path(), &vault, draft("API_KEY", "", "hunter2-secret")).unwrap();
        assert!(row.asks());
        assert!(!std::fs::read_to_string(dir.path().join(FILE)).unwrap().contains("hunter2"));
        assert!(save_in(dir.path(), &vault, draft("api_key", "", "another")).is_err());
        assert!(save_in(dir.path(), &vault, draft("OTHER", "", "")).is_err());
        grant("chat", &row.id);
        let edited = save_in(dir.path(), &vault, Draft { id: row.id.clone(), access: "always".into(), ..draft("API_KEY", "", "") }).unwrap();
        assert!(!edited.asks());
        assert!(!granted("chat", &row.id));
        assert_eq!(vault.0.borrow()[&row.id], "hunter2-secret");
        remove_in(dir.path(), &vault, &row.id).unwrap();
        assert!(list(dir.path()).unwrap().is_empty());
        assert!(vault.0.borrow().is_empty());
    }

    #[test]
    fn a_project_credential_wins_and_reaches_its_worktrees() {
        let dir = tempfile::tempdir().unwrap();
        let (main, tree, other) = (dir.path().join("main"), dir.path().join("tree"), dir.path().join("other"));
        let admin = main.join(".git/worktrees/tree");
        for path in [&admin, &tree, &other] {
            std::fs::create_dir_all(path).unwrap();
        }
        std::fs::write(tree.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        std::fs::write(other.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        std::fs::write(admin.join("gitdir"), format!("{}\n", tree.join(".git").display())).unwrap();
        let vault = Memory::default();
        let shared = save_in(dir.path(), &vault, draft("TOKEN", "", "shared-value")).unwrap();
        let own = save_in(dir.path(), &vault, draft("TOKEN", main.to_str().unwrap(), "own-value")).unwrap();
        assert_eq!(available(dir.path(), &main), vec![own.clone()]);
        assert_eq!(available(dir.path(), &tree), vec![own]);
        assert_eq!(available(dir.path(), &other), vec![shared]);
    }

    #[test]
    fn commands_pick_credentials_by_list_or_reference() {
        let known = vec!["TOKEN".to_string(), "NPM_TOKEN".to_string()];
        assert_eq!(wanted("curl -H \"x: ${TOKEN}\"", &[], &known).unwrap(), ["TOKEN"]);
        assert!(wanted("echo $TOKEN_FILE TOKEN", &[], &known).unwrap().is_empty());
        assert_eq!(wanted("npm publish", &["npm_token".into()], &known).unwrap(), ["NPM_TOKEN"]);
        assert!(wanted("ls", &["MISSING".into()], &known).unwrap_err().to_string().contains("request_credential"));
    }

    #[test]
    fn redaction_covers_encodings_and_split_chunks() {
        let mut r = Redactor::default();
        r.add("KEY", "s3cr3t/value");
        let encoded = base64::engine::general_purpose::STANDARD.encode("s3cr3t/value");
        assert_eq!(r.apply(&format!("a s3cr3t/value {encoded} s3cr3t%2Fvalue")), "a [KEY hidden] [KEY hidden] [KEY hidden]");
        let mut stream = StreamRedactor::default();
        let mut out = String::new();
        for piece in ["token=s3c", "r3t/va", "lue done s"] {
            let part = stream.push(&r, piece);
            assert!(!part.contains("s3c"));
            out.push_str(&part);
        }
        out.push_str(&stream.finish(&r));
        assert_eq!(out, "token=[KEY hidden] done s");
    }

    #[test]
    fn one_time_values_are_used_once() {
        hold_once("once-chat", "OTP", "otp-918273").unwrap();
        assert_eq!(once_names("once-chat"), ["OTP"]);
        assert!(take_once("other-chat", "OTP").is_none());
        assert_eq!(take_once("once-chat", "OTP").unwrap(), "otp-918273");
        assert!(take_once("once-chat", "OTP").is_none());
        assert_eq!(redact_seen("code otp-918273".into()), "code [OTP hidden]");
    }
}
