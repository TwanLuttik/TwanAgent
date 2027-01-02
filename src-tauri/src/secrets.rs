#[cfg(any(target_os = "macos", test))]
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

#[cfg(target_os = "macos")]
use security_framework::passwords::get_generic_password;
#[cfg(all(target_os = "macos", any(not(debug_assertions), test)))]
use security_framework::passwords::{delete_generic_password, set_generic_password};
use serde::{Deserialize, Serialize};

use crate::appdb;
use crate::error::{Error, Result};

const RELEASE_SERVICE: &str = "app.twanagent.desktop";
const DEV_SERVICE: &str = "app.twanagent.desktop.dev";
const XAI_ACCOUNT: &str = "xai";
const ANTHROPIC_ACCOUNT: &str = "anthropic";
const MINIMAX_ACCOUNT: &str = "minimax";
const OPENAI_ACCOUNT: &str = "openai";
const DEEPSEEK_ACCOUNT: &str = "deepseek";

/// Provider ids stored in `provider_keys`. The keychain accounts used the same names.
const PROVIDERS: &[&str] = &[
    XAI_ACCOUNT,
    ANTHROPIC_ACCOUNT,
    MINIMAX_ACCOUNT,
    OPENAI_ACCOUNT,
    DEEPSEEK_ACCOUNT,
];

pub fn set_ssh_secret(account: &str, value: &str) -> Result<()> {
    set_ssh_secret_in(account, value, &SystemKeychain)
}

pub fn set_ssh_secret_in(account: &str, value: &str, store: &dyn SshSecretStore) -> Result<()> {
    let account = account.trim();
    if !account.starts_with("ssh-secret:") || account == "ssh-secret:" {
        return Err(Error::Other("invalid SSH secret account".into()));
    }
    let value = value.trim();
    if value.is_empty() {
        return delete_ssh_secret_in(account, store);
    }
    store
        .set(account, value)
        .map_err(|e| Error::Keychain(format!("could not save SSH secret: {e}")))
}

pub fn get_ssh_secret(account: &str) -> Option<String> {
    get_ssh_secret_in(account, &SystemKeychain)
}

pub fn get_ssh_secret_in(account: &str, store: &dyn SshSecretStore) -> Option<String> {
    store
        .get(account.trim())
        .ok()
        .flatten()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn delete_ssh_secret(account: &str) -> Result<()> {
    delete_ssh_secret_in(account, &SystemKeychain)
}

/// The pairing token for one server. The account is the server id, not the token.
pub fn set_agent_token(server_id: &str, token: &str) -> Result<()> {
    let account = agent_token_account(server_id)?;
    let token = token.trim();
    if token.is_empty() {
        return delete_agent_token(server_id);
    }
    SystemKeychain
        .set(&account, token)
        .map_err(|err| Error::Keychain(format!("could not save the pairing token: {err}")))
}

pub fn get_agent_token(server_id: &str) -> Option<String> {
    let account = agent_token_account(server_id).ok()?;
    SystemKeychain
        .get(&account)
        .ok()
        .flatten()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn delete_agent_token(server_id: &str) -> Result<()> {
    let account = agent_token_account(server_id)?;
    SystemKeychain
        .delete(&account)
        .map_err(|err| Error::Keychain(format!("could not delete the pairing token: {err}")))
}

/// A secret the keychain accepted must not also stay in sqlite. `None` means drop the column.
pub fn secret_plaintext<'a>(keychain_saved: bool, value: &'a str) -> Option<&'a str> {
    let value = value.trim();
    if keychain_saved || value.is_empty() {
        None
    } else {
        Some(value)
    }
}

fn agent_token_account(server_id: &str) -> Result<String> {
    let server_id = server_id.trim();
    if server_id.is_empty()
        || server_id
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(Error::Other("server id is empty".into()));
    }
    Ok(format!("agent-token:{server_id}"))
}

pub fn delete_ssh_secret_in(account: &str, store: &dyn SshSecretStore) -> Result<()> {
    let account = account.trim();
    if !account.starts_with("ssh-secret:") {
        return Err(Error::Other("invalid SSH secret account".into()));
    }
    store
        .delete(account)
        .map_err(|e| Error::Keychain(format!("could not delete SSH secret: {e}")))
}

pub trait SshSecretStore {
    fn set(&self, account: &str, value: &str) -> std::result::Result<(), String>;
    fn get(&self, account: &str) -> std::result::Result<Option<String>, String>;
    fn delete(&self, account: &str) -> std::result::Result<(), String>;
}

impl SshSecretStore for SystemKeychain {
    fn set(&self, account: &str, value: &str) -> std::result::Result<(), String> {
        write_account(keychain_service(), account, value)
    }

    fn get(&self, account: &str) -> std::result::Result<Option<String>, String> {
        read_account(keychain_service(), account)
    }

    fn delete(&self, account: &str) -> std::result::Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            // Preserve the existing best-effort macOS deletion behavior.
            let _ = remove_account(keychain_service(), account);
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        remove_account(keychain_service(), account)
    }
}

fn keychain_service() -> &'static str {
    if cfg!(debug_assertions) {
        DEV_SERVICE
    } else {
        RELEASE_SERVICE
    }
}

#[derive(Default, Serialize, Deserialize)]
struct SecretFile {
    #[serde(default)]
    xai_key: Option<String>,
}

fn secrets_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("secrets.json")
}

fn load_file(data_dir: &Path) -> Result<SecretFile> {
    let path = secrets_path(data_dir);
    if !path.exists() {
        return Ok(SecretFile::default());
    }
    let data = fs_read(&path)?;
    if data.trim().is_empty() {
        return Ok(SecretFile::default());
    }
    Ok(serde_json::from_str(&data)?)
}

fn fs_read(path: &Path) -> Result<String> {
    Ok(std::fs::read_to_string(path)?)
}

fn save_file(data_dir: &Path, file: &SecretFile) -> Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let path = secrets_path(data_dir);
    let tmp = data_dir.join("secrets.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(file)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    replace_file(&tmp, &path)
}

fn replace_file(tmp: &Path, dest: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        if dest.exists() {
            std::fs::remove_file(dest)?;
        }
    }
    std::fs::rename(tmp, dest)?;
    Ok(())
}

pub struct SystemKeychain;

/// The value of one credential the user keeps for agent commands.
pub(crate) fn set_credential(id: &str, value: &str) -> Result<()> {
    write_account(keychain_service(), &format!("credential:{id}"), value)
        .map_err(|err| Error::Keychain(format!("could not save the credential: {err}")))
}

pub(crate) fn get_credential(id: &str) -> Result<Option<String>> {
    read_account(keychain_service(), &format!("credential:{id}"))
        .map_err(|err| Error::Keychain(format!("could not read the credential: {err}")))
}

pub(crate) fn delete_credential(id: &str) -> Result<()> {
    remove_account(keychain_service(), &format!("credential:{id}"))
        .map_err(|err| Error::Keychain(format!("could not delete the credential: {err}")))
}

const OWNER_ACCOUNT: &str = "owner-identity";

/// The owner identity's private keys. A failed read is an error, never `None`.
pub(crate) fn get_owner_secret() -> Result<Option<String>> {
    // A retry after a refused prompt should ask again.
    #[cfg(target_os = "macos")]
    forget_account(keychain_service(), OWNER_ACCOUNT);
    read_account(keychain_service(), OWNER_ACCOUNT)
        .map_err(|err| Error::Keychain(format!("could not read the owner identity: {err}")))
}

pub(crate) fn set_owner_secret(value: &str) -> Result<()> {
    write_account(keychain_service(), OWNER_ACCOUNT, value)
        .map_err(|err| Error::Keychain(format!("could not save the owner identity: {err}")))
}

/// Write a generic password and read it back. `keyring` can report success while the
/// login keychain never stores the item, so the settings page keeps saying nothing is saved.
fn write_account(service: &str, account: &str, value: &str) -> std::result::Result<(), String> {
    // A dev build is signed again on every run. Writing the login keychain asks
    // for the password, and Allow does not survive the next signature.
    #[cfg(all(target_os = "macos", debug_assertions, not(test)))]
    {
        return write_dev_account(service, account, value);
    }
    #[cfg(not(all(target_os = "macos", debug_assertions, not(test))))]
    {
        #[cfg(target_os = "macos")]
        set_generic_password(service, account, value.as_bytes()).map_err(|err| err.to_string())?;
        #[cfg(windows)]
        windows_entry(service, account)?
            .set_password(value)
            .map_err(|err| err.to_string())?;
        #[cfg(not(any(target_os = "macos", windows)))]
        return unsupported_keychain(service, account, Some(value));
        // The verify read has to see the keychain, not a value remembered from before the write.
        // Only macOS caches keychain reads. Windows reads the credential store directly.
        #[cfg(target_os = "macos")]
        forget_account(service, account);
        #[cfg(any(target_os = "macos", windows))]
        match read_account(service, account)? {
            Some(stored) if stored == value => Ok(()),
            Some(_) => Err("the keychain stored a different value".into()),
            None => Err("the keychain did not keep the key".into()),
        }
    }
}

#[cfg(target_os = "macos")]
fn remove_account(service: &str, account: &str) -> std::result::Result<(), String> {
    #[cfg(all(debug_assertions, not(test)))]
    {
        let _turn = keychain_turn()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        file_store(service, account, None)?;
        forget_account(service, account);
        return Ok(());
    }
    #[cfg(any(not(debug_assertions), test))]
    {
        let removed = match delete_generic_password(service, account) {
            Ok(()) => Ok(()),
            Err(err) if err.code() == -25300 => Ok(()),
            Err(err) => Err(err.to_string()),
        };
        forget_account(service, account);
        removed
    }
}

#[cfg(target_os = "macos")]
fn read_account(service: &str, account: &str) -> std::result::Result<Option<String>, String> {
    if let Some(cached) = recall_account(service, account) {
        return cached;
    }
    // One dialog at a time. Parallel startup reads used to stack a prompt per key.
    let _turn = keychain_turn()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if let Some(cached) = recall_account(service, account) {
        return cached;
    }
    let read = read_account_source(service, account);
    remember_account(service, account, &read);
    read
}

#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn read_account_source(
    service: &str,
    account: &str,
) -> std::result::Result<Option<String>, String> {
    read_dev_account(service, account)
}

#[cfg(all(target_os = "macos", any(not(debug_assertions), test)))]
fn read_account_source(
    service: &str,
    account: &str,
) -> std::result::Result<Option<String>, String> {
    read_account_uncached(service, account)
}

/// Debug builds keep secrets in the app data directory. The login keychain item
/// `app.twanagent.desktop.dev` is only read once, to copy a value that was saved
/// before this, and a missing item is remembered so the password dialog stops.

#[cfg(target_os = "macos")]
fn keychain_turn() -> &'static Mutex<()> {
    static TURN: OnceLock<Mutex<()>> = OnceLock::new();
    TURN.get_or_init(|| Mutex::new(()))
}

#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn write_dev_account(service: &str, account: &str, value: &str) -> std::result::Result<(), String> {
    let _turn = keychain_turn()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    file_store(service, account, Some(value))?;
    forget_account(service, account);
    drop(_turn);
    match read_account(service, account)? {
        Some(stored) if stored == value => Ok(()),
        Some(_) => Err("the keychain stored a different value".into()),
        None => Err("the keychain did not keep the key".into()),
    }
}

/// What `security find-generic-password -w` means. A missing item is empty, not an error
/// the caller should turn into a password dialog. Release builds read the keychain
/// through Security.framework, so this parser is only for debug and tests.
#[cfg(any(test, all(target_os = "macos", debug_assertions)))]
fn password_from_security_output(
    success: bool,
    stdout: &str,
    stderr: &str,
) -> std::result::Result<Option<String>, String> {
    if success {
        let trimmed = stdout.trim();
        return Ok(if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        });
    }
    let err = stderr.trim();
    if err.contains("could not be found") {
        return Ok(None);
    }
    if err.is_empty() {
        return Err("the keychain did not return the item".into());
    }
    Err(err.to_string())
}

/// Read one login-keychain item without a per-build prompt. Debug builds are signed
/// again on every run, and Security.framework asks each time.
#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn read_security_cli(service: &str, account: &str) -> std::result::Result<Option<String>, String> {
    let output = std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|err| err.to_string())?;
    password_from_security_output(
        output.status.success(),
        &String::from_utf8_lossy(&output.stdout),
        &String::from_utf8_lossy(&output.stderr),
    )
}

#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn read_dev_account(service: &str, account: &str) -> std::result::Result<Option<String>, String> {
    match file_lookup(service, account)? {
        DevHit::Value(value) => return Ok(Some(value)),
        DevHit::Absent => return Ok(None),
        DevHit::Unknown => {}
    }
    // Security.framework prompts on every new debug signature. `security` does not,
    // so a hosted send can read the pairing token that is already in the login keychain.
    let read = match read_security_cli(service, account) {
        Ok(value) => Ok(value),
        Err(_) => read_account_uncached(service, account),
    };
    match &read {
        Ok(Some(value)) => {
            let _ = file_store(service, account, Some(value));
        }
        Ok(None) => {
            let _ = file_store(service, account, None);
        }
        Err(_) => {}
    }
    read
}

#[cfg(target_os = "macos")]
fn read_account_uncached(
    service: &str,
    account: &str,
) -> std::result::Result<Option<String>, String> {
    match get_generic_password(service, account) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "keychain item is not text".to_string()),
        // errSecItemNotFound. A missing item does not show the password dialog.
        Err(err) if err.code() == -25300 => Ok(None),
        // User cancelled, the prompt was refused, or the keychain would not interact.
        // Remembering these stops the usage page from asking again on every visit.
        Err(err) if matches!(err.code(), -128 | -25293 | -25308) => {
            Err(format!("keychain prompt: {err}"))
        }
        Err(err) => Err(err.to_string()),
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone)]
enum Remembered {
    Value(String),
    Missing,
    Denied(String),
}

#[cfg(any(target_os = "macos", test))]
fn keychain_memory() -> &'static Mutex<HashMap<String, Remembered>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Remembered>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(any(target_os = "macos", test))]
fn account_cache_key(service: &str, account: &str) -> String {
    format!("{service}\0{account}")
}

#[cfg(any(target_os = "macos", test))]
fn recall_account(
    service: &str,
    account: &str,
) -> Option<std::result::Result<Option<String>, String>> {
    let cache = keychain_memory()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    match cache.get(&account_cache_key(service, account))? {
        Remembered::Value(value) => Some(Ok(Some(value.clone()))),
        Remembered::Missing => Some(Ok(None)),
        Remembered::Denied(message) => Some(Err(message.clone())),
    }
}

#[cfg(any(target_os = "macos", test))]
fn remember_account(
    service: &str,
    account: &str,
    read: &std::result::Result<Option<String>, String>,
) {
    let remembered = match read {
        Ok(Some(value)) => Remembered::Value(value.clone()),
        Ok(None) => Remembered::Missing,
        Err(message) if message.starts_with("keychain prompt:") => {
            Remembered::Denied(message.clone())
        }
        Err(_) => return,
    };
    let mut cache = keychain_memory()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    cache.insert(account_cache_key(service, account), remembered);
}

#[cfg(any(target_os = "macos", test))]
fn forget_account(service: &str, account: &str) {
    let mut cache = keychain_memory()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    cache.remove(&account_cache_key(service, account));
}

#[cfg(all(target_os = "macos", any(debug_assertions, test)))]
#[derive(Debug, PartialEq, Eq)]
enum DevHit {
    Value(String),
    Absent,
    Unknown,
}

#[cfg(all(target_os = "macos", any(debug_assertions, test)))]
#[derive(Default, Serialize, Deserialize)]
struct DevSecrets {
    #[serde(default)]
    values: HashMap<String, String>,
    #[serde(default)]
    absent: Vec<String>,
}

#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn debug_secrets_path() -> std::result::Result<std::path::PathBuf, String> {
    let dir = crate::state::app_data_dir();
    if dir.as_os_str().is_empty() {
        return Err("app data directory is not ready".into());
    }
    Ok(dir.join("dev-secrets.json"))
}

#[cfg(all(target_os = "macos", any(debug_assertions, test)))]
fn load_dev_secrets(path: &Path) -> std::result::Result<DevSecrets, String> {
    if !path.exists() {
        return Ok(DevSecrets::default());
    }
    let data = std::fs::read_to_string(path).map_err(|err| err.to_string())?;
    if data.trim().is_empty() {
        return Ok(DevSecrets::default());
    }
    serde_json::from_str(&data).map_err(|err| err.to_string())
}

#[cfg(all(target_os = "macos", any(debug_assertions, test)))]
fn save_dev_secrets(path: &Path, file: &DevSecrets) -> std::result::Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(
        &tmp,
        serde_json::to_vec_pretty(file).map_err(|err| err.to_string())?,
    )
    .map_err(|err| err.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|err| err.to_string())
}

#[cfg(all(target_os = "macos", any(debug_assertions, test)))]
fn lookup_dev_secret(
    path: &Path,
    service: &str,
    account: &str,
) -> std::result::Result<DevHit, String> {
    let file = load_dev_secrets(path)?;
    let key = account_cache_key(service, account);
    if let Some(value) = file.values.get(&key) {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Ok(DevHit::Value(trimmed.to_string()));
        }
    }
    if file.absent.iter().any(|item| item == &key) {
        return Ok(DevHit::Absent);
    }
    Ok(DevHit::Unknown)
}

#[cfg(all(target_os = "macos", any(debug_assertions, test)))]
fn store_dev_secret(
    path: &Path,
    service: &str,
    account: &str,
    value: Option<&str>,
) -> std::result::Result<(), String> {
    let mut file = load_dev_secrets(path)?;
    let key = account_cache_key(service, account);
    file.absent.retain(|item| item != &key);
    file.values.remove(&key);
    match value.map(str::trim).filter(|item| !item.is_empty()) {
        Some(value) => {
            file.values.insert(key, value.to_string());
        }
        None => file.absent.push(key),
    }
    save_dev_secrets(path, &file)
}

#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn file_lookup(service: &str, account: &str) -> std::result::Result<DevHit, String> {
    lookup_dev_secret(&debug_secrets_path()?, service, account)
}

#[cfg(all(target_os = "macos", debug_assertions, not(test)))]
fn file_store(
    service: &str,
    account: &str,
    value: Option<&str>,
) -> std::result::Result<(), String> {
    store_dev_secret(&debug_secrets_path()?, service, account, value)
}

// Select the native credential explicitly: production must never use keyring's mock fallback.
#[cfg(windows)]
fn windows_entry(service: &str, account: &str) -> std::result::Result<keyring::Entry, String> {
    let credential = keyring::windows::default_credential_builder()
        .build(None, service, account)
        .map_err(|err| err.to_string())?;
    Ok(keyring::Entry::new_with_credential(credential))
}

#[cfg(windows)]
fn windows_read(entry: &keyring::Entry) -> std::result::Result<Option<String>, String> {
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

#[cfg(windows)]
fn windows_delete(entry: &keyring::Entry) -> std::result::Result<(), String> {
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

#[cfg(windows)]
fn read_account(service: &str, account: &str) -> std::result::Result<Option<String>, String> {
    windows_read(&windows_entry(service, account)?)
}

#[cfg(windows)]
fn remove_account(service: &str, account: &str) -> std::result::Result<(), String> {
    windows_delete(&windows_entry(service, account)?)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn unsupported_keychain<T>(_: &str, _: &str, _: Option<&str>) -> std::result::Result<T, String> {
    Err("secure credential storage is unsupported on this platform".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read_account(service: &str, account: &str) -> std::result::Result<Option<String>, String> {
    unsupported_keychain(service, account, None)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn remove_account(service: &str, account: &str) -> std::result::Result<(), String> {
    unsupported_keychain(service, account, None)
}

fn clear_file_key(data_dir: &Path) -> Result<()> {
    let mut file = load_file(data_dir)?;
    if file.xai_key.is_none() {
        return Ok(());
    }
    file.xai_key = None;
    save_file(data_dir, &file)
}

fn leftover_file_key(data_dir: &Path) -> Option<String> {
    load_file(data_dir).ok().and_then(|file| {
        file.xai_key
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    })
}

fn open_keys(data_dir: &Path) -> Result<crate::appdb::Conn> {
    appdb::open(data_dir)
}

fn login_keychain_for(data_dir: &Path, provider: &str) -> bool {
    // Tests set the data dir to a temp folder, and some load `AppState` from one.
    // Those must not write the developer's login keychain.
    !cfg!(test) && PROVIDERS.contains(&provider) && data_dir == crate::state::app_data_dir()
}

fn lift_attempted(provider: &str) -> bool {
    static TRIED: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    let tried = TRIED.get_or_init(|| Mutex::new(Vec::new()));
    let mut guard = tried.lock().unwrap_or_else(|err| err.into_inner());
    if guard.iter().any(|name| name == provider) {
        return true;
    }
    guard.push(provider.to_string());
    false
}

/// Move a plaintext provider key into the keychain once. Leave sqlite only when that write fails.
fn lift_provider_key(conn: &rusqlite::Connection, provider: &str) -> Option<String> {
    if lift_attempted(provider) {
        return None;
    }
    let stored = appdb::get_provider_key(conn, provider).ok().flatten()?;
    let trimmed = stored.trim();
    if trimmed.is_empty() {
        return None;
    }
    if write_account(keychain_service(), provider, trimmed).is_ok() {
        let _ = appdb::delete_provider_key(conn, provider);
        return Some(trimmed.to_string());
    }
    Some(trimmed.to_string())
}

fn read_keychain_provider(provider: &str) -> Option<String> {
    let current = read_account(keychain_service(), provider)
        .ok()
        .flatten()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if current.is_some() {
        return current;
    }
    if !cfg!(debug_assertions) {
        return None;
    }
    read_account(RELEASE_SERVICE, provider)
        .ok()
        .flatten()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn stored_provider_key(data_dir: &Path, provider: &str) -> Option<String> {
    let conn = open_keys(data_dir).ok()?;
    if login_keychain_for(data_dir, provider) {
        if let Some(value) = read_keychain_provider(provider) {
            let _ = appdb::delete_provider_key(&conn, provider);
            return Some(value);
        }
        if let Some(value) = lift_provider_key(&conn, provider) {
            return Some(value);
        }
    }
    if provider == XAI_ACCOUNT {
        if let Some(leftover) = leftover_file_key(data_dir) {
            let current = appdb::get_provider_key(&conn, provider).ok().flatten();
            if current.as_ref().is_none_or(|value| value.trim().is_empty())
                && appdb::set_provider_key(&conn, provider, &leftover).is_ok()
            {
                let _ = clear_file_key(data_dir);
            }
        }
    }
    appdb::get_provider_key(&conn, provider)
        .ok()
        .flatten()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn write_provider_key(data_dir: &Path, provider: &str, key: &str) -> Result<()> {
    let conn = open_keys(data_dir)?;
    let trimmed = key.trim();
    if trimmed.is_empty() {
        appdb::delete_provider_key(&conn, provider)?;
        if login_keychain_for(data_dir, provider) {
            let _ = remove_account(keychain_service(), provider);
        }
    } else if login_keychain_for(data_dir, provider)
        && write_account(keychain_service(), provider, trimmed).is_ok()
    {
        let _ = appdb::delete_provider_key(&conn, provider);
    } else {
        appdb::set_provider_key(&conn, provider, trimmed)?;
    }
    if provider == XAI_ACCOUNT {
        let _ = clear_file_key(data_dir);
    }
    Ok(())
}

pub fn set_xai_key(data_dir: &Path, key: &str) -> Result<()> {
    write_provider_key(data_dir, XAI_ACCOUNT, key)
}

pub fn get_xai_key(data_dir: &Path) -> Option<String> {
    stored_provider_key(data_dir, XAI_ACCOUNT)
}

pub fn delete_xai_key(data_dir: &Path) -> Result<()> {
    write_provider_key(data_dir, XAI_ACCOUNT, "")
}

/// Settings key wins; otherwise `XAI_API_KEY`.
pub fn resolve_xai_key(saved: Option<String>, env: Option<String>) -> Option<String> {
    let saved = saved.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });
    let env = env.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() {
            None
        } else {
            Some(t)
        }
    });
    saved.or(env)
}

pub fn resolve_xai_key_on_disk(data_dir: &Path) -> Option<String> {
    resolve_xai_key(get_xai_key(data_dir), std::env::var("XAI_API_KEY").ok())
}

/// Anthropic key. Stored in SQLite, never in `secrets.json`. CLI login is separate.
pub fn set_anthropic_key(data_dir: &Path, key: &str) -> Result<()> {
    write_provider_key(data_dir, ANTHROPIC_ACCOUNT, key)
}

pub fn get_anthropic_key(data_dir: &Path) -> Option<String> {
    stored_provider_key(data_dir, ANTHROPIC_ACCOUNT)
}

pub fn delete_anthropic_key(data_dir: &Path) -> Result<()> {
    write_provider_key(data_dir, ANTHROPIC_ACCOUNT, "")
}

pub fn resolve_anthropic_key(saved: Option<String>, env: Option<String>) -> Option<String> {
    resolve_xai_key(saved, env)
}

pub fn resolve_anthropic_key_on_disk(data_dir: &Path) -> Option<String> {
    resolve_anthropic_key(
        get_anthropic_key(data_dir),
        std::env::var("ANTHROPIC_API_KEY").ok(),
    )
}

/// MiniMax key. Stored in SQLite, never in `secrets.json`. CLI login is separate.
pub fn set_minimax_key(data_dir: &Path, key: &str) -> Result<()> {
    write_provider_key(data_dir, MINIMAX_ACCOUNT, key)
}

pub fn get_minimax_key(data_dir: &Path) -> Option<String> {
    stored_provider_key(data_dir, MINIMAX_ACCOUNT)
}

pub fn delete_minimax_key(data_dir: &Path) -> Result<()> {
    write_provider_key(data_dir, MINIMAX_ACCOUNT, "")
}

pub fn resolve_minimax_key(saved: Option<String>, env: Option<String>) -> Option<String> {
    resolve_xai_key(saved, env)
}

pub fn resolve_minimax_key_on_disk(data_dir: &Path) -> Option<String> {
    resolve_minimax_key(
        get_minimax_key(data_dir),
        std::env::var("MINIMAX_API_KEY").ok(),
    )
}

/// OpenAI key. Stored in SQLite, never in `secrets.json` and never in the xAI account.
pub fn set_openai_key(data_dir: &Path, key: &str) -> Result<()> {
    write_provider_key(data_dir, OPENAI_ACCOUNT, key)
}

pub fn get_openai_key(data_dir: &Path) -> Option<String> {
    stored_provider_key(data_dir, OPENAI_ACCOUNT)
}

pub fn delete_openai_key(data_dir: &Path) -> Result<()> {
    write_provider_key(data_dir, OPENAI_ACCOUNT, "")
}

pub fn resolve_openai_key(saved: Option<String>, env: Option<String>) -> Option<String> {
    resolve_xai_key(saved, env)
}

pub fn resolve_openai_key_on_disk(data_dir: &Path) -> Option<String> {
    resolve_openai_key(
        get_openai_key(data_dir),
        std::env::var("OPENAI_API_KEY").ok(),
    )
}

/// DeepSeek key. Stored in SQLite, never in `secrets.json`.
pub fn set_deepseek_key(data_dir: &Path, key: &str) -> Result<()> {
    write_provider_key(data_dir, DEEPSEEK_ACCOUNT, key)
}

pub fn get_deepseek_key(data_dir: &Path) -> Option<String> {
    stored_provider_key(data_dir, DEEPSEEK_ACCOUNT)
}

pub fn delete_deepseek_key(data_dir: &Path) -> Result<()> {
    write_provider_key(data_dir, DEEPSEEK_ACCOUNT, "")
}

pub fn resolve_deepseek_key(saved: Option<String>, env: Option<String>) -> Option<String> {
    resolve_xai_key(saved, env)
}

pub fn resolve_deepseek_key_on_disk(data_dir: &Path) -> Option<String> {
    resolve_deepseek_key(
        get_deepseek_key(data_dir),
        std::env::var("DEEPSEEK_API_KEY").ok(),
    )
}

#[cfg(test)]
mod xai_key_tests {
    use super::*;

    #[test]
    fn a_keychain_save_does_not_keep_a_plaintext_copy() {
        assert_eq!(secret_plaintext(true, "abc"), None);
        assert_eq!(secret_plaintext(false, " abc "), Some("abc"));
        assert_eq!(secret_plaintext(false, "  "), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_dev_secret_file_answers_without_asking_the_login_keychain_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dev-secrets.json");
        let service = "app.twanagent.desktop.dev";
        assert_eq!(
            lookup_dev_secret(&path, service, "xai").unwrap(),
            DevHit::Unknown
        );
        store_dev_secret(&path, service, "xai", Some("sk-dev")).unwrap();
        assert_eq!(
            lookup_dev_secret(&path, service, "xai").unwrap(),
            DevHit::Value("sk-dev".into())
        );
        store_dev_secret(&path, service, "missing", None).unwrap();
        assert_eq!(
            lookup_dev_secret(&path, service, "missing").unwrap(),
            DevHit::Absent
        );
        // A later save replaces the "not in the keychain" mark.
        store_dev_secret(&path, service, "missing", Some("now-set")).unwrap();
        assert_eq!(
            lookup_dev_secret(&path, service, "missing").unwrap(),
            DevHit::Value("now-set".into())
        );
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn a_remembered_keychain_read_is_not_asked_again_until_it_is_forgotten() {
        let service = "app.twanagent.test";
        let account = "usage-sync";
        forget_account(service, account);
        assert!(recall_account(service, account).is_none());
        remember_account(service, account, &Ok(Some("token".into())));
        assert_eq!(
            recall_account(service, account)
                .unwrap()
                .unwrap()
                .as_deref(),
            Some("token")
        );
        // A failure that was not the password dialog must not stick.
        forget_account(service, account);
        remember_account(service, account, &Err("disk full".into()));
        assert!(recall_account(service, account).is_none());
        remember_account(service, account, &Err("keychain prompt: cancelled".into()));
        assert!(recall_account(service, account).unwrap().is_err());
        forget_account(service, account);
        remember_account(service, account, &Ok(None));
        assert_eq!(recall_account(service, account).unwrap().unwrap(), None);
        forget_account(service, account);
    }

    #[test]
    fn ssh_secret_roundtrip_does_not_touch_the_xai_key() {
        let dir = tempfile::tempdir().unwrap();
        let store = MemSsh::default();
        set_xai_key(dir.path(), "xai-secret").unwrap();
        set_ssh_secret_in("ssh-secret:box", "pass-1", &store).unwrap();
        assert_eq!(
            get_ssh_secret_in("ssh-secret:box", &store).as_deref(),
            Some("pass-1")
        );
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("xai-secret"));
        delete_ssh_secret_in("ssh-secret:box", &store).unwrap();
        assert_eq!(get_ssh_secret_in("ssh-secret:box", &store), None);
        assert!(set_ssh_secret_in("xai", "nope", &store).is_err());
        assert!(set_ssh_secret_in("ssh-secret:", "nope", &store).is_err());
    }

    #[derive(Default)]
    struct MemSsh(std::sync::Mutex<std::collections::HashMap<String, String>>);

    impl SshSecretStore for MemSsh {
        fn set(&self, account: &str, value: &str) -> std::result::Result<(), String> {
            self.0
                .lock()
                .unwrap()
                .insert(account.to_string(), value.to_string());
            Ok(())
        }
        fn get(&self, account: &str) -> std::result::Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().get(account).cloned())
        }
        fn delete(&self, account: &str) -> std::result::Result<(), String> {
            self.0.lock().unwrap().remove(account);
            Ok(())
        }
    }

    #[test]
    fn empty_ssh_secret_deletes_and_missing_delete_is_idempotent() {
        let store = MemSsh::default();
        set_ssh_secret_in(" ssh-secret:box ", " value ", &store).unwrap();
        assert_eq!(
            get_ssh_secret_in("ssh-secret:box", &store).as_deref(),
            Some("value")
        );
        set_ssh_secret_in("ssh-secret:box", " \n ", &store).unwrap();
        assert_eq!(get_ssh_secret_in("ssh-secret:box", &store), None);
        delete_ssh_secret_in("ssh-secret:box", &store).unwrap();
    }

    struct FailingSsh;

    impl SshSecretStore for FailingSsh {
        fn set(&self, _: &str, _: &str) -> std::result::Result<(), String> {
            Err("access denied".into())
        }
        fn get(&self, _: &str) -> std::result::Result<Option<String>, String> {
            Err("access denied".into())
        }
        fn delete(&self, _: &str) -> std::result::Result<(), String> {
            Err("access denied".into())
        }
    }

    #[test]
    fn ssh_store_failures_follow_the_public_error_contract() {
        for result in [
            set_ssh_secret_in("ssh-secret:box", "value", &FailingSsh),
            delete_ssh_secret_in("ssh-secret:box", &FailingSsh),
            set_ssh_secret_in("ssh-secret:box", "", &FailingSsh),
        ] {
            assert!(
                matches!(result, Err(Error::Keychain(message)) if message.contains("access denied"))
            );
        }
        // Reads retain the existing optional-value contract.
        assert_eq!(get_ssh_secret_in("ssh-secret:box", &FailingSsh), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_wrapper_handles_missing_entries_and_backend_failures() {
        let credential = keyring::mock::default_credential_builder()
            .build(None, DEV_SERVICE, "ssh-secret:test")
            .unwrap();
        let entry = keyring::Entry::new_with_credential(credential);
        assert_eq!(windows_read(&entry).unwrap(), None);
        windows_delete(&entry).unwrap();
        entry.set_password("value").unwrap();
        assert_eq!(windows_read(&entry).unwrap().as_deref(), Some("value"));
        let mock = entry
            .get_credential()
            .downcast_ref::<keyring::mock::MockCredential>()
            .unwrap();
        mock.set_error(keyring::Error::Invalid("account".into(), "denied".into()));
        assert!(windows_read(&entry).unwrap_err().contains("denied"));
        mock.set_error(keyring::Error::Invalid("account".into(), "denied".into()));
        assert!(windows_delete(&entry).unwrap_err().contains("denied"));
        windows_delete(&entry).unwrap();
        assert_eq!(windows_read(&entry).unwrap(), None);
    }

    #[test]
    fn anthropic_key_does_not_read_the_xai_key() {
        let dir = tempfile::tempdir().unwrap();
        set_xai_key(dir.path(), "xai-secret").unwrap();
        assert_eq!(get_anthropic_key(dir.path()), None);
        set_anthropic_key(dir.path(), "anthropic-secret").unwrap();
        assert_eq!(
            get_anthropic_key(dir.path()).as_deref(),
            Some("anthropic-secret")
        );
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("xai-secret"));
        delete_anthropic_key(dir.path()).unwrap();
        assert_eq!(get_anthropic_key(dir.path()), None);
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("xai-secret"));
    }

    #[test]
    fn minimax_key_does_not_read_the_other_keys() {
        let dir = tempfile::tempdir().unwrap();
        set_xai_key(dir.path(), "xai-secret").unwrap();
        set_anthropic_key(dir.path(), "anthropic-secret").unwrap();
        assert_eq!(get_minimax_key(dir.path()), None);
        set_minimax_key(dir.path(), "minimax-secret").unwrap();
        assert_eq!(
            get_minimax_key(dir.path()).as_deref(),
            Some("minimax-secret")
        );
        assert_eq!(
            get_anthropic_key(dir.path()).as_deref(),
            Some("anthropic-secret")
        );
        assert_eq!(
            resolve_minimax_key(None, Some(" env-key ".into())).as_deref(),
            Some("env-key")
        );
        delete_minimax_key(dir.path()).unwrap();
        assert_eq!(get_minimax_key(dir.path()), None);
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("xai-secret"));
    }

    #[test]
    fn openai_key_does_not_read_the_other_keys() {
        let dir = tempfile::tempdir().unwrap();
        set_xai_key(dir.path(), "xai-secret").unwrap();
        set_anthropic_key(dir.path(), "anthropic-secret").unwrap();
        assert_eq!(get_openai_key(dir.path()), None);
        set_openai_key(dir.path(), "openai-secret").unwrap();
        assert_eq!(get_openai_key(dir.path()).as_deref(), Some("openai-secret"));
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("xai-secret"));
        assert_eq!(
            resolve_openai_key(None, Some(" env-key ".into())).as_deref(),
            Some("env-key")
        );
        let raw = std::fs::read_to_string(dir.path().join("secrets.json")).unwrap_or_default();
        assert!(!raw.contains("openai-secret"), "{raw}");
        delete_openai_key(dir.path()).unwrap();
        assert_eq!(get_openai_key(dir.path()), None);
    }

    #[test]
    fn deepseek_key_does_not_read_the_other_keys() {
        let dir = tempfile::tempdir().unwrap();
        set_openai_key(dir.path(), "openai-secret").unwrap();
        assert_eq!(get_deepseek_key(dir.path()), None);
        set_deepseek_key(dir.path(), "deepseek-secret").unwrap();
        assert_eq!(
            get_deepseek_key(dir.path()).as_deref(),
            Some("deepseek-secret")
        );
        assert_eq!(get_openai_key(dir.path()).as_deref(), Some("openai-secret"));
        assert_eq!(
            resolve_deepseek_key(None, Some(" env-key ".into())).as_deref(),
            Some("env-key")
        );
        let raw = std::fs::read_to_string(dir.path().join("secrets.json")).unwrap_or_default();
        assert!(!raw.contains("deepseek-secret"), "{raw}");
        delete_deepseek_key(dir.path()).unwrap();
        assert_eq!(get_deepseek_key(dir.path()), None);
    }

    #[test]
    fn anthropic_key_is_not_written_to_secrets_json() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("secrets.json"),
            r#"{"xai_key":"file-secret"}"#,
        )
        .unwrap();
        set_anthropic_key(dir.path(), "anthropic-secret").unwrap();
        let raw = std::fs::read_to_string(dir.path().join("secrets.json")).unwrap();
        assert!(raw.contains("file-secret"), "{raw}");
        assert!(!raw.contains("anthropic-secret"), "{raw}");
        assert_eq!(
            resolve_anthropic_key(get_anthropic_key(dir.path()), None).as_deref(),
            Some("anthropic-secret")
        );
        assert_eq!(
            resolve_anthropic_key(None, Some(" env-key ".into())).as_deref(),
            Some("env-key")
        );
    }

    #[test]
    fn settings_key_wins_over_env() {
        assert_eq!(
            resolve_xai_key(Some(" saved ".into()), Some("env".into())).as_deref(),
            Some("saved")
        );
        assert_eq!(
            resolve_xai_key(None, Some("env".into())).as_deref(),
            Some("env")
        );
        assert_eq!(resolve_xai_key(Some("  ".into()), Some("".into())), None);
    }

    #[test]
    fn xai_key_roundtrip_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        set_xai_key(dir.path(), "xai-secret").unwrap();
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("xai-secret"));
        delete_xai_key(dir.path()).unwrap();
        assert_eq!(get_xai_key(dir.path()), None);
    }

    #[test]
    fn set_does_not_write_the_key_to_json() {
        let dir = tempfile::tempdir().unwrap();
        set_xai_key(dir.path(), "xai-secret").unwrap();
        let path = dir.path().join("secrets.json");
        if path.exists() {
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(!raw.contains("xai-secret"), "{raw}");
        }
        let conn = crate::appdb::open(dir.path()).unwrap();
        assert_eq!(
            crate::appdb::get_provider_key(&conn, "xai")
                .unwrap()
                .as_deref(),
            Some("xai-secret")
        );
        assert!(crate::appdb::get_setting(&conn, "provider.xai")
            .unwrap()
            .is_none());
    }

    #[test]
    fn get_migrates_leftover_file_into_the_database() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("secrets.json"),
            r#"{"xai_key":"file-secret"}"#,
        )
        .unwrap();
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("file-secret"));
        let conn = crate::appdb::open(dir.path()).unwrap();
        assert_eq!(
            crate::appdb::get_provider_key(&conn, "xai")
                .unwrap()
                .as_deref(),
            Some("file-secret")
        );
        let raw = std::fs::read_to_string(dir.path().join("secrets.json")).unwrap();
        assert!(!raw.contains("file-secret"), "{raw}");
    }

    #[test]
    fn a_saved_database_key_wins_over_a_leftover_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("secrets.json"),
            r#"{"xai_key":"file-secret"}"#,
        )
        .unwrap();
        set_xai_key(dir.path(), "db-secret").unwrap();
        assert_eq!(get_xai_key(dir.path()).as_deref(), Some("db-secret"));
        let raw = std::fs::read_to_string(dir.path().join("secrets.json")).unwrap();
        assert!(!raw.contains("file-secret"), "{raw}");
        assert!(!raw.contains("db-secret"), "{raw}");
    }

    #[test]
    fn security_cli_output_keeps_a_token_and_treats_a_miss_as_empty() {
        assert_eq!(
            password_from_security_output(true, "abc\n", "")
                .unwrap()
                .as_deref(),
            Some("abc")
        );
        assert_eq!(
            password_from_security_output(true, "  \n", "").unwrap(),
            None
        );
        assert_eq!(
            password_from_security_output(
                false,
                "",
                "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
            )
            .unwrap(),
            None
        );
        assert!(
            password_from_security_output(false, "", "User interaction is not allowed.").is_err()
        );
    }
}
