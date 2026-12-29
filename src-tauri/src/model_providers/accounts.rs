//! Named logins for providers other than Claude.
//!
//! Claude keeps its own table. These rows are extra API keys the user pasted.
//! The key saved in Settings stays Default: saved key, then the environment, then
//! the CLI. A chat stores which login to send. Removing a row does not delete
//! that default key.

use std::path::Path;

use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use crate::appdb;
use crate::error::{Error, Result};

pub const ANTHROPIC: &str = "anthropic";
pub const OPENAI: &str = "openai";
pub const DEEPSEEK: &str = "deepseek";
pub const MINIMAX: &str = "minimax";
pub const XAI: &str = "xai";

const LABEL_MAX: usize = 80;
const TOKEN_MIN: usize = 8;
const TOKEN_MAX: usize = 8192;

/// What Settings may show. The token itself never leaves the database.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ProviderAccountView {
    pub id: String,
    pub label: String,
    pub tail: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ProviderAccountList {
    pub saved_key: bool,
    pub accounts: Vec<ProviderAccountView>,
}

pub fn list_provider_accounts(data_dir: &Path, provider: &str) -> Result<ProviderAccountList> {
    let provider = provider_ok(provider)?;
    let conn = appdb::open(data_dir)?;
    list_with(&conn, provider, saved_flag(data_dir, provider))
}

/// Create or update one account. An empty `token` on update keeps the stored token.
pub fn save_provider_account(
    data_dir: &Path,
    provider: &str,
    id: Option<&str>,
    label: &str,
    token: &str,
) -> Result<ProviderAccountList> {
    let provider = provider_ok(provider)?;
    let label = clean_label(label)?;
    let mut conn = appdb::open(data_dir)?;
    let tx = conn
        .transaction()
        .map_err(|err| Error::Other(err.to_string()))?;
    match id.map(str::trim).filter(|id| !id.is_empty()) {
        None => {
            let token = clean_token(token, true)?;
            let id = uuid::Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO provider_accounts (id, provider, label, token, kind, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, provider, label, token, "api", now_iso()],
            )?;
        }
        Some(id) => {
            if !id_ok(id) {
                return Err(Error::Other("That account is not saved.".into()));
            }
            let stored = account_token(&tx, provider, id)?;
            let token = if token.trim().is_empty() {
                stored
            } else {
                clean_token(token, true)?
            };
            let updated = tx.execute(
                "UPDATE provider_accounts SET label = ?1, token = ?2 WHERE id = ?3 AND provider = ?4",
                params![label, token, id, provider],
            )?;
            if updated == 0 {
                return Err(Error::Other("That account is not saved.".into()));
            }
        }
    }
    tx.commit().map_err(|err| Error::Other(err.to_string()))?;
    list_with(&conn, provider, saved_flag(data_dir, provider))
}

pub fn remove_provider_account(
    data_dir: &Path,
    provider: &str,
    id: &str,
) -> Result<ProviderAccountList> {
    let provider = provider_ok(provider)?;
    let id = id.trim();
    if !id_ok(id) {
        return Err(Error::Other("That account is not saved.".into()));
    }
    let conn = appdb::open(data_dir)?;
    let removed = conn.execute(
        "DELETE FROM provider_accounts WHERE id = ?1 AND provider = ?2",
        params![id, provider],
    )?;
    if removed == 0 {
        return Err(Error::Other("That account is not saved.".into()));
    }
    list_with(&conn, provider, saved_flag(data_dir, provider))
}

/// The pasted key for this chat, when the stored choice names one that still exists.
/// Empty, `default`, a legacy Claude id, and a deleted id are `None`.
pub fn token_for(data_dir: &Path, provider: &str, stored: Option<&str>) -> Option<String> {
    let id = login_id(stored, provider)?;
    if !id_ok(&id) {
        return None;
    }
    let conn = appdb::open(data_dir).ok()?;
    let token: String = conn
        .query_row(
            "SELECT token FROM provider_accounts WHERE id = ?1 AND provider = ?2",
            params![id, provider],
            |row| row.get(0),
        )
        .ok()?;
    let token = token.trim().to_string();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// Login id for one provider from the value stored on the chat.
///
/// A JSON object keeps one id per provider, so switching models does not drop
/// the other choices. A bare id is a Claude login from before the other
/// providers had named accounts.
pub fn login_id(stored: Option<&str>, provider: &str) -> Option<String> {
    let raw = stored
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "default")?;
    if raw.starts_with('{') {
        let value: serde_json::Value = serde_json::from_str(raw).ok()?;
        let id = value.get(provider)?.as_str()?.trim();
        if id.is_empty() || id == "default" {
            return None;
        }
        return Some(id.to_string());
    }
    if provider == ANTHROPIC {
        return Some(raw.to_string());
    }
    None
}

fn list_with(
    conn: &rusqlite::Connection,
    provider: &str,
    saved_key: bool,
) -> Result<ProviderAccountList> {
    // `created_at` has one-second precision and ids are random, so `rowid` keeps insertion order.
    let mut stmt = conn.prepare(
        "SELECT id, label, token FROM provider_accounts
         WHERE provider = ?1
         ORDER BY created_at ASC, rowid ASC",
    )?;
    let rows = stmt.query_map([provider], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut accounts = Vec::new();
    for row in rows {
        let (id, label, token) = row?;
        accounts.push(ProviderAccountView {
            tail: token_tail(&token),
            kind: "api".to_string(),
            id,
            label,
        });
    }
    Ok(ProviderAccountList {
        saved_key,
        accounts,
    })
}

fn saved_flag(data_dir: &Path, provider: &str) -> bool {
    match provider {
        OPENAI => crate::secrets::get_openai_key(data_dir).is_some(),
        DEEPSEEK => crate::secrets::get_deepseek_key(data_dir).is_some(),
        MINIMAX => crate::secrets::get_minimax_key(data_dir).is_some(),
        XAI => crate::secrets::get_xai_key(data_dir).is_some(),
        _ => false,
    }
}

fn account_token(conn: &rusqlite::Connection, provider: &str, id: &str) -> Result<String> {
    conn.query_row(
        "SELECT token FROM provider_accounts WHERE id = ?1 AND provider = ?2",
        params![id, provider],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| Error::Other("That account is not saved.".into()))
}

fn provider_ok(provider: &str) -> Result<&str> {
    let provider = provider.trim();
    if matches!(provider, OPENAI | DEEPSEEK | MINIMAX | XAI) {
        Ok(provider)
    } else {
        Err(Error::Other(
            "That provider does not keep named accounts.".into(),
        ))
    }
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

fn token_tail(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    if chars.len() < 12 {
        return String::new();
    }
    chars[chars.len() - 4..].iter().collect()
}

fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id != "default"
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
    fn login_id_keeps_a_legacy_claude_id_and_a_per_provider_map() {
        assert_eq!(login_id(None, ANTHROPIC), None);
        assert_eq!(login_id(Some("  "), OPENAI), None);
        assert_eq!(login_id(Some("default"), XAI), None);
        assert_eq!(
            login_id(Some("11111111-1111-1111-1111-111111111111"), ANTHROPIC).as_deref(),
            Some("11111111-1111-1111-1111-111111111111")
        );
        assert_eq!(
            login_id(Some("11111111-1111-1111-1111-111111111111"), OPENAI),
            None
        );
        let stored = r#"{"anthropic":"claude-id","openai":"work","xai":"default"}"#;
        assert_eq!(
            login_id(Some(stored), ANTHROPIC).as_deref(),
            Some("claude-id")
        );
        assert_eq!(login_id(Some(stored), OPENAI).as_deref(), Some("work"));
        assert_eq!(login_id(Some(stored), XAI), None);
        assert_eq!(login_id(Some(stored), DEEPSEEK), None);
        assert_eq!(login_id(Some("{"), OPENAI), None);
    }

    #[test]
    fn named_account_does_not_replace_the_saved_key() {
        let dir = tempfile::tempdir().unwrap();
        crate::secrets::set_openai_key(dir.path(), "sk-saved-openai").unwrap();
        let empty = list_provider_accounts(dir.path(), OPENAI).unwrap();
        assert!(empty.saved_key);
        assert!(empty.accounts.is_empty());

        let added =
            save_provider_account(dir.path(), OPENAI, None, " Work ", "sk-named-work-token")
                .unwrap();
        assert_eq!(added.accounts.len(), 1);
        assert_eq!(added.accounts[0].label, "Work");
        assert_eq!(added.accounts[0].tail, "oken");
        assert_eq!(added.accounts[0].kind, "api");
        let id = added.accounts[0].id.clone();
        let stored = format!(r#"{{"openai":"{id}"}}"#);
        assert_eq!(
            token_for(dir.path(), OPENAI, Some(&stored)).as_deref(),
            Some("sk-named-work-token")
        );
        assert_eq!(
            crate::secrets::get_openai_key(dir.path()).as_deref(),
            Some("sk-saved-openai")
        );
        assert_eq!(token_for(dir.path(), DEEPSEEK, Some(&stored)), None);
        assert_eq!(token_for(dir.path(), OPENAI, Some("default")), None);

        let renamed = save_provider_account(dir.path(), OPENAI, Some(&id), "Work 2", "  ").unwrap();
        assert_eq!(renamed.accounts[0].label, "Work 2");
        assert_eq!(
            token_for(dir.path(), OPENAI, Some(&stored)).as_deref(),
            Some("sk-named-work-token")
        );

        let removed = remove_provider_account(dir.path(), OPENAI, &id).unwrap();
        assert!(removed.accounts.is_empty());
        assert_eq!(token_for(dir.path(), OPENAI, Some(&stored)), None);
        assert_eq!(
            crate::secrets::get_openai_key(dir.path()).as_deref(),
            Some("sk-saved-openai")
        );
    }

    #[test]
    fn accounts_created_in_the_same_second_keep_their_order() {
        let dir = tempfile::tempdir().unwrap();
        let conn = appdb::open(dir.path()).unwrap();
        for (id, label) in [("ffff", "First"), ("aaaa", "Second")] {
            conn.execute(
                "INSERT INTO provider_accounts (id, provider, label, token, kind, created_at)
                 VALUES (?1, ?2, ?3, 'sk-named-work-token', 'api', '2026-01-01T00:00:00Z')",
                params![id, OPENAI, label],
            )
            .unwrap();
        }
        let listed: Vec<String> = list_provider_accounts(dir.path(), OPENAI)
            .unwrap()
            .accounts
            .into_iter()
            .map(|account| account.label)
            .collect();
        assert_eq!(listed, ["First", "Second"]);
    }

    #[test]
    fn rejects_a_blank_name_and_a_claude_provider() {
        let dir = tempfile::tempdir().unwrap();
        let err =
            save_provider_account(dir.path(), OPENAI, None, " ", "sk-named-token").unwrap_err();
        assert!(err.to_string().contains("Name"));
        assert!(list_provider_accounts(dir.path(), ANTHROPIC).is_err());
        assert!(remove_provider_account(dir.path(), OPENAI, "default").is_err());
    }
}
