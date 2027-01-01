use std::collections::HashMap;
use std::fs;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{Error, Result};

const SCHEMA_VERSION: i64 = 3;
const DB_FILE: &str = "app.db";
/// Idle connections kept for the running app. A command checks one out and
/// returns it on drop, so the next command does not open `app.db` again.
const IDLE_CAP: usize = 4;

pub fn db_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DB_FILE)
}

/// One `app.db` connection. Derefs to [`Connection`].
///
/// The process data directory reuses a small pool. Every other directory,
/// including tests, gets a connection that closes on drop.
pub struct Conn {
    conn: Option<Connection>,
    recycle: Option<PathBuf>,
}

impl Conn {
    fn fresh(conn: Connection) -> Self {
        Self {
            conn: Some(conn),
            recycle: None,
        }
    }

    fn pooled(conn: Connection, key: PathBuf) -> Self {
        Self {
            conn: Some(conn),
            recycle: Some(key),
        }
    }
}

impl Deref for Conn {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.conn.as_ref().expect("app database connection")
    }
}

impl DerefMut for Conn {
    fn deref_mut(&mut self) -> &mut Connection {
        self.conn.as_mut().expect("app database connection")
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        let (Some(key), Some(conn)) = (self.recycle.take(), self.conn.take()) else {
            return;
        };
        let mut pools = pools().lock().unwrap_or_else(|err| err.into_inner());
        let slot = pools.entry(key).or_default();
        if slot.len() < IDLE_CAP {
            slot.push(conn);
        }
    }
}

fn pools() -> &'static Mutex<HashMap<PathBuf, Vec<Connection>>> {
    static POOLS: OnceLock<Mutex<HashMap<PathBuf, Vec<Connection>>>> = OnceLock::new();
    POOLS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Held only while the first connection for a directory is created.
fn create_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn cache_key(dir: &Path) -> PathBuf {
    fs::canonicalize(dir).unwrap_or_else(|_| {
        if dir.is_absolute() {
            dir.to_path_buf()
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(dir))
                .unwrap_or_else(|_| dir.to_path_buf())
        }
    })
}

fn is_process_db(dir: &Path) -> bool {
    let app = crate::state::app_data_dir();
    if app.as_os_str().is_empty() {
        return false;
    }
    cache_key(&app) == cache_key(dir)
}

fn checkout(key: &Path) -> Option<Connection> {
    let mut pools = pools().lock().unwrap_or_else(|err| err.into_inner());
    pools.get_mut(key).and_then(|slot| slot.pop())
}

pub fn open(data_dir: &Path) -> Result<Conn> {
    fs::create_dir_all(data_dir)?;
    if is_process_db(data_dir) {
        return open_cached(data_dir);
    }
    Ok(Conn::fresh(open_new(data_dir)?))
}

/// Checkout a migrated connection for `data_dir`. The app uses this for its
/// own data directory. A second checkout while the first is still held opens
/// another connection, so callers do not deadlock.
pub(crate) fn open_cached(data_dir: &Path) -> Result<Conn> {
    fs::create_dir_all(data_dir)?;
    let key = cache_key(data_dir);
    if let Some(conn) = checkout(&key) {
        return Ok(Conn::pooled(conn, key));
    }
    let _guard = create_lock()
        .lock()
        .map_err(|_| Error::Other("app database create lock poisoned".into()))?;
    if let Some(conn) = checkout(&key) {
        return Ok(Conn::pooled(conn, key));
    }
    Ok(Conn::pooled(open_new(data_dir)?, key))
}

#[cfg(test)]
pub(crate) fn clear_cached(data_dir: &Path) {
    let key = cache_key(data_dir);
    let mut pools = pools().lock().unwrap_or_else(|err| err.into_inner());
    pools.remove(&key);
}

fn open_new(data_dir: &Path) -> Result<Connection> {
    let path = db_path(data_dir);
    let conn = Connection::open(&path)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    // Migrations are not free. A pooled connection already ran them.
    // A fresh file still migrates. A file left at the current version does not.
    if !schema_ready(&conn)? {
        init_schema(&conn)?;
    } else {
        ensure_compat(&conn)?;
    }
    restrict_db_files(data_dir)?;
    Ok(conn)
}

fn restrict_db_files(data_dir: &Path) -> Result<()> {
    let db = db_path(data_dir);
    for suffix in ["", "-wal", "-shm"] {
        let path = PathBuf::from(format!("{}{suffix}", db.display()));
        if path.exists() {
            restrict_owner_file(&path)?;
        }
    }
    Ok(())
}

fn restrict_owner_file(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn schema_ready(conn: &Connection) -> Result<bool> {
    let table: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if table.is_none() {
        return Ok(false);
    }
    let version: Option<i64> = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .optional()?
        .flatten();
    Ok(version == Some(SCHEMA_VERSION))
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS projects (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            added_at TEXT NOT NULL,
            sort_order INTEGER NOT NULL,
            missing INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS account_usage (
            provider TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pull_requests (
            repo TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sidebar_projects (
            project_path TEXT PRIMARY KEY,
            refreshed_at TEXT NOT NULL,
            cloud INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS sidebar_transcripts (
            project_path TEXT NOT NULL,
            id TEXT NOT NULL,
            body TEXT NOT NULL,
            PRIMARY KEY (project_path, id)
        );
        CREATE TABLE IF NOT EXISTS sidebar_conversations (
            project_path TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            journey_id TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            effort TEXT,
            model TEXT,
            context_window INTEGER,
            permission TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            preview TEXT NOT NULL DEFAULT '',
            models_used TEXT,
            instructions TEXT NOT NULL DEFAULT '',
            parent_id TEXT,
            provider_account TEXT,
            PRIMARY KEY (project_path, id)
        );
        CREATE TABLE IF NOT EXISTS sidebar_journeys (
            project_path TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            collapsed INTEGER NOT NULL DEFAULT 0,
            color TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (project_path, id)
        );
        CREATE TABLE IF NOT EXISTS project_path_history (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            previous_paths TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS project_groups (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_group_members (
            group_path TEXT NOT NULL REFERENCES project_groups(path) ON DELETE CASCADE,
            project_path TEXT NOT NULL,
            alias TEXT NOT NULL,
            position INTEGER NOT NULL,
            PRIMARY KEY (group_path, project_path)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS project_group_members_alias
            ON project_group_members (group_path, alias);
        CREATE UNIQUE INDEX IF NOT EXISTS project_group_members_project
            ON project_group_members (project_path);
        ",
    )?;
    ensure_compat(conn)?;
    let version: Option<i64> = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .optional()?
        .flatten();
    if version != Some(SCHEMA_VERSION) {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version) VALUES (?1)",
            [SCHEMA_VERSION],
        )?;
    }
    Ok(())
}

/// Tables and columns added after a database was already stamped at the current version.
/// `CREATE TABLE IF NOT EXISTS` plus the column probes. Safe to run on every open.
fn ensure_compat(conn: &Connection) -> Result<()> {
    migrate_remote_tables(conn)?;
    migrate_sidebar_cache(conn)?;
    migrate_project_presence(conn)?;
    migrate_project_groups(conn)?;
    migrate_action_runs(conn)?;
    migrate_account_usage_samples(conn)?;
    migrate_mcp_catalog(conn)?;
    migrate_provider_accounts(conn)?;
    migrate_dictations(conn)?;
    Ok(())
}

/// Recent dictations, kept for a few days.
fn migrate_dictations(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS dictations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            text TEXT NOT NULL,
            raw TEXT NOT NULL,
            created_ms INTEGER NOT NULL
        );
        ",
    )?;
    Ok(())
}

fn migrate_provider_accounts(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS provider_accounts (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            label TEXT NOT NULL,
            token TEXT NOT NULL,
            kind TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS provider_accounts_provider
            ON provider_accounts (provider, created_at, id);
        ",
    )?;
    Ok(())
}

/// MCP servers and skill on/off live here. Home config files are imported once.
/// `CREATE TABLE IF NOT EXISTS` is enough for a database already stamped at version 3.
fn migrate_mcp_catalog(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS mcp_servers (
            name TEXT PRIMARY KEY,
            transport TEXT NOT NULL,
            url TEXT NOT NULL DEFAULT '',
            command TEXT NOT NULL DEFAULT '',
            args_json TEXT NOT NULL DEFAULT '[]',
            headers_json TEXT NOT NULL DEFAULT '{}',
            env_json TEXT NOT NULL DEFAULT '{}',
            template TEXT NOT NULL DEFAULT '',
            default_enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mcp_project (
            project_path TEXT NOT NULL,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL,
            PRIMARY KEY (project_path, name)
        );
        CREATE TABLE IF NOT EXISTS skill_defaults (
            name TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS skill_project (
            project_path TEXT NOT NULL,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL,
            PRIMARY KEY (project_path, name)
        );
        ",
    )?;
    Ok(())
}

/// One row each time an allowance window is read. The usage page draws these as a line.
fn migrate_account_usage_samples(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS account_usage_samples (
            provider TEXT NOT NULL,
            window_id TEXT NOT NULL,
            resets_at TEXT NOT NULL,
            used_percent REAL NOT NULL,
            recorded_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS account_usage_samples_lookup
            ON account_usage_samples (provider, window_id, resets_at, recorded_at);
        ",
    )?;
    Ok(())
}

/// The last Actions run list for a GitHub repo. One row per `owner/repo`.
fn migrate_action_runs(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS action_runs (
            repo TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        ",
    )?;
    Ok(())
}

/// Older app databases stored a project without recording that its folder was deleted.
fn migrate_project_presence(conn: &Connection) -> Result<()> {
    if !column_exists(conn, "projects", "missing")? {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN missing INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

/// A group project points at folders that stay where they are.
/// `CREATE TABLE IF NOT EXISTS` is enough for a database already stamped at version 3.
fn migrate_project_groups(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS project_groups (
            path TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_group_members (
            group_path TEXT NOT NULL REFERENCES project_groups(path) ON DELETE CASCADE,
            project_path TEXT NOT NULL,
            alias TEXT NOT NULL,
            position INTEGER NOT NULL,
            PRIMARY KEY (group_path, project_path)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS project_group_members_alias
            ON project_group_members (group_path, alias);
        CREATE UNIQUE INDEX IF NOT EXISTS project_group_members_project
            ON project_group_members (project_path);
        ",
    )?;
    Ok(())
}

/// Older app databases created `sidebar_projects` without the cloud flag.
fn migrate_sidebar_cache(conn: &Connection) -> Result<()> {
    if !column_exists(conn, "sidebar_projects", "cloud")? {
        conn.execute(
            "ALTER TABLE sidebar_projects ADD COLUMN cloud INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    if !column_exists(conn, "sidebar_conversations", "models_used")? {
        conn.execute(
            "ALTER TABLE sidebar_conversations ADD COLUMN models_used TEXT",
            [],
        )?;
    }
    if !column_exists(conn, "sidebar_conversations", "instructions")? {
        conn.execute(
            "ALTER TABLE sidebar_conversations ADD COLUMN instructions TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !column_exists(conn, "sidebar_conversations", "parent_id")? {
        conn.execute(
            "ALTER TABLE sidebar_conversations ADD COLUMN parent_id TEXT",
            [],
        )?;
    }
    if !column_exists(conn, "sidebar_conversations", "provider_account")? {
        conn.execute(
            "ALTER TABLE sidebar_conversations ADD COLUMN provider_account TEXT",
            [],
        )?;
    }
    if !column_exists(conn, "sidebar_conversations", "preview")? {
        conn.execute(
            "ALTER TABLE sidebar_conversations ADD COLUMN preview TEXT NOT NULL DEFAULT ''",
            [],
        )?;
        // Local copies have no last line yet. Dropping the marker makes the next list
        // read each project store once and write the preview back.
        conn.execute("DELETE FROM sidebar_projects WHERE cloud = 0", [])?;
    }
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS sidebar_transcripts (
            project_path TEXT NOT NULL,
            id TEXT NOT NULL,
            body TEXT NOT NULL,
            PRIMARY KEY (project_path, id)
        );
        ",
    )?;
    Ok(())
}

pub(super) fn column_exists(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for name in rows {
        if name? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn migrate_remote_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS machines (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL COLLATE NOCASE UNIQUE,
            user TEXT NOT NULL,
            host TEXT NOT NULL,
            port INTEGER NOT NULL,
            auth TEXT NOT NULL,
            key_path TEXT,
            secret_account TEXT,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS remote_projects (
            id TEXT PRIMARY KEY,
            machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            remote_path TEXT NOT NULL,
            mount_path TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_servers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            user TEXT NOT NULL,
            host TEXT NOT NULL,
            port INTEGER NOT NULL,
            machine_id TEXT,
            installed_at TEXT NOT NULL,
            token TEXT,
            provider_keys TEXT
        );
        CREATE TABLE IF NOT EXISTS agent_server_identity (
            server_id TEXT PRIMARY KEY,
            identity TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS provider_keys (
            provider TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS claude_accounts (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            token TEXT NOT NULL,
            kind TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        ",
    )?;
    // The system and shell detected over SSH. Empty until the first login that looked.
    for column in ["os", "shell"] {
        if !column_exists(conn, "machines", column)? {
            conn.execute_batch(&format!("ALTER TABLE machines ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"))?;
        }
    }
    ensure_provider_keys(conn)?;
    Ok(())
}

/// An earlier build created `provider_keys` without `value`. `CREATE TABLE IF NOT EXISTS` leaves that
/// table in place, so saving a key fails. Recreate it when the column is missing. It held no secrets.
fn ensure_provider_keys(conn: &Connection) -> Result<()> {
    if provider_keys_has_value(conn)? {
        return Ok(());
    }
    conn.execute_batch(
        "
        DROP TABLE provider_keys;
        CREATE TABLE provider_keys (
            provider TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        ",
    )?;
    Ok(())
}

fn provider_keys_has_value(conn: &Connection) -> Result<bool> {
    let mut stmt = conn.prepare("PRAGMA table_info(provider_keys)")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for name in rows {
        if name? == "value" {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A model-provider API key saved in Settings. Not the settings table: that one is readable from the UI.
pub fn get_provider_key(conn: &Connection, provider: &str) -> Result<Option<String>> {
    let provider = provider.trim();
    if provider.is_empty() {
        return Ok(None);
    }
    conn.query_row(
        "SELECT value FROM provider_keys WHERE provider = ?1",
        [provider],
        |row| row.get(0),
    )
    .optional()
    .map_err(Error::from)
}

pub fn set_provider_key(conn: &Connection, provider: &str, value: &str) -> Result<()> {
    let provider = provider.trim();
    if provider.is_empty() {
        return Err(Error::Other("provider key name is empty".into()));
    }
    let value = value.trim();
    if value.is_empty() {
        return delete_provider_key(conn, provider);
    }
    conn.execute(
        "INSERT INTO provider_keys (provider, value) VALUES (?1, ?2)
         ON CONFLICT(provider) DO UPDATE SET value = excluded.value",
        params![provider, value],
    )?;
    Ok(())
}

pub fn delete_provider_key(conn: &Connection, provider: &str) -> Result<()> {
    let provider = provider.trim();
    if provider.is_empty() {
        return Ok(());
    }
    conn.execute("DELETE FROM provider_keys WHERE provider = ?1", [provider])?;
    Ok(())
}

pub(super) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

pub(super) fn path_key(path: &str) -> String {
    crate::paths::native_source(path).to_ascii_lowercase()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn app_db_files_are_owner_readable_only() {
        let dir = tempfile::tempdir().unwrap();
        let conn = open(dir.path()).unwrap();
        conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER)",
            [],
        )
        .ok();
        drop(conn);
        let db = db_path(dir.path());
        let mode = fs::metadata(&db).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "app.db mode is {mode:o}");
        for suffix in ["-wal", "-shm"] {
            let side = PathBuf::from(format!("{}{suffix}", db.display()));
            if side.exists() {
                let mode = fs::metadata(&side).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "{} mode is {mode:o}", side.display());
            }
        }
    }
}
