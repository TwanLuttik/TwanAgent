//! Named Claude accounts. Each one is a token the user pasted.
//!
//! The saved Anthropic key (`provider_keys.anthropic`) is not one of these rows.
//! It stays the Default account: saved key, then `ANTHROPIC_API_KEY`, then the CLI.
//! A named account is used for chat only while it is marked in use.

use std::path::Path;

use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use crate::appdb::{self, get_setting, set_setting};
use crate::error::{Error, Result};

const ACTIVE_KEY: &str = "claude.active_account";
pub const DEFAULT_ID: &str = "default";
const LABEL_MAX: usize = 80;
const TOKEN_MIN: usize = 8;
const TOKEN_MAX: usize = 8192;
/// `created_at` has one-second precision and ids are random, so `rowid` keeps insertion order.
const LIST_SQL: &str =
    "SELECT id, label, token FROM claude_accounts ORDER BY created_at ASC, rowid ASC";

/// The account chats should call. `None` means Default, which is resolved elsewhere.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveClaudeAccount {
    pub token: String,
    /// `true` for an OAuth session token (`Authorization: Bearer`). An `sk-ant-api` key is an API key.
    /// A Pro setup token (`sk-ant-oat`) is OAuth, so usage can be read for that login.
    pub via_cli: bool,
    pub label: String,
}

/// What Settings may show. The token itself never leaves the database.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ClaudeAccountView {
    pub id: String,
    pub label: String,
    pub tail: String,
    pub kind: String,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ClaudeAccounts {
    /// `default`, or the id of a named account.
    pub active: String,
    pub saved_key: bool,
    pub accounts: Vec<ClaudeAccountView>,
}

pub fn list_claude_accounts(data_dir: &Path) -> Result<ClaudeAccounts> {
    let conn = appdb::open(data_dir)?;
    list_with(&conn, saved_flag(data_dir))
}

/// Create or update one account. An empty `token` on update keeps the stored token.
/// `use_now` marks it in use. Creating with `use_now` false leaves Default selected.
pub fn save_claude_account(
    data_dir: &Path,
    id: Option<&str>,
    label: &str,
    token: &str,
    use_now: bool,
) -> Result<ClaudeAccounts> {
    let label = clean_label(label)?;
    let mut conn = appdb::open(data_dir)?;
    let tx = conn
        .transaction()
        .map_err(|err| Error::Other(err.to_string()))?;
    let id = match id.map(str::trim).filter(|id| !id.is_empty()) {
        None => {
            let token = clean_token(token, true)?;
            let id = uuid::Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO claude_accounts (id, label, token, kind, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, label, token, kind_of(&token), now_iso()],
            )?;
            id
        }
        Some(id) => {
            if !id_ok(id) {
                return Err(Error::Other("That Claude account is not saved.".into()));
            }
            let stored = account_token(&tx, id)?;
            let token = if token.trim().is_empty() {
                stored
            } else {
                clean_token(token, true)?
            };
            let updated = tx.execute(
                "UPDATE claude_accounts SET label = ?1, token = ?2, kind = ?3 WHERE id = ?4",
                params![label, token, kind_of(&token), id],
            )?;
            if updated == 0 {
                return Err(Error::Other("That Claude account is not saved.".into()));
            }
            id.to_string()
        }
    };
    if use_now {
        set_setting(&tx, ACTIVE_KEY, &id)?;
    }
    tx.commit().map_err(|err| Error::Other(err.to_string()))?;
    list_with(&conn, saved_flag(data_dir))
}

pub fn use_claude_account(data_dir: &Path, id: &str) -> Result<ClaudeAccounts> {
    let id = id.trim();
    let conn = appdb::open(data_dir)?;
    if id.is_empty() || id == DEFAULT_ID {
        set_setting(&conn, ACTIVE_KEY, "")?;
        return list_with(&conn, saved_flag(data_dir));
    }
    if !id_ok(id) || account_token(&conn, id).is_err() {
        return Err(Error::Other("That Claude account is not saved.".into()));
    }
    set_setting(&conn, ACTIVE_KEY, id)?;
    list_with(&conn, saved_flag(data_dir))
}

pub fn remove_claude_account(data_dir: &Path, id: &str) -> Result<ClaudeAccounts> {
    let id = id.trim();
    if id.is_empty() || id == DEFAULT_ID {
        return Err(Error::Other(
            "The default account is the saved key. Clear that key instead.".into(),
        ));
    }
    if !id_ok(id) {
        return Err(Error::Other("That Claude account is not saved.".into()));
    }
    let conn = appdb::open(data_dir)?;
    let removed = conn.execute("DELETE FROM claude_accounts WHERE id = ?1", [id])?;
    if removed == 0 {
        return Err(Error::Other("That Claude account is not saved.".into()));
    }
    if active_id(&conn).as_deref() == Some(id) {
        set_setting(&conn, ACTIVE_KEY, "")?;
    }
    list_with(&conn, saved_flag(data_dir))
}

/// Id of the named account marked in use. Empty when chats should use Default.
pub fn active_claude_account_id(data_dir: &Path) -> Option<String> {
    let conn = appdb::open(data_dir).ok()?;
    active_id(&conn)
}

/// One saved account, by id. Missing and Default are `None`.
pub fn claude_account_by_id(data_dir: &Path, id: &str) -> Option<ActiveClaudeAccount> {
    let id = id.trim();
    if id.is_empty() || id == DEFAULT_ID || !id_ok(id) {
        return None;
    }
    let conn = appdb::open(data_dir).ok()?;
    let (label, token) = conn
        .query_row(
            "SELECT label, token FROM claude_accounts WHERE id = ?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .ok()
        .flatten()?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return None;
    }
    Some(ActiveClaudeAccount {
        via_cli: kind_of(&token) == "oauth",
        label,
        token,
    })
}

/// The named account marked in use, if it still exists. A missing row is Default.
pub fn active_claude_account(data_dir: &Path) -> Option<ActiveClaudeAccount> {
    let conn = appdb::open(data_dir).ok()?;
    let id = active_id(&conn)?;
    let (label, token) = conn
        .query_row(
            "SELECT label, token FROM claude_accounts WHERE id = ?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .ok()
        .flatten()?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return None;
    }
    Some(ActiveClaudeAccount {
        via_cli: kind_of(&token) == "oauth",
        label,
        token,
    })
}

fn saved_flag(data_dir: &Path) -> bool {
    crate::secrets::get_anthropic_key(data_dir).is_some()
}

fn list_with(conn: &rusqlite::Connection, saved_key: bool) -> Result<ClaudeAccounts> {
    let mut stmt = conn.prepare(LIST_SQL)?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut stored = Vec::new();
    for row in rows {
        stored.push(row?);
    }
    let ids: Vec<String> = stored.iter().map(|(id, _, _)| id.clone()).collect();
    let active = match active_id(conn) {
        Some(id) if ids.iter().any(|row| row == &id) => id,
        Some(_) => {
            let _ = set_setting(conn, ACTIVE_KEY, "");
            DEFAULT_ID.to_string()
        }
        None => DEFAULT_ID.to_string(),
    };
    let accounts = stored
        .into_iter()
        .map(|(id, label, token)| ClaudeAccountView {
            active: id == active,
            tail: token_tail(&token),
            kind: kind_of(&token).to_string(),
            id,
            label,
        })
        .collect();
    Ok(ClaudeAccounts {
        active,
        saved_key,
        accounts,
    })
}

fn active_id(conn: &rusqlite::Connection) -> Option<String> {
    let raw = get_setting(conn, ACTIVE_KEY).ok().flatten()?;
    let id = raw.trim();
    if id.is_empty() || id == DEFAULT_ID {
        None
    } else {
        Some(id.to_string())
    }
}

fn account_token(conn: &rusqlite::Connection, id: &str) -> Result<String> {
    conn.query_row(
        "SELECT token FROM claude_accounts WHERE id = ?1",
        [id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| Error::Other("That Claude account is not saved.".into()))
}

fn clean_label(label: &str) -> Result<String> {
    let label = label.trim();
    if label.is_empty() {
        return Err(Error::Other("Name the account.".into()));
    }
    if label.chars().any(|ch| ch.is_control()) {
        return Err(Error::Other("That name cannot be saved.".into()));
    }
    if label.chars().count() > LABEL_MAX {
        return Err(Error::Other("That name is too long.".into()));
    }
    Ok(label.to_string())
}

fn clean_token(token: &str, required: bool) -> Result<String> {
    let token = token.trim();
    if token.is_empty() {
        return if required {
            Err(Error::Other("Paste a token.".into()))
        } else {
            Ok(String::new())
        };
    }
    let len = token.chars().count();
    if len < TOKEN_MIN || len > TOKEN_MAX || token.chars().any(|ch| ch.is_control()) {
        return Err(Error::Other("That token cannot be saved.".into()));
    }
    Ok(token.to_string())
}

/// `sk-ant-api` is an API key. A Pro setup token (`sk-ant-oat`) and anything else
/// are sent as an OAuth bearer token, which is what the usage endpoint accepts.
fn kind_of(token: &str) -> &'static str {
    if token.starts_with("sk-ant-") && !is_oauth_setup_token(token) {
        "api"
    } else {
        "oauth"
    }
}

fn is_oauth_setup_token(token: &str) -> bool {
    token.starts_with("sk-ant-oat") || token.starts_with("sk-ant-sid")
}

/// Saved logins, oldest first. An OAuth token can read session windows.
/// An API key cannot, but the usage call still reports that this is an API organization.
pub struct StoredOAuthAccount {
    pub id: String,
    pub label: String,
    pub token: String,
}

pub fn stored_oauth_accounts(data_dir: &Path) -> Vec<StoredOAuthAccount> {
    let Ok(conn) = appdb::open(data_dir) else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(LIST_SQL) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    }) else {
        return Vec::new();
    };
    rows.filter_map(|row| {
        let (id, label, token) = row.ok()?;
        let token = token.trim().to_string();
        if token.is_empty() {
            return None;
        }
        Some(StoredOAuthAccount { id, label, token })
    })
    .collect()
}

/// Last four characters, and only when the token is long enough that they are not the secret.
fn token_tail(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    if chars.len() < 12 {
        return String::new();
    }
    chars[chars.len() - 4..].iter().collect()
}

fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id != DEFAULT_ID
        && id.len() <= 40
        && id.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-')
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounts_roundtrip_without_touching_the_saved_key() {
        let dir = tempfile::tempdir().unwrap();
        crate::secrets::set_anthropic_key(dir.path(), "sk-ant-saved").unwrap();
        let empty = list_claude_accounts(dir.path()).unwrap();
        assert_eq!(empty.active, DEFAULT_ID);
        assert!(empty.saved_key);
        assert!(empty.accounts.is_empty());
        assert!(active_claude_account(dir.path()).is_none());

        let added =
            save_claude_account(dir.path(), None, " Work ", "sk-ant-work-token", false).unwrap();
        assert_eq!(added.active, DEFAULT_ID);
        assert_eq!(added.accounts.len(), 1);
        assert_eq!(added.accounts[0].label, "Work");
        assert_eq!(added.accounts[0].kind, "api");
        assert_eq!(added.accounts[0].tail, "oken");
        assert!(!added.accounts[0].active);
        let raw = serde_json::to_string(&added).unwrap();
        assert!(!raw.contains("sk-ant-work-token"), "{raw}");
        assert_eq!(
            crate::secrets::get_anthropic_key(dir.path()).as_deref(),
            Some("sk-ant-saved")
        );

        let id = added.accounts[0].id.clone();
        let renamed = save_claude_account(dir.path(), Some(&id), "Work 2", "  ", false).unwrap();
        assert_eq!(renamed.accounts[0].label, "Work 2");
        assert_eq!(renamed.accounts[0].tail, "oken");
        assert!(active_claude_account(dir.path()).is_none());

        let used = use_claude_account(dir.path(), &id).unwrap();
        assert_eq!(used.active, id);
        assert!(used.accounts[0].active);
        let active = active_claude_account(dir.path()).unwrap();
        assert_eq!(active.token, "sk-ant-work-token");
        assert!(!active.via_cli);
        assert_eq!(active.label, "Work 2");

        let oauth =
            save_claude_account(dir.path(), None, "Personal", "session-token-value", true).unwrap();
        assert_eq!(oauth.accounts.len(), 2);
        assert_eq!(oauth.accounts[1].kind, "oauth");
        assert!(oauth.accounts[1].active);
        assert!(!oauth.accounts[0].active);
        let active = active_claude_account(dir.path()).unwrap();
        assert_eq!(active.token, "session-token-value");
        assert!(active.via_cli);

        let removed = remove_claude_account(dir.path(), &oauth.accounts[1].id).unwrap();
        assert_eq!(removed.active, DEFAULT_ID);
        assert_eq!(removed.accounts.len(), 1);
        assert!(active_claude_account(dir.path()).is_none());
        assert_eq!(
            crate::secrets::get_anthropic_key(dir.path()).as_deref(),
            Some("sk-ant-saved")
        );
    }

    #[test]
    fn accounts_created_in_the_same_second_keep_their_order() {
        let dir = tempfile::tempdir().unwrap();
        let conn = appdb::open(dir.path()).unwrap();
        for (id, label) in [("ffff", "First"), ("aaaa", "Second")] {
            conn.execute(
                "INSERT INTO claude_accounts (id, label, token, kind, created_at)
                 VALUES (?1, ?2, 'sk-ant-work-token', 'api', '2026-01-01T00:00:00Z')",
                params![id, label],
            )
            .unwrap();
        }
        let listed: Vec<String> = list_claude_accounts(dir.path())
            .unwrap()
            .accounts
            .into_iter()
            .map(|account| account.label)
            .collect();
        assert_eq!(listed, ["First", "Second"]);
        let stored: Vec<String> = stored_oauth_accounts(dir.path())
            .into_iter()
            .map(|account| account.label)
            .collect();
        assert_eq!(stored, ["First", "Second"]);
    }

    #[test]
    fn a_missing_active_account_falls_back_to_default() {
        let dir = tempfile::tempdir().unwrap();
        let added =
            save_claude_account(dir.path(), None, "Work", "sk-ant-work-token", true).unwrap();
        let id = added.accounts[0].id.clone();
        let conn = appdb::open(dir.path()).unwrap();
        conn.execute("DELETE FROM claude_accounts WHERE id = ?1", [&id])
            .unwrap();
        drop(conn);
        assert!(active_claude_account(dir.path()).is_none());
        let listed = list_claude_accounts(dir.path()).unwrap();
        assert_eq!(listed.active, DEFAULT_ID);
        assert!(listed.accounts.is_empty());
    }

    #[test]
    fn a_setup_token_is_an_oauth_account() {
        let dir = tempfile::tempdir().unwrap();
        let added = save_claude_account(
            dir.path(),
            None,
            "Personal",
            "sk-ant-oat01-personal-token",
            true,
        )
        .unwrap();
        assert_eq!(added.accounts[0].kind, "oauth");
        let active = active_claude_account(dir.path()).unwrap();
        assert!(active.via_cli);
        assert_eq!(active.label, "Personal");
        let stored = stored_oauth_accounts(dir.path());
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].label, "Personal");
        assert!(stored[0].token.starts_with("sk-ant-oat"));
    }

    #[test]
    fn bad_accounts_are_rejected_without_echoing_the_token() {
        let dir = tempfile::tempdir().unwrap();
        for (label, token) in [(" ", "sk-ant-work-token"), ("Work", "short"), ("Work", "")] {
            let err = save_claude_account(dir.path(), None, label, token, true).unwrap_err();
            let message = err.to_string();
            assert!(!message.contains("sk-ant"), "{message}");
            assert!(!message.contains("short"), "{message}");
        }
        assert!(use_claude_account(dir.path(), "not-a-real-account").is_err());
        assert!(remove_claude_account(dir.path(), DEFAULT_ID).is_err());
        assert!(list_claude_accounts(dir.path())
            .unwrap()
            .accounts
            .is_empty());
    }
}
