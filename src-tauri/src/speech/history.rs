//! The last week of dictations, so words lost to a cleared draft can be found again.

use std::path::Path;

use rusqlite::params;
use serde::Serialize;

use crate::appdb;
use crate::error::Result;

const KEEP_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const KEEP_ROWS: i64 = 100;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Dictation {
    pub id: i64,
    pub text: String,
    /// What the model heard, before cleanup.
    pub raw: String,
    pub created_ms: i64,
}

fn prune(conn: &rusqlite::Connection, now: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM dictations WHERE created_ms < ?1
         OR id NOT IN (SELECT id FROM dictations ORDER BY id DESC LIMIT ?2)",
        params![now - KEEP_MS, KEEP_ROWS],
    )?;
    Ok(())
}

pub(super) fn add(data_dir: &Path, text: &str, raw: &str, now: i64) -> Result<()> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(());
    }
    let conn = appdb::open(data_dir)?;
    conn.execute(
        "INSERT INTO dictations (text, raw, created_ms) VALUES (?1, ?2, ?3)",
        params![text, raw.trim(), now],
    )?;
    prune(&conn, now)
}

pub(super) fn list(data_dir: &Path, now: i64) -> Result<Vec<Dictation>> {
    let conn = appdb::open(data_dir)?;
    prune(&conn, now)?;
    let mut query = conn.prepare("SELECT id, text, raw, created_ms FROM dictations ORDER BY id DESC")?;
    let rows = query.query_map([], |row| {
        Ok(Dictation { id: row.get(0)?, text: row.get(1)?, raw: row.get(2)?, created_ms: row.get(3)? })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Removes one dictation, or all of them.
pub(super) fn remove(data_dir: &Path, id: Option<i64>) -> Result<()> {
    let conn = appdb::open(data_dir)?;
    conn.execute("DELETE FROM dictations WHERE ?1 IS NULL OR id = ?1", params![id])?;
    Ok(())
}
