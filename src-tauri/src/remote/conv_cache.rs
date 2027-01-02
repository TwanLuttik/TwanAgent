//! A bounded copy of server conversations, scoped per server.
//!
//! Rows are the server's exact copy, so the next read only asks for what
//! changed. Only conversation content is stored. A transcript that carries a
//! credential is shown but not kept.

use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use twanagent_service::conv_sync::{self, Delta, Hashes};
use twanagent_service::turn_stream::FEATURE_DELTA;
use twanagent_service::Conversation;

use super::socket::Target;
use crate::error::{Error, Result};

const MAX_BYTES: i64 = 256 * 1024 * 1024;
const MAX_ENTRY: i64 = 32 * 1024 * 1024;
const MAX_ROWS: i64 = 400;

/// Which server and project a cached row belongs to.
#[derive(Clone, Debug)]
pub struct Scope {
    pub server: String,
    pub machine: String,
    pub project: String,
    pub mount: String,
}

pub fn ensure(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS remote_conv_cache (
            server_id TEXT NOT NULL,
            machine_id TEXT NOT NULL,
            project TEXT NOT NULL,
            id TEXT NOT NULL,
            mount TEXT NOT NULL,
            body TEXT NOT NULL,
            size INTEGER NOT NULL,
            used INTEGER NOT NULL,
            superseded INTEGER NOT NULL DEFAULT 0,
            hashes BLOB,
            PRIMARY KEY (server_id, project, id)
        );
        CREATE INDEX IF NOT EXISTS remote_conv_cache_id ON remote_conv_cache(id);",
    )?;
    // A table from an earlier development build lacks these columns.
    if conn.prepare("SELECT superseded, hashes FROM remote_conv_cache LIMIT 0").is_err() {
        if conn.prepare("SELECT superseded FROM remote_conv_cache LIMIT 0").is_err() {
            conn.execute("ALTER TABLE remote_conv_cache ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0", [])?;
        }
        if conn.prepare("SELECT hashes FROM remote_conv_cache LIMIT 0").is_err() {
            conn.execute("ALTER TABLE remote_conv_cache ADD COLUMN hashes BLOB", [])?;
        }
    }
    Ok(())
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_micros() as i64)
}

fn key(mount: &str) -> String {
    crate::appdb::project_key_public(mount)
}

pub fn scope_for(conn: &Connection, mount: &str) -> Option<Scope> {
    let project = super::config::remote_project_by_mount(conn, Path::new(mount)).ok()??;
    let machine = super::config::machine_by_id(conn, &project.machine_id).ok()??;
    let server = super::agent_server::server_by_host(conn, &machine.host, machine.port).ok()??;
    Some(Scope { server: server.id, machine: machine.id, project: project.remote_path, mount: project.mount_path })
}

fn parse(body: &str) -> Option<Conversation> {
    serde_json::from_str(body).ok()
}

fn get(conn: &Connection, scope: &Scope, id: &str) -> Option<Conversation> {
    ensure(conn).ok()?;
    let body: String = conn
        .query_row(
            "SELECT body FROM remote_conv_cache WHERE server_id = ?1 AND project = ?2 AND id = ?3",
            params![scope.server, scope.project, id],
            |row| row.get(0),
        )
        .optional()
        .ok()??;
    let row = parse(&body).filter(|row| row.id == id);
    if row.is_none() {
        forget(conn, scope, id);
    }
    row
}

/// The cached copy with the digests stored beside it.
pub fn get_hashed(conn: &Connection, scope: &Scope, id: &str) -> Option<(Conversation, Hashes)> {
    ensure(conn).ok()?;
    let (body, stored): (String, Option<Vec<u8>>) = conn
        .query_row(
            "SELECT body, hashes FROM remote_conv_cache WHERE server_id = ?1 AND project = ?2 AND id = ?3",
            params![scope.server, scope.project, id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .ok()??;
    let Some(row) = parse(&body).filter(|row| row.id == id) else {
        forget(conn, scope, id);
        return None;
    };
    let hashes = stored
        .and_then(|bytes| Hashes::from_bytes(&bytes, row.messages.len()))
        .unwrap_or_else(|| Hashes::of(&row.messages));
    Some((row, hashes))
}

/// The copy for a project on this desktop.
pub fn for_mount(conn: &Connection, mount: &str, id: &str) -> Option<Conversation> {
    let at = key(mount);
    if let Some((_, row)) = withheld().iter().find(|(held, row)| *held == at && row.id == id) {
        return Some(row.clone());
    }
    ensure(conn).ok()?;
    let any: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM remote_conv_cache WHERE id = ?1 AND superseded = 0)", [id], |r| r.get(0))
        .ok()?;
    if !any {
        return None;
    }
    shown(conn, &scope_for(conn, mount)?, id)
}

fn shown(conn: &Connection, scope: &Scope, id: &str) -> Option<Conversation> {
    let superseded: bool = conn
        .query_row(
            "SELECT superseded FROM remote_conv_cache WHERE server_id = ?1 AND project = ?2 AND id = ?3",
            params![scope.server, scope.project, id],
            |row| row.get(0),
        )
        .optional()
        .ok()??;
    if superseded {
        return None;
    }
    get(conn, scope, id)
}

/// The older copy of this chat was just written. When it differs, readers see
/// that one until the next sync. This row stays as the base for that sync.
pub fn supersede(conn: &Connection, mount: &str, row: &Conversation) {
    volatile().retain(|(_, held)| held.id != row.id || held == row);
    if ensure(conn).is_err() {
        return;
    }
    let held: Option<String> = conn
        .query_row(
            "SELECT body FROM remote_conv_cache WHERE mount = ?1 AND id = ?2 AND superseded = 0",
            params![key(mount), row.id],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(held) = held else {
        return;
    };
    let same = parse(&held).is_some_and(|mut held| {
        if held.kind.is_empty() {
            held.kind = "chat".into();
        }
        held == *row
    });
    if !same {
        let _ = conn.execute(
            "UPDATE remote_conv_cache SET superseded = 1 WHERE mount = ?1 AND id = ?2",
            params![key(mount), row.id],
        );
    }
}

/// Chats that may not go to disk. Readers by id still need the last few.
fn volatile() -> std::sync::MutexGuard<'static, Vec<(String, Conversation)>> {
    static HELD: std::sync::Mutex<Vec<(String, Conversation)>> = std::sync::Mutex::new(Vec::new());
    HELD.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn by_id(conn: &Connection, id: &str) -> Option<Conversation> {
    if let Some((_, row)) = withheld().iter().find(|(_, row)| row.id == id.trim()) {
        return Some(row.clone());
    }
    if let Some((_, row)) = volatile().iter().find(|(_, row)| row.id == id.trim()) {
        return Some(row.clone());
    }
    ensure(conn).ok()?;
    let body: String = conn
        .query_row(
            "SELECT body FROM remote_conv_cache WHERE id = ?1 AND superseded = 0 ORDER BY used DESC LIMIT 1",
            [id.trim()],
            |row| row.get(0),
        )
        .optional()
        .ok()??;
    parse(&body)
}

fn token_run(rest: &str, min: usize) -> bool {
    rest.bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
        .take(min)
        .count()
        >= min
}

/// True when the text holds one of `secrets` or a recognizable key.
fn holds_secret(body: &str, secrets: &[&str]) -> bool {
    for secret in secrets.iter().map(|s| s.trim()).filter(|s| s.len() >= 8) {
        let escaped = serde_json::to_string(secret).unwrap_or_default();
        let escaped = escaped.trim_matches('"');
        if body.contains(secret) || (!escaped.is_empty() && escaped != secret && body.contains(escaped)) {
            return true;
        }
    }
    if body.contains("PRIVATE KEY-----") {
        return true;
    }
    const PREFIXES: [(&str, usize); 9] = [
        ("sk-", 32),
        ("xai-", 40),
        ("ghp_", 30),
        ("gho_", 30),
        ("github_pat_", 40),
        ("glpat-", 20),
        ("xoxb-", 20),
        ("xoxp-", 20),
        ("AKIA", 16),
    ];
    PREFIXES.iter().any(|(prefix, min)| {
        body.match_indices(prefix).any(|(at, _)| {
            let before = body[..at].bytes().last();
            let escaped_break = at >= 2 && body.as_bytes()[at - 2] == b'\\';
            let starts = escaped_break || !before.is_some_and(|b| b.is_ascii_alphanumeric());
            starts && token_run(&body[at + prefix.len()..], *min)
        })
    })
}

/// Credentials this process used to reach servers. Only ever in memory.
fn known_secrets() -> std::sync::MutexGuard<'static, HashSet<String>> {
    static KNOWN: std::sync::OnceLock<std::sync::Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    KNOWN.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// Keep this credential out of every copy written from now on.
pub fn note_secret(secret: &str) {
    let secret = secret.trim();
    if secret.len() >= 8 {
        let mut known = known_secrets();
        if !known.contains(secret) {
            known.insert(secret.to_string());
        }
    }
}

/// Full copies of captains whose transcript may not go to disk, by project.
fn withheld() -> std::sync::MutexGuard<'static, Vec<(String, Conversation)>> {
    static HELD: std::sync::Mutex<Vec<(String, Conversation)>> = std::sync::Mutex::new(Vec::new());
    HELD.lock().unwrap_or_else(|e| e.into_inner())
}

const MAX_WITHHELD: usize = 16;

/// Write the older copy of a server chat. A captain transcript with a credential
/// stays in memory, and disk keeps only its settings. `newer` is false when the
/// same read just filled this cache.
pub fn keep_copy(conn: &Connection, mount: &str, row: &Conversation, newer: bool) {
    let at = key(mount);
    withheld().retain(|(held, old)| !(*held == at && old.id == row.id));
    if row.kind == "captain" {
        let Ok(body) = serde_json::to_string(row) else {
            return;
        };
        let known: Vec<String> = known_secrets().iter().cloned().collect();
        let secrets: Vec<&str> = known.iter().map(String::as_str).collect();
        if holds_secret(&body, &secrets) {
            supersede(conn, mount, row);
            let mut head = row.clone();
            head.messages.clear();
            head.compaction = None;
            if serde_json::to_string(&head).is_ok_and(|head| !holds_secret(&head, &secrets)) {
                let _ = crate::appdb::save_sidebar_transcript(conn, mount, &head);
            } else {
                let _ = conn.execute(
                    "DELETE FROM sidebar_transcripts WHERE project_path = ?1 AND id = ?2",
                    params![at, row.id],
                );
            }
            let mut held = withheld();
            held.insert(0, (at, row.clone()));
            held.truncate(MAX_WITHHELD);
            return;
        }
    }
    if crate::appdb::save_sidebar_transcript(conn, mount, row).is_ok() && newer {
        supersede(conn, mount, row);
    }
}

#[cfg(test)]
pub fn put(conn: &Connection, scope: &Scope, row: &Conversation, secrets: &[&str]) {
    let _ = put_within(conn, scope, row, secrets, MAX_BYTES, MAX_ROWS);
}

#[cfg(test)]
fn put_within(conn: &Connection, scope: &Scope, row: &Conversation, secrets: &[&str], max: i64, rows: i64) -> Result<()> {
    store(conn, scope, row, &Hashes::of(&row.messages), secrets, max, rows)
}

fn store(conn: &Connection, scope: &Scope, row: &Conversation, hashes: &Hashes, secrets: &[&str], max: i64, rows: i64) -> Result<()> {
    ensure(conn)?;
    let body = serde_json::to_string(row)?;
    let size = body.len() as i64;
    // A read that was in flight must not bring back a removed server's rows.
    let alive: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_servers WHERE id = ?1)",
        [&scope.server],
        |r| r.get(0),
    )?;
    volatile().retain(|(server, held)| !(*server == scope.server && held.id == row.id));
    if !alive || size > MAX_ENTRY.min(max) || holds_secret(&body, secrets) {
        forget(conn, scope, &row.id);
        if alive {
            let mut held = volatile();
            held.insert(0, (scope.server.clone(), row.clone()));
            held.truncate(8);
        }
        return Ok(());
    }
    conn.execute(
        "INSERT OR REPLACE INTO remote_conv_cache (server_id, machine_id, project, id, mount, body, size, used, hashes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![scope.server, scope.machine, scope.project, row.id, key(&scope.mount), body, size, now(), hashes.to_bytes()],
    )?;
    evict(conn, max, rows)
}

fn touch(conn: &Connection, scope: &Scope, id: &str) {
    let _ = conn.execute(
        "UPDATE remote_conv_cache SET used = ?4, superseded = 0 WHERE server_id = ?1 AND project = ?2 AND id = ?3",
        params![scope.server, scope.project, id, now()],
    );
}

fn evict(conn: &Connection, max: i64, rows: i64) -> Result<()> {
    let (mut bytes, mut count): (i64, i64) = conn.query_row(
        "SELECT COALESCE(SUM(size), 0), COUNT(*) FROM remote_conv_cache",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if bytes <= max && count <= rows {
        return Ok(());
    }
    let mut stmt = conn.prepare("SELECT rowid, size FROM remote_conv_cache ORDER BY used ASC, rowid ASC")?;
    let oldest = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (rowid, size) in oldest {
        if bytes <= max && count <= rows {
            break;
        }
        conn.execute("DELETE FROM remote_conv_cache WHERE rowid = ?1", [rowid])?;
        bytes -= size;
        count -= 1;
    }
    Ok(())
}

/// The older, unbounded copy of this chat is replaced by this cache.
pub fn drop_legacy_row(conn: &Connection, scope: &Scope, id: &str) {
    let _ = conn.execute(
        "DELETE FROM sidebar_transcripts WHERE project_path = ?1 AND id = ?2",
        params![key(&scope.mount), id],
    );
}

pub fn forget(conn: &Connection, scope: &Scope, id: &str) {
    volatile().retain(|(server, held)| !(*server == scope.server && held.id == id));
    if ensure(conn).is_ok() {
        let _ = conn.execute(
            "DELETE FROM remote_conv_cache WHERE server_id = ?1 AND project = ?2 AND id = ?3",
            params![scope.server, scope.project, id],
        );
    }
}

/// Drop one chat of a project on this desktop.
pub fn forget_at(conn: &Connection, mount: &str, id: &str) {
    let at = key(mount);
    withheld().retain(|(held, row)| !(*held == at && row.id == id));
    if ensure(conn).is_ok() {
        let _ = conn.execute("DELETE FROM remote_conv_cache WHERE mount = ?1 AND id = ?2", params![key(mount), id]);
    }
}

/// Chats the server no longer lists were deleted elsewhere.
pub fn retain(conn: &Connection, scope: &Scope, listed: &HashSet<&str>) {
    if ensure(conn).is_err() {
        return;
    }
    let Ok(mut stmt) = conn.prepare("SELECT id FROM remote_conv_cache WHERE server_id = ?1 AND project = ?2") else {
        return;
    };
    let ids: Vec<String> = stmt
        .query_map(params![scope.server, scope.project], |r| r.get(0))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default();
    for id in ids.iter().filter(|id| !listed.contains(id.as_str())) {
        forget(conn, scope, id);
    }
}

fn drop_legacy(conn: &Connection, mount: &str) {
    let at = key(mount);
    withheld().retain(|(held, _)| *held != at);
    let _ = conn.execute("DELETE FROM sidebar_transcripts WHERE project_path = ?1", [key(mount)]);
}

pub fn clear_machine(conn: &Connection, machine: &str) {
    if ensure(conn).is_ok() {
        let _ = conn.execute("DELETE FROM remote_conv_cache WHERE machine_id = ?1", [machine]);
    }
}

pub fn clear_project(conn: &Connection, machine: &str, project: &str) {
    if ensure(conn).is_ok() {
        let _ = conn.execute(
            "DELETE FROM remote_conv_cache WHERE machine_id = ?1 AND project = ?2",
            params![machine, project],
        );
    }
}

/// Called before the server row goes, while its projects can still be found.
pub fn clear_server(conn: &Connection, server: &str) {
    volatile().retain(|(held, _)| held != server);
    if ensure(conn).is_ok() {
        let _ = conn.execute("DELETE FROM remote_conv_cache WHERE server_id = ?1", [server]);
    }
    let found: Option<(String, i64)> = conn
        .query_row("SELECT host, port FROM agent_servers WHERE id = ?1", [server], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .ok()
        .flatten();
    let Some((host, port)) = found else {
        return;
    };
    if let Ok(Some(machine)) = super::config::machine_by_host(conn, &host, port.clamp(0, u16::MAX as i64) as u16) {
        clear_machine_copies(conn, &machine.id);
    }
}

/// Everything cached for a machine the user removed.
pub fn clear_machine_copies(conn: &Connection, machine: &str) {
    clear_machine(conn, machine);
    for project in super::config::list_remote_projects(conn).unwrap_or_default() {
        if project.machine_id == machine {
            drop_legacy(conn, &project.mount_path);
        }
    }
}

pub enum Loaded {
    /// The server is older. The caller reads the whole conversation as before.
    Unsupported,
    Missing,
    Found(Box<Conversation>),
}

/// Read one conversation, fetching only what changed since the cached copy.
pub fn load(data_dir: &Path, scope: &Scope, target: &Target, id: &str, wait: Duration) -> Result<Loaded> {
    load_over(data_dir, scope, target, id, wait, None)
}

/// Rows a followed turn already delivered, with the settings they belong to.
pub type Seen = (Conversation, Hashes);

/// `load`, building on `seen` instead of the older cached copy.
pub fn load_over(
    data_dir: &Path,
    scope: &Scope,
    target: &Target,
    id: &str,
    wait: Duration,
    seen: Option<Seen>,
) -> Result<Loaded> {
    if super::sync_link::supports(target, FEATURE_DELTA, Duration::from_secs(12)) != Some(true) {
        return Ok(Loaded::Unsupported);
    }
    let conn = crate::appdb::open(data_dir)?;
    let secrets = [target.token.as_str(), target.secret.as_deref().unwrap_or("")];
    sync_over(&conn, scope, id, &secrets, seen, |cursor| {
        super::sync_link::call(target, &scope.project, json!({ "op": "conversation", "id": id, "cursor": cursor }), wait)
    })
}

#[cfg(test)]
fn sync_with(
    conn: &Connection,
    scope: &Scope,
    id: &str,
    secrets: &[&str],
    ask: impl FnMut(Value) -> Result<Value>,
) -> Result<Loaded> {
    sync_over(conn, scope, id, secrets, None, ask)
}

fn sync_over(
    conn: &Connection,
    scope: &Scope,
    id: &str,
    secrets: &[&str],
    seen: Option<Seen>,
    mut ask: impl FnMut(Value) -> Result<Value>,
) -> Result<Loaded> {
    let stored = seen.is_none();
    let mut held = seen.or_else(|| get_hashed(conn, scope, id));
    loop {
        let cursor = match &held {
            Some((row, hashes)) => serde_json::to_value(hashes.cursor(row))?,
            None => Value::Null,
        };
        let mut reply = ask(cursor)?;
        if reply.get("missing").and_then(Value::as_bool) == Some(true) {
            forget(conn, scope, id);
            return Ok(Loaded::Missing);
        }
        let delta: Option<Delta> = serde_json::from_value(reply["delta"].take()).ok();
        let had = held.is_some();
        let (mut head, hashes) = match held.take() {
            Some((row, hashes)) => (Some(row), hashes),
            None => (None, Hashes::default()),
        };
        let base = head.as_mut().map(|row| std::mem::take(&mut row.messages)).unwrap_or_default();
        let unchanged = stored
            && delta.as_ref().is_some_and(|d| {
                d.from == base.len() && d.conversation.messages.is_empty() && head.as_ref() == Some(&d.conversation)
            });
        let rebuilt = delta
            .filter(|d| d.conversation.id == id)
            .and_then(|d| conv_sync::apply_hashed(base, hashes, d));
        match rebuilt {
            Some((row, hashes)) => {
                if unchanged {
                    touch(conn, scope, id);
                } else {
                    let _ = store(conn, scope, &row, &hashes, secrets, MAX_BYTES, MAX_ROWS);
                }
                return Ok(Loaded::Found(Box::new(row)));
            }
            None if had => forget(conn, scope, id),
            None => return Err(Error::Other("the server sent an unreadable conversation".into())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> (tempfile::TempDir, impl std::ops::Deref<Target = Connection>) {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::appdb::open(dir.path()).unwrap();
        for (i, s) in ["s1", "s2"].iter().enumerate() {
            conn.execute(
                "INSERT INTO agent_servers (id, name, user, host, port, installed_at) VALUES (?1, ?1, 'u', ?1, ?2, 't')",
                params![s, 22 + i as i64],
            )
            .unwrap();
        }
        (dir, conn)
    }

    fn scope(server: &str) -> Scope {
        Scope { server: server.into(), machine: format!("m-{server}"), project: "/srv".into(), mount: format!("/m/{server}") }
    }

    fn chat(id: &str, texts: &[&str]) -> Conversation {
        let messages: Vec<Value> = texts.iter().map(|t| json!({ "role": "user", "content": t })).collect();
        serde_json::from_value(json!({ "id": id, "title": "t", "created_at": "1", "updated_at": "1", "messages": messages })).unwrap()
    }

    fn serve(row: &Conversation, cursor: Value) -> Value {
        let held = serde_json::from_value(cursor).ok();
        json!({ "delta": conv_sync::delta(row.clone(), held.as_ref()) })
    }

    fn found(loaded: Loaded) -> Conversation {
        match loaded {
            Loaded::Found(row) => *row,
            _ => panic!("expected a conversation"),
        }
    }

    #[test]
    fn a_second_read_is_incremental_and_a_bad_answer_reloads() {
        let (_d, conn) = db();
        let s = scope("s1");
        let one = chat("c", &["a", "b"]);
        let two = chat("c", &["a", "b", "c"]);
        sync_with(&conn, &s, "c", &[], |c| Ok(serve(&one, c))).unwrap();
        let got = sync_with(&conn, &s, "c", &[], |c| {
            let reply = serve(&two, c);
            assert_eq!(reply["delta"]["from"], 2);
            Ok(reply)
        })
        .unwrap();
        assert_eq!(found(got), two);
        let mut asked = Vec::new();
        let got = sync_with(&conn, &s, "c", &[], |c| {
            asked.push(c.is_null());
            let mut reply = serve(&two, c);
            if asked.len() == 1 {
                reply["delta"]["digest"] = json!("bad");
            }
            Ok(reply)
        })
        .unwrap();
        assert_eq!(found(got), two);
        assert_eq!(asked, [false, true]);
        assert!(matches!(sync_with(&conn, &s, "c", &[], |_| Ok(json!({ "missing": true }))).unwrap(), Loaded::Missing));
        assert!(get(&conn, &s, "c").is_none());
    }

    #[test]
    fn rows_seen_in_a_turn_are_not_fetched_again() {
        let (_d, conn) = db();
        let s = scope("s1");
        put(&conn, &s, &chat("c", &["a"]), &[]);
        let now = chat("c", &["a", "b"]);
        let seen = (now.clone(), Hashes::of(&now.messages));
        let got = sync_over(&conn, &s, "c", &[], Some(seen), |c| {
            let reply = serve(&now, c);
            assert_eq!(reply["delta"]["from"], 2);
            Ok(reply)
        })
        .unwrap();
        assert_eq!(found(got), now);
        assert_eq!(get_hashed(&conn, &s, "c"), Some((now.clone(), Hashes::of(&now.messages))));
        conn.execute("UPDATE remote_conv_cache SET hashes = NULL", []).unwrap();
        assert_eq!(get_hashed(&conn, &s, "c"), Some((now.clone(), Hashes::of(&now.messages))));
    }

    #[test]
    fn servers_are_separate_and_removal_clears() {
        let (_d, conn) = db();
        put(&conn, &scope("s1"), &chat("c", &["one"]), &[]);
        put(&conn, &scope("s2"), &chat("c", &["two"]), &[]);
        assert_eq!(get(&conn, &scope("s2"), "c"), Some(chat("c", &["two"])));
        crate::remote::agent_server::delete_server(&conn, "s1").unwrap();
        assert!(get(&conn, &scope("s1"), "c").is_none());
        put(&conn, &scope("s1"), &chat("c", &["late"]), &[]);
        assert!(get(&conn, &scope("s1"), "c").is_none());
        retain(&conn, &scope("s2"), &HashSet::new());
        assert!(get(&conn, &scope("s2"), "c").is_none());
    }

    #[test]
    fn a_newer_legacy_copy_wins_until_the_next_sync() {
        let (_d, conn) = db();
        let s = scope("s1");
        let one = chat("c", &["a", "b"]);
        put(&conn, &s, &one, &[]);
        let mut same = one.clone();
        if same.kind.is_empty() {
            same.kind = "chat".into();
        }
        supersede(&conn, &s.mount, &same);
        assert_eq!(shown(&conn, &s, "c"), Some(one.clone()));
        let mut changed = one.clone();
        changed.model = Some("other".into());
        supersede(&conn, &s.mount, &changed);
        assert!(shown(&conn, &s, "c").is_none());
        assert!(by_id(&conn, "c").is_none());
        let got = sync_with(&conn, &s, "c", &[], |c| {
            let reply = serve(&one, c);
            assert_eq!(reply["delta"]["from"], 2);
            Ok(reply)
        })
        .unwrap();
        assert_eq!(found(got), one);
        assert_eq!(shown(&conn, &s, "c"), Some(one));
    }

    #[test]
    fn a_captain_with_a_credential_stays_off_disk() {
        let (_d, conn) = db();
        let s = scope("s1");
        let mut row = chat("cap-secret", &["clean"]);
        row.kind = "captain".into();
        row.model = Some("m1".into());
        put(&conn, &s, &row, &[]);
        keep_copy(&conn, &s.mount, &row, false);
        let disk = || crate::appdb::sidebar_transcript(&conn, &s.mount, "cap-secret").unwrap().unwrap();
        assert_eq!(disk().messages.len(), 1);

        note_secret("pairing-token-for-test");
        row.messages.push(json!({ "role": "user", "content": "pairing-token-for-test" }));
        keep_copy(&conn, &s.mount, &row, true);
        assert!(disk().messages.is_empty());
        assert_eq!(disk().model.as_deref(), Some("m1"));
        assert_eq!(for_mount(&conn, &s.mount, "cap-secret"), Some(row.clone()));
        assert_eq!(by_id(&conn, "cap-secret"), Some(row.clone()));

        // A move writes the new home before it drops the old one.
        keep_copy(&conn, "/m/other", &row, true);
        forget_at(&conn, &s.mount, "cap-secret");
        assert_eq!(by_id(&conn, "cap-secret"), Some(row.clone()));
        row.messages.truncate(1);
        keep_copy(&conn, "/m/other", &row, true);
        assert!(for_mount(&conn, "/m/other", "cap-secret").is_none());
    }

    #[test]
    fn the_cache_is_bounded_and_keeps_no_credentials() {
        let (_d, conn) = db();
        let s = scope("s1");
        for id in ["a", "b", "c"] {
            put_within(&conn, &s, &chat(id, &["x"]), &[], MAX_BYTES, 2).unwrap();
        }
        assert!(get(&conn, &s, "a").is_none());
        assert!(get(&conn, &s, "c").is_some());
        put(&conn, &s, &chat("c", &["token is hunter2hunter2"]), &["hunter2hunter2"]);
        assert!(get(&conn, &s, "c").is_none());
        put(&conn, &s, &chat("k", &[&format!("line\nsk-{}", "a".repeat(40))]), &[]);
        assert!(get(&conn, &s, "k").is_none());
        assert!(!holds_secret("task-0123456789012345678901234567890123", &[]));
    }
}
