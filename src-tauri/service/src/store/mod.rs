use std::collections::HashMap;
use std::fs;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::error::Result;

mod types;

pub use types::{
    default_conversation_kind, models_used_from_db, models_used_to_db, ChatUsage, Compaction,
    Conversation, ConversationSummary, Journey, SidebarItem,
};

const SCHEMA_VERSION: i64 = 17;

pub fn db_path(dir: &Path) -> PathBuf {
    dir.join("store.db")
}

pub fn json_path(dir: &Path) -> PathBuf {
    dir.join("conversations.json")
}

pub fn knowledge_path(dir: &Path, journey_id: &str) -> PathBuf {
    dir.join("journeys").join(format!("{journey_id}.md"))
}

type SharedConn = Arc<Mutex<Connection>>;

fn conn_cache() -> &'static Mutex<HashMap<PathBuf, SharedConn>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, SharedConn>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Process-wide lock held only while a database file is created or first migrated.
/// Later opens of an already-cached connection do not take it.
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

fn cached(dir: &Path) -> Option<SharedConn> {
    let key = cache_key(dir);
    let guard = conn_cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.get(&key).cloned()
}

fn remember(dir: &Path, shared: SharedConn) -> SharedConn {
    let key = cache_key(dir);
    let mut guard = conn_cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.entry(key).or_insert(shared).clone()
}

fn forget(dir: &Path) {
    let key = cache_key(dir);
    let mut guard = conn_cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(&key);
}

/// Run `f` against the cached connection for `dir`, locking only that database.
pub fn with_conn<T>(dir: &Path, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let conn = open(dir)?;
    f(&conn)
}

/// Cached connection for one synchronous caller. Derefs to [`Connection`].
///
/// Holds the per-database mutex for its lifetime. Poison after the schema
/// exists is recovered with `into_inner`. First-time migration never runs
/// twice: it finishes before the connection is cached, under the process-wide
/// create lock only.
pub struct Conn {
    // Drop order is reverse of declaration, so `guard` unlocks before `owner`.
    guard: MutexGuard<'static, Connection>,
    #[allow(dead_code)]
    owner: SharedConn,
}

impl Conn {
    fn lock(owner: SharedConn) -> Self {
        // `'static` only lets the guard sit beside the Arc that owns the mutex.
        // `owner` keeps that allocation alive and is dropped after `guard`.
        let guard = unsafe {
            let mutex: &'static Mutex<Connection> = &*Arc::as_ptr(&owner);
            std::mem::transmute::<MutexGuard<'_, Connection>, MutexGuard<'static, Connection>>(
                mutex.lock().unwrap_or_else(|e| e.into_inner()),
            )
        };
        Self { guard, owner }
    }
}

impl Deref for Conn {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.guard
    }
}

impl DerefMut for Conn {
    fn deref_mut(&mut self) -> &mut Connection {
        &mut self.guard
    }
}

fn open_shared(dir: &Path) -> Result<SharedConn> {
    if let Some(shared) = cached(dir) {
        return Ok(shared);
    }
    // Only the first create/migration takes the process-wide lock. A poisoned
    // create lock is not recovered here: two racers must not both migrate.
    let _guard = create_lock().lock().map_err(|_| {
        crate::error::Error::Other("conversation store create lock poisoned".into())
    })?;
    if let Some(shared) = cached(dir) {
        return Ok(shared);
    }
    match open_new(dir) {
        Ok(conn) => Ok(remember(dir, Arc::new(Mutex::new(conn)))),
        Err(e) => {
            forget(dir);
            Err(e)
        }
    }
}

fn open_new(dir: &Path) -> Result<Connection> {
    fs::create_dir_all(dir)?;
    let db = db_path(dir);
    let json = json_path(dir);
    if db.exists() {
        return connect(&db);
    }
    if json.exists() {
        let tmp = dir.join("store.db.tmp");
        let _ = fs::remove_file(&tmp);
        if let Err(e) = migrate_json(&json, &tmp) {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        fs::rename(&tmp, &db)?;
        let _ = fs::remove_file(&json);
        return connect(&db);
    }
    connect(&db)
}

/// Open the project conversation store. One connection is cached per directory;
/// the returned guard locks only that database. A later `open` of the same dir
/// waits for this guard, then sees the same data. Schema migration runs once,
/// before the connection is cached, under the process-wide create lock.
pub fn open(dir: &Path) -> Result<Conn> {
    Ok(Conn::lock(open_shared(dir)?))
}

fn connect(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    init_schema(&conn)?;
    Ok(conn)
}

fn init_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS journeys (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sort_order INTEGER NOT NULL,
            collapsed INTEGER NOT NULL DEFAULT 0,
            color TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            journey_id TEXT REFERENCES journeys(id) ON DELETE SET NULL,
            sort_order INTEGER NOT NULL,
            context_usage TEXT,
            compaction TEXT,
            effort TEXT,
            model TEXT,
            context_window INTEGER,
            permission TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            models_used TEXT,
            instructions TEXT NOT NULL DEFAULT '',
            parent_id TEXT,
            provider_account TEXT
        );
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            sort_order INTEGER NOT NULL,
            role TEXT NOT NULL,
            content TEXT,
            tool_calls TEXT,
            tool_call_id TEXT,
            images TEXT,
            reasoning TEXT,
            duration_ms INTEGER,
            finished_at TEXT,
            reasoning_items TEXT,
            model TEXT,
            error INTEGER
        );
        ",
    )?;
    let version: Option<i64> = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .optional()?
        .flatten();
    if version.unwrap_or(0) < 2 {
        let _ = conn.execute(
            "ALTER TABLE journeys ADD COLUMN color TEXT NOT NULL DEFAULT ''",
            [],
        );
    }
    if version.unwrap_or(0) < 3 {
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN images TEXT", []);
    }
    if version.unwrap_or(0) < 4 {
        let _ = conn.execute("ALTER TABLE conversations ADD COLUMN compaction TEXT", []);
    }
    if version.unwrap_or(0) < 5 {
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN reasoning TEXT", []);
    }
    if version.unwrap_or(0) < 6 {
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN duration_ms INTEGER", []);
    }
    if version.unwrap_or(0) < 7 {
        let _ = conn.execute("ALTER TABLE conversations ADD COLUMN effort TEXT", []);
    }
    if version.unwrap_or(0) < 8 {
        let _ = conn.execute(
            "ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }
    if version.unwrap_or(0) < 9 {
        let _ = conn.execute("ALTER TABLE conversations ADD COLUMN model TEXT", []);
        let _ = conn.execute(
            "ALTER TABLE conversations ADD COLUMN context_window INTEGER",
            [],
        );
        let _ = conn.execute("ALTER TABLE conversations ADD COLUMN permission TEXT", []);
    }
    if version.unwrap_or(0) < 10 {
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN finished_at TEXT", []);
    }
    if version.unwrap_or(0) < 11 {
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN reasoning_items TEXT", []);
    }
    if version.unwrap_or(0) < 12 {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS messages_conv_order ON messages(conversation_id, sort_order, id);",
        )?;
    }
    if version.unwrap_or(0) < 13 {
        let _ = conn.execute("ALTER TABLE conversations ADD COLUMN models_used TEXT", []);
    }
    if version.unwrap_or(0) < 14 {
        let _ = conn.execute("ALTER TABLE messages ADD COLUMN model TEXT", []);
    }
    if version.unwrap_or(0) < 15 {
        let _ = conn.execute(
            "ALTER TABLE conversations ADD COLUMN instructions TEXT NOT NULL DEFAULT ''",
            [],
        );
        let _ = conn.execute("ALTER TABLE conversations ADD COLUMN parent_id TEXT", []);
    }
    if version.unwrap_or(0) < 17 {
        let _ = conn.execute(
            "ALTER TABLE conversations ADD COLUMN provider_account TEXT",
            [],
        );
    }
    if version.unwrap_or(0) < 16 {
        let _ = conn.execute(
            "ALTER TABLE messages ADD COLUMN author_kind TEXT NOT NULL DEFAULT ''",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE messages ADD COLUMN author_name TEXT NOT NULL DEFAULT ''",
            [],
        );
        let _ = conn.execute(
            "ALTER TABLE messages ADD COLUMN author_id TEXT NOT NULL DEFAULT ''",
            [],
        );
    }
    if version != Some(SCHEMA_VERSION) {
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version) VALUES (?1)",
            [SCHEMA_VERSION],
        )?;
    }
    // `error` is not one of the original desktop columns. A failed assistant row still
    // has to round-trip that flag, or a task outcome reads as done.
    let _ = conn.execute("ALTER TABLE messages ADD COLUMN error INTEGER", []);
    // A server database stored each message as one JSON `body` and never stamped a version.
    // A desktop database already has `role`, so this leaves it alone.
    migrate_server_message_bodies(conn)?;
    Ok(())
}

fn message_table_columns(conn: &Connection) -> Result<Vec<String>> {
    let mut stmt = conn.prepare("PRAGMA table_info(messages)")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    let mut names = Vec::new();
    for name in rows {
        names.push(name?);
    }
    Ok(names)
}

/// Split a legacy `messages.body` JSON object into the desktop columns, then drop `body`.
fn migrate_server_message_bodies(conn: &Connection) -> Result<()> {
    let columns = message_table_columns(conn)?;
    let has_body = columns.iter().any(|name| name == "body");
    let has_role = columns.iter().any(|name| name == "role");
    if !has_body || has_role {
        return Ok(());
    }
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let migrated = migrate_server_message_bodies_in(conn);
    match migrated {
        Ok(()) => conn.execute_batch("COMMIT")?,
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(err);
        }
    }
    Ok(())
}

fn migrate_server_message_bodies_in(conn: &Connection) -> Result<()> {
    for column in ["role", "content", "tool_calls", "tool_call_id"] {
        conn.execute(
            &format!("ALTER TABLE messages ADD COLUMN {column} TEXT"),
            [],
        )?;
    }
    let mut stmt = conn.prepare("SELECT id, body FROM messages")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut pending = Vec::new();
    for row in rows {
        pending.push(row?);
    }
    drop(stmt);
    for (id, body) in pending {
        let cols = match serde_json::from_str::<Value>(&body) {
            Ok(value) => message_columns(&value)?,
            Err(_) => MessageColumns {
                role: "user".into(),
                content_text: Some(body),
                tool_calls: None,
                tool_call_id: None,
                images: None,
                reasoning: None,
                duration_ms: None,
                finished_at: None,
                reasoning_items: None,
                model: None,
                error: None,
                author_kind: String::new(),
                author_name: String::new(),
                author_id: String::new(),
            },
        };
        conn.execute(
            "UPDATE messages SET role = ?1, content = ?2, tool_calls = ?3, tool_call_id = ?4,
             images = ?5, reasoning = ?6, duration_ms = ?7, finished_at = ?8,
             reasoning_items = ?9, model = ?10, error = ?11,
             author_kind = ?12, author_name = ?13, author_id = ?14
             WHERE id = ?15",
            params![
                cols.role,
                cols.content_text,
                cols.tool_calls,
                cols.tool_call_id,
                cols.images,
                cols.reasoning,
                cols.duration_ms,
                cols.finished_at,
                cols.reasoning_items,
                cols.model,
                cols.error,
                cols.author_kind,
                cols.author_name,
                cols.author_id,
                id,
            ],
        )?;
    }
    conn.execute_batch("ALTER TABLE messages DROP COLUMN body")?;
    Ok(())
}

fn migrate_json(json: &Path, db_path: &Path) -> Result<()> {
    let data = fs::read_to_string(json)?;
    let rows: Vec<Conversation> = if data.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(&data)?
    };
    let conn = connect(db_path)?;
    for (i, row) in rows.iter().enumerate() {
        insert_conversation(&conn, row, i as i64)?;
    }
    Ok(())
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// `0` leaves the stored login alone. `1` clears it to Default. `2` sets `id`.
fn account_save(value: &Option<String>) -> (i64, Option<String>) {
    match value {
        None => (0, None),
        Some(text) => {
            let text = text.trim();
            if text.is_empty() || text == "default" {
                (1, None)
            } else {
                (2, Some(text.to_string()))
            }
        }
    }
}

fn stored_account(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty() && text != "default")
}

fn insert_conversation(conn: &Connection, conv: &Conversation, sort_order: i64) -> Result<()> {
    let usage = conv
        .context_usage
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let compaction = conv
        .compaction
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let effort = conv
        .effort
        .as_ref()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let model = conv
        .model
        .as_ref()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let permission = conv
        .permission
        .as_ref()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let context_window = conv.context_window.filter(|value| *value > 0);
    let provider_account = match account_save(&conv.provider_account) {
        (2, id) => id,
        _ => None,
    };
    conn.execute(
        "INSERT INTO conversations (id, title, created_at, updated_at, kind, journey_id, sort_order, context_usage, compaction, effort, model, context_window, permission, archived, models_used, instructions, parent_id, provider_account)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            conv.id,
            conv.title,
            conv.created_at,
            conv.updated_at,
            if conv.kind.is_empty() {
                "chat".to_string()
            } else {
                conv.kind.clone()
            },
            conv.journey_id,
            sort_order,
            usage,
            compaction,
            effort,
            model,
            context_window.map(|value| value as i64),
            permission,
            if conv.archived { 1 } else { 0 },
            models_used_for_save(conv),
            conv.instructions.trim(),
            conv.parent_id.as_deref().map(str::trim).filter(|value| !value.is_empty()),
            provider_account,
        ],
    )?;
    replace_messages(conn, &conv.id, &conv.messages)?;
    Ok(())
}

/// The client writes this when a prompt is sent.
/// An empty list leaves the stored column alone, so a composer pick cannot move it.
pub(super) fn models_used_for_save(conv: &Conversation) -> Option<String> {
    models_used_to_db(&conv.models_used)
}

fn message_columns(msg: &Value) -> Result<MessageColumns> {
    let role = msg
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("user")
        .to_string();
    let content = msg.get("content").cloned();
    let content_text = match content {
        Some(Value::String(s)) => Some(s),
        Some(other) => Some(other.to_string()),
        None => None,
    };
    let tool_calls = msg
        .get("tool_calls")
        .map(|v| serde_json::to_string(v))
        .transpose()?;
    let tool_call_id = msg
        .get("tool_call_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let images = msg
        .get("images")
        .filter(|v| !v.is_null())
        .map(serde_json::to_string)
        .transpose()?;
    let reasoning = msg
        .get("reasoning")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|text| !text.trim().is_empty());
    let duration_ms = msg
        .get("durationMs")
        .and_then(Value::as_i64)
        .filter(|ms| *ms >= 0);
    let finished_at = msg
        .get("finishedAt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let reasoning_items = msg
        .get("reasoning_items")
        .filter(|value| value.as_array().is_some_and(|rows| !rows.is_empty()))
        .map(serde_json::to_string)
        .transpose()?;
    let model = message_model(msg);
    let error = msg
        .get("error")
        .and_then(Value::as_bool)
        .filter(|flag| *flag)
        .map(|_| 1);
    Ok(MessageColumns {
        role,
        content_text,
        tool_calls,
        tool_call_id,
        images,
        reasoning,
        duration_ms,
        finished_at,
        reasoning_items,
        model,
        error,
        author_kind: author_text(msg, "author_kind"),
        author_name: author_text(msg, "author_name"),
        author_id: author_text(msg, "author_id"),
    })
}

fn author_text(msg: &Value, key: &str) -> String {
    msg.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn message_model(msg: &Value) -> Option<String> {
    if msg.get("error").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    msg.get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

struct MessageColumns {
    role: String,
    content_text: Option<String>,
    tool_calls: Option<String>,
    tool_call_id: Option<String>,
    images: Option<String>,
    reasoning: Option<String>,
    duration_ms: Option<i64>,
    finished_at: Option<String>,
    reasoning_items: Option<String>,
    model: Option<String>,
    error: Option<i64>,
    author_kind: String,
    author_name: String,
    author_id: String,
}

fn insert_message(
    stmt: &mut rusqlite::Statement<'_>,
    conversation_id: &str,
    sort_order: i64,
    msg: &Value,
) -> Result<()> {
    let cols = message_columns(msg)?;
    stmt.execute(params![
        conversation_id,
        sort_order,
        cols.role,
        cols.content_text,
        cols.tool_calls,
        cols.tool_call_id,
        cols.images,
        cols.reasoning,
        cols.duration_ms,
        cols.finished_at,
        cols.reasoning_items,
        cols.model,
        cols.error,
        cols.author_kind,
        cols.author_name,
        cols.author_id,
    ])?;
    Ok(())
}

fn replace_messages(conn: &Connection, conversation_id: &str, messages: &[Value]) -> Result<()> {
    replace_messages_from(conn, conversation_id, messages, 0)
}

/// Delete rows at `from_index` and after, then insert `messages[from_index..]`.
pub(super) fn replace_messages_from(
    conn: &Connection,
    conversation_id: &str,
    messages: &[Value],
    from_index: usize,
) -> Result<()> {
    conn.execute(
        "DELETE FROM messages WHERE conversation_id = ?1 AND sort_order >= ?2",
        params![conversation_id, from_index as i64],
    )?;
    if from_index >= messages.len() {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "INSERT INTO messages (conversation_id, sort_order, role, content, tool_calls, tool_call_id, images, reasoning, duration_ms, finished_at, reasoning_items, model, error, author_kind, author_name, author_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
    )?;
    for (i, msg) in messages.iter().enumerate().skip(from_index) {
        insert_message(&mut stmt, conversation_id, i as i64, msg)?;
    }
    Ok(())
}

/// Keep messages that already match. An append or a last-row edit only reads the boundary row.
/// A difference before that boundary still walks the stored bodies.
fn sync_messages(conn: &Connection, conversation_id: &str, messages: &[Value]) -> Result<()> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1",
        [conversation_id],
        |row| row.get(0),
    )?;
    let stored_len = usize::try_from(count).unwrap_or(0);
    if stored_len > 0 && messages.len() >= stored_len {
        let boundary = stored_len - 1;
        if let Some(stored) = load_message_at(conn, conversation_id, boundary as i64)? {
            if message_same(&stored, &messages[boundary]) {
                if messages.len() == stored_len {
                    return Ok(());
                }
                return replace_messages_from(conn, conversation_id, messages, stored_len);
            }
            // The last stored row differs. Confirm the row before it still matches
            // before rewriting only the tail. One stored row has no earlier row.
            if messages.len() == stored_len {
                let prefix_holds = if boundary == 0 {
                    true
                } else {
                    load_message_at(conn, conversation_id, (boundary - 1) as i64)?
                        .is_some_and(|before| message_same(&before, &messages[boundary - 1]))
                };
                if prefix_holds {
                    return replace_messages_from(conn, conversation_id, messages, boundary);
                }
            }
        }
    }
    let stored = load_messages(conn, conversation_id)?;
    let mut prefix = 0;
    while prefix < stored.len()
        && prefix < messages.len()
        && message_same(&stored[prefix], &messages[prefix])
    {
        prefix += 1;
    }
    if prefix == stored.len() && prefix == messages.len() {
        return Ok(());
    }
    replace_messages_from(conn, conversation_id, messages, prefix)
}

/// The same fields `load_messages` keeps, so a JSON key-order change is not a rewrite.
fn message_same(stored: &Value, incoming: &Value) -> bool {
    fn text_field(msg: &Value, key: &str) -> Option<String> {
        match msg.get(key) {
            Some(Value::String(text)) => Some(text.clone()),
            Some(other) if key == "content" => Some(other.to_string()),
            _ => None,
        }
    }
    if stored.get("role").and_then(Value::as_str) != incoming.get("role").and_then(Value::as_str) {
        return false;
    }
    if text_field(stored, "content") != text_field(incoming, "content") {
        return false;
    }
    if stored.get("tool_call_id").and_then(Value::as_str)
        != incoming.get("tool_call_id").and_then(Value::as_str)
    {
        return false;
    }
    if canonical_json(stored.get("tool_calls")) != canonical_json(incoming.get("tool_calls")) {
        return false;
    }
    if canonical_json(stored.get("images")) != canonical_json(incoming.get("images")) {
        return false;
    }
    let reasoning = |msg: &Value| {
        msg.get("reasoning")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    if reasoning(stored) != reasoning(incoming) {
        return false;
    }
    if reasoning_items_key(stored) != reasoning_items_key(incoming) {
        return false;
    }
    let duration = |msg: &Value| {
        msg.get("durationMs")
            .and_then(Value::as_i64)
            .filter(|ms| *ms >= 0)
    };
    if duration(stored) != duration(incoming) {
        return false;
    }
    if message_model(stored) != message_model(incoming) {
        return false;
    }
    let failed = |msg: &Value| msg.get("error").and_then(Value::as_bool) == Some(true);
    if failed(stored) != failed(incoming) {
        return false;
    }
    let finished = |msg: &Value| {
        msg.get("finishedAt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    if finished(stored) != finished(incoming) {
        return false;
    }
    author_text(stored, "author_kind") == author_text(incoming, "author_kind")
        && author_text(stored, "author_name") == author_text(incoming, "author_name")
        && author_text(stored, "author_id") == author_text(incoming, "author_id")
}

fn reasoning_items_key(msg: &Value) -> Option<String> {
    let value = msg.get("reasoning_items")?;
    if value.is_null() || value.as_array().is_some_and(|rows| rows.is_empty()) {
        return None;
    }
    canonical_json(Some(value))
}

/// Stable JSON. `Value` equality and `Display` both keep object key order.
fn canonical_json(value: Option<&Value>) -> Option<String> {
    fn write(out: &mut String, value: &Value) {
        match value {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                out.push('{');
                for (i, key) in keys.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).unwrap_or_default());
                    out.push(':');
                    write(out, &map[*key]);
                }
                out.push('}');
            }
            Value::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write(out, item);
                }
                out.push(']');
            }
            other => out.push_str(&other.to_string()),
        }
    }
    let value = value.filter(|value| !value.is_null())?;
    let mut out = String::new();
    write(&mut out, value);
    Some(out)
}

type MessageRow = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
    String,
    String,
    String,
);

fn message_from_row(row: MessageRow) -> Result<Value> {
    let (
        role,
        content,
        tool_calls,
        tool_call_id,
        images,
        reasoning,
        duration_ms,
        finished_at,
        reasoning_items,
        model,
        error,
        author_kind,
        author_name,
        author_id,
    ) = row;
    let mut obj = serde_json::Map::new();
    obj.insert("role".into(), Value::String(role));
    if let Some(text) = content {
        obj.insert("content".into(), Value::String(text));
    }
    if let Some(raw) = tool_calls {
        obj.insert("tool_calls".into(), serde_json::from_str(&raw)?);
    }
    if let Some(id) = tool_call_id {
        obj.insert("tool_call_id".into(), Value::String(id));
    }
    if let Some(raw) = images {
        if !raw.trim().is_empty() {
            obj.insert("images".into(), serde_json::from_str(&raw)?);
        }
    }
    if let Some(text) = reasoning.filter(|value| !value.trim().is_empty()) {
        obj.insert("reasoning".into(), Value::String(text));
    }
    if let Some(ms) = duration_ms.filter(|value| *value >= 0) {
        obj.insert("durationMs".into(), Value::from(ms));
    }
    if let Some(text) = finished_at.filter(|value| !value.trim().is_empty()) {
        obj.insert("finishedAt".into(), Value::String(text));
    }
    if let Some(raw) = reasoning_items.filter(|value| !value.trim().is_empty()) {
        if let Some(parsed) = serde_json::from_str::<Value>(&raw).ok() {
            if parsed.as_array().is_some_and(|rows| !rows.is_empty()) {
                obj.insert("reasoning_items".into(), parsed);
            }
        }
    }
    if let Some(text) = model.filter(|value| !value.trim().is_empty()) {
        obj.insert("model".into(), Value::String(text));
    }
    if error == Some(1) {
        obj.insert("error".into(), Value::Bool(true));
    }
    obj.insert("author_kind".into(), Value::String(author_kind));
    obj.insert("author_name".into(), Value::String(author_name));
    obj.insert("author_id".into(), Value::String(author_id));
    Ok(Value::Object(obj))
}

fn map_message_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MessageRow> {
    Ok((
        row.get::<_, String>(0)?,
        row.get::<_, Option<String>>(1)?,
        row.get::<_, Option<String>>(2)?,
        row.get::<_, Option<String>>(3)?,
        row.get::<_, Option<String>>(4)?,
        row.get::<_, Option<String>>(5)?,
        row.get::<_, Option<i64>>(6)?,
        row.get::<_, Option<String>>(7)?,
        row.get::<_, Option<String>>(8)?,
        row.get::<_, Option<String>>(9)?,
        row.get::<_, Option<i64>>(10)?,
        row.get::<_, String>(11)?,
        row.get::<_, String>(12)?,
        row.get::<_, String>(13)?,
    ))
}

const MESSAGE_COLUMNS: &str = "role, content, tool_calls, tool_call_id, images, reasoning, duration_ms, finished_at, reasoning_items, model, error, author_kind, author_name, author_id";

fn load_message_at(
    conn: &Connection,
    conversation_id: &str,
    sort_order: i64,
) -> Result<Option<Value>> {
    let row = conn
        .query_row(
            &format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages
             WHERE conversation_id = ?1 AND sort_order = ?2 ORDER BY id ASC LIMIT 1"
            ),
            params![conversation_id, sort_order],
            map_message_row,
        )
        .optional()?;
    row.map(message_from_row).transpose()
}

/// The last `message_limit` rows. One user turn can hold hundreds of tool messages,
/// so a turn count still loads the whole chat.
pub(super) fn load_messages_tail(
    conn: &Connection,
    conversation_id: &str,
    message_limit: u32,
) -> Result<Vec<Value>> {
    if message_limit == 0 {
        return load_messages(conn, conversation_id);
    }
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages WHERE conversation_id = ?1",
        [conversation_id],
        |row| row.get(0),
    )?;
    if count <= i64::from(message_limit) {
        return load_messages(conn, conversation_id);
    }
    let offset = i64::from(message_limit.saturating_sub(1));
    let start: Option<i64> = conn
        .query_row(
            "SELECT sort_order FROM messages
             WHERE conversation_id = ?1
             ORDER BY sort_order DESC, id DESC
             LIMIT 1 OFFSET ?2",
            params![conversation_id, offset],
            |row| row.get(0),
        )
        .optional()?;
    let Some(start) = start else {
        return load_messages(conn, conversation_id);
    };
    load_messages_from(conn, conversation_id, start)
}

fn load_messages_from(
    conn: &Connection,
    conversation_id: &str,
    min_sort: i64,
) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages
         WHERE conversation_id = ?1 AND sort_order >= ?2 ORDER BY sort_order ASC, id ASC"
    ))?;
    let rows = stmt.query_map(params![conversation_id, min_sort], map_message_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(message_from_row(row?)?);
    }
    Ok(out)
}

fn load_messages(conn: &Connection, conversation_id: &str) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages
         WHERE conversation_id = ?1 ORDER BY sort_order ASC, id ASC"
    ))?;
    let rows = stmt.query_map([conversation_id], map_message_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(message_from_row(row?)?);
    }
    Ok(out)
}

fn parse_usage(raw: Option<String>) -> Result<Option<ChatUsage>> {
    match raw {
        Some(text) if !text.trim().is_empty() => Ok(Some(serde_json::from_str(&text)?)),
        _ => Ok(None),
    }
}

fn parse_compaction(raw: Option<String>) -> Result<Option<Compaction>> {
    match raw {
        Some(text) if !text.trim().is_empty() => Ok(Some(serde_json::from_str(&text)?)),
        _ => Ok(None),
    }
}

fn row_to_conversation(
    id: String,
    title: String,
    created_at: String,
    updated_at: String,
    kind: String,
    journey_id: Option<String>,
    sort_order: i64,
    usage: Option<String>,
    compaction: Option<String>,
    effort: Option<String>,
    model: Option<String>,
    context_window: Option<i64>,
    permission: Option<String>,
    archived: bool,
    messages: Vec<Value>,
    models_used: Option<String>,
    instructions: String,
    parent_id: Option<String>,
    provider_account: Option<String>,
) -> Result<Conversation> {
    Ok(Conversation {
        id,
        title,
        created_at,
        updated_at,
        kind: if kind.is_empty() { "chat".into() } else { kind },
        messages,
        context_usage: parse_usage(usage)?,
        compaction: parse_compaction(compaction)?,
        journey_id,
        sort_order,
        effort: effort.filter(|value| !value.trim().is_empty()),
        model: model.filter(|value| !value.trim().is_empty()),
        context_window: context_window
            .and_then(|value| u64::try_from(value).ok())
            .filter(|value| *value > 0),
        permission: permission.filter(|value| !value.trim().is_empty()),
        archived,
        models_used: models_used_from_db(models_used),
        instructions: instructions.trim().to_string(),
        parent_id: parent_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
        provider_account: stored_account(provider_account),
    })
}

fn next_sort(conn: &Connection, journey_id: Option<&str>) -> Result<i64> {
    let min: Option<i64> = if let Some(jid) = journey_id {
        conn.query_row(
            "SELECT MIN(sort_order) FROM conversations WHERE journey_id = ?1",
            [jid],
            |row| row.get(0),
        )?
    } else {
        let conv_min: Option<i64> = conn.query_row(
            "SELECT MIN(sort_order) FROM conversations WHERE journey_id IS NULL",
            [],
            |row| row.get(0),
        )?;
        let journey_min: Option<i64> =
            conn.query_row("SELECT MIN(sort_order) FROM journeys", [], |row| row.get(0))?;
        match (conv_min, journey_min) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    };
    Ok(min.map(|n| n - 1).unwrap_or(0))
}

fn max_sort(conn: &Connection, journey_id: Option<&str>) -> Result<i64> {
    let max: Option<i64> = if let Some(jid) = journey_id {
        conn.query_row(
            "SELECT MAX(sort_order) FROM conversations WHERE journey_id = ?1",
            [jid],
            |row| row.get(0),
        )?
    } else {
        let conv_max: Option<i64> = conn.query_row(
            "SELECT MAX(sort_order) FROM conversations WHERE journey_id IS NULL",
            [],
            |row| row.get(0),
        )?;
        let journey_max: Option<i64> =
            conn.query_row("SELECT MAX(sort_order) FROM journeys", [], |row| row.get(0))?;
        match (conv_max, journey_max) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    };
    Ok(max.unwrap_or(-1))
}

mod conversations;
pub use conversations::clip_sidebar_line;
mod journeys;

pub use conversations::{
    conversation_summary, delete_conversation, get_conversation, get_conversation_head,
    get_conversation_tail, list_conversation_summaries, list_conversations, reorder_conversations,
    save_conversation, save_conversation_suffix_with_usage, set_archived,
    set_conversation_archived, set_conversation_compaction, set_conversation_model,
    set_conversation_title,
};
pub use journeys::{
    create_journey, delete_journey, get_knowledge, list_journeys, move_conversation,
    rename_journey, reorder_sidebar, save_knowledge, set_journey_collapsed, set_journey_color,
    update_knowledge,
};

#[cfg(test)]
mod tests;
