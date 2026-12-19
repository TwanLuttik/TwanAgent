//! Desktop entry to the shared conversation store.
//!
//! The SQL lives in `twanagent-service`. These functions keep the names the app
//! already calls and return this crate's [`Result`].

use std::path::Path;

use rusqlite::Connection;

use crate::error::Result;
use twanagent_service::store::{
    self as service, ChatUsage, Compaction, Conversation, ConversationSummary, Journey, SidebarItem,
};

pub use service::Conn;

#[cfg(test)]
pub(crate) use service::{clip_sidebar_line, db_path, json_path, knowledge_path};

fn map<T>(result: twanagent_service::Result<T>) -> Result<T> {
    result.map_err(Into::into)
}

pub fn open(dir: &Path) -> Result<Conn> {
    map(service::open(dir))
}

pub fn with_conn<T>(dir: &Path, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let conn = open(dir)?;
    f(&conn)
}

pub fn conversation_summary(conn: &Connection, id: &str) -> Result<ConversationSummary> {
    map(service::conversation_summary(conn, id))
}

pub fn list_conversation_summaries(conn: &Connection) -> Result<Vec<ConversationSummary>> {
    map(service::list_conversation_summaries(conn))
}

#[cfg(test)]
pub fn list_conversations(conn: &Connection) -> Result<Vec<Conversation>> {
    map(service::list_conversations(conn))
}

pub fn get_conversation(conn: &Connection, id: &str) -> Result<Conversation> {
    map(service::get_conversation(conn, id))
}

pub fn get_conversation_tail(
    conn: &Connection,
    id: &str,
    message_limit: u32,
) -> Result<Conversation> {
    map(service::get_conversation_tail(conn, id, message_limit))
}

pub fn get_conversation_head(conn: &Connection, id: &str) -> Result<Conversation> {
    map(service::get_conversation_head(conn, id))
}

pub fn save_conversation(conn: &Connection, conv: &Conversation) -> Result<()> {
    map(service::save_conversation(conn, conv))
}

pub fn save_conversation_suffix_with_usage(
    conn: &Connection,
    id: &str,
    updated_at: &str,
    messages: &[serde_json::Value],
    from_index: usize,
    context_usage: Option<&ChatUsage>,
) -> Result<()> {
    map(service::save_conversation_suffix_with_usage(
        conn,
        id,
        updated_at,
        messages,
        from_index,
        context_usage,
    ))
}

pub fn set_conversation_compaction(
    conn: &Connection,
    id: &str,
    compaction: &Compaction,
) -> Result<()> {
    map(service::set_conversation_compaction(conn, id, compaction))
}

pub fn set_conversation_archived(conn: &Connection, id: &str, archived: bool) -> Result<()> {
    map(service::set_conversation_archived(conn, id, archived))
}

/// A missing row is already gone. The server's `delete_conversation` reports that.
pub fn delete_conversation(conn: &Connection, id: &str) -> Result<()> {
    match service::delete_conversation(conn, id) {
        Ok(()) => Ok(()),
        Err(twanagent_service::Error::NotFound(_)) => Ok(()),
        Err(err) => Err(err.into()),
    }
}

pub fn reorder_conversations(
    conn: &Connection,
    ids: &[String],
) -> Result<Vec<ConversationSummary>> {
    map(service::reorder_conversations(conn, ids))
}

pub fn list_journeys(conn: &Connection) -> Result<Vec<Journey>> {
    map(service::list_journeys(conn))
}

pub fn create_journey(conn: &Connection, dir: &Path, conversation_id: &str) -> Result<Journey> {
    map(service::create_journey(conn, dir, conversation_id))
}

pub fn rename_journey(conn: &Connection, id: &str, title: &str) -> Result<Journey> {
    map(service::rename_journey(conn, id, title))
}

pub fn delete_journey(conn: &Connection, dir: &Path, id: &str, delete_chats: bool) -> Result<()> {
    map(service::delete_journey(conn, dir, id, delete_chats))
}

pub fn set_journey_collapsed(conn: &Connection, id: &str, collapsed: bool) -> Result<()> {
    map(service::set_journey_collapsed(conn, id, collapsed))
}

pub fn set_journey_color(conn: &Connection, id: &str, color: &str) -> Result<Journey> {
    map(service::set_journey_color(conn, id, color))
}

pub fn move_conversation(
    conn: &Connection,
    id: &str,
    journey_id: Option<&str>,
) -> Result<Conversation> {
    map(service::move_conversation(conn, id, journey_id))
}

pub fn reorder_sidebar(conn: &Connection, items: &[SidebarItem]) -> Result<()> {
    map(service::reorder_sidebar(conn, items))
}

pub fn get_knowledge(dir: &Path, conn: &Connection, journey_id: &str) -> Result<String> {
    map(service::get_knowledge(dir, conn, journey_id))
}

pub fn save_knowledge(
    dir: &Path,
    conn: &Connection,
    journey_id: &str,
    contents: &str,
) -> Result<()> {
    map(service::save_knowledge(dir, conn, journey_id, contents))
}

pub fn update_knowledge(
    dir: &Path,
    conn: &Connection,
    journey_id: &str,
    mode: &str,
    contents: Option<&str>,
    old_string: Option<&str>,
    new_string: Option<&str>,
) -> Result<String> {
    map(service::update_knowledge(
        dir, conn, journey_id, mode, contents, old_string, new_string,
    ))
}

#[cfg(test)]
mod tests;
