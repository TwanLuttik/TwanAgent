use rusqlite::{params, Connection, OptionalExtension};

use super::{
    insert_conversation, load_messages, load_messages_tail, models_used_from_db, next_sort,
    replace_messages_from, row_to_conversation, sync_messages,
};
use super::{ChatUsage, Compaction, Conversation, ConversationSummary};
use crate::error::{Error, Result};

struct ConvHead {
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
    models_used: Option<String>,
    instructions: String,
    parent_id: Option<String>,
    provider_account: Option<String>,
}

fn map_head(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConvHead> {
    Ok(ConvHead {
        id: row.get(0)?,
        title: row.get(1)?,
        created_at: row.get(2)?,
        updated_at: row.get(3)?,
        kind: row.get(4)?,
        journey_id: row.get(5)?,
        sort_order: row.get(6)?,
        usage: row.get(7)?,
        compaction: row.get(8)?,
        effort: row.get(9)?,
        model: row.get(10)?,
        context_window: row.get(11)?,
        permission: row.get(12)?,
        archived: row.get::<_, i64>(13)? != 0,
        models_used: row.get(14)?,
        instructions: row.get::<_, Option<String>>(15)?.unwrap_or_default(),
        parent_id: row.get(16)?,
        provider_account: row.get(17)?,
    })
}

const HEAD_SQL: &str = "SELECT id, title, created_at, updated_at, kind, journey_id, sort_order, context_usage, compaction, effort, model, context_window, permission, archived, models_used, instructions, parent_id, provider_account
         FROM conversations";

fn summary_from_head(head: ConvHead) -> ConversationSummary {
    ConversationSummary {
        id: head.id,
        title: head.title,
        created_at: head.created_at,
        updated_at: head.updated_at,
        kind: if head.kind.is_empty() {
            "chat".into()
        } else {
            head.kind
        },
        journey_id: head.journey_id,
        sort_order: head.sort_order,
        effort: head.effort.filter(|value| !value.trim().is_empty()),
        model: head.model.filter(|value| !value.trim().is_empty()),
        context_window: head
            .context_window
            .and_then(|value| u64::try_from(value).ok())
            .filter(|value| *value > 0),
        permission: head.permission.filter(|value| !value.trim().is_empty()),
        archived: head.archived,
        models_used: models_used_from_db(head.models_used),
        preview: String::new(),
        instructions: head.instructions.trim().to_string(),
        parent_id: head
            .parent_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
        provider_account: super::stored_account(head.provider_account),
    }
}

/// One sidebar line. Newlines and extra spaces collapse, and a long line is cut.
pub fn clip_sidebar_line(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX: usize = 96;
    let mut chars = flat.chars();
    let head: String = chars.by_ref().take(MAX).collect();
    if chars.next().is_none() {
        head
    } else {
        let mut cut: String = head.chars().take(MAX - 1).collect();
        cut.push('…');
        cut
    }
}

fn last_message_line(conn: &Connection, id: &str) -> Result<String> {
    let text: Option<String> = conn
        .query_row(
            "SELECT content FROM messages
             WHERE conversation_id = ?1 AND role IN ('user', 'assistant')
               AND content IS NOT NULL AND length(trim(content)) > 0
             ORDER BY sort_order DESC, id DESC LIMIT 1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(text
        .map(|value| clip_sidebar_line(&value))
        .unwrap_or_default())
}

fn last_message_lines(conn: &Connection) -> Result<std::collections::HashMap<String, String>> {
    let mut stmt = conn.prepare(
        "SELECT conversation_id, content FROM (
            SELECT conversation_id, content,
                   ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY sort_order DESC, id DESC) AS n
            FROM messages
            WHERE role IN ('user', 'assistant') AND content IS NOT NULL AND length(trim(content)) > 0
         ) WHERE n = 1",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = std::collections::HashMap::new();
    for row in rows {
        let (id, content) = row?;
        out.insert(id, clip_sidebar_line(&content));
    }
    Ok(out)
}

/// One sidebar row. Messages stay in the database.
pub fn conversation_summary(conn: &Connection, id: &str) -> Result<ConversationSummary> {
    let head = conn
        .query_row(&format!("{HEAD_SQL} WHERE id = ?1"), [id], map_head)
        .optional()?;
    let Some(head) = head else {
        return Err(Error::NotFound("conversation not found".into()));
    };
    let mut summary = summary_from_head(head);
    summary.preview = last_message_line(conn, id)?;
    if summary.models_used.is_empty() {
        let series = reply_series_for(conn, id)?;
        if !series.is_empty() {
            summary.models_used = series;
        }
    }
    Ok(summary)
}

/// Sidebar rows. Messages stay in the database until a chat is opened.
pub fn list_conversation_summaries(conn: &Connection) -> Result<Vec<ConversationSummary>> {
    let previews = last_message_lines(conn)?;
    let series = reply_series_map(conn)?;
    let mut stmt = conn.prepare(&format!("{HEAD_SQL} ORDER BY sort_order ASC, id ASC"))?;
    let rows = stmt.query_map([], map_head)?;
    let mut out = Vec::new();
    for row in rows {
        let mut summary = summary_from_head(row?);
        if let Some(line) = previews.get(&summary.id) {
            summary.preview = line.clone();
        }
        if summary.models_used.is_empty() {
            if let Some(models) = series.get(&summary.id) {
                if !models.is_empty() {
                    summary.models_used = models.clone();
                }
            }
        }
        out.push(summary);
    }
    Ok(out)
}

/// Assistant models already stored, oldest first, one id per provider.
fn reply_series_for(conn: &Connection, id: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT model FROM messages
         WHERE conversation_id = ?1 AND role = 'assistant'
           AND model IS NOT NULL AND length(trim(model)) > 0
         ORDER BY sort_order ASC, id ASC",
    )?;
    let rows = stmt.query_map([id], |row| row.get::<_, String>(0))?;
    let mut models = Vec::new();
    for row in rows {
        models.push(row?);
    }
    Ok(crate::registry::collapse_used_models(models))
}

fn reply_series_map(conn: &Connection) -> Result<std::collections::HashMap<String, Vec<String>>> {
    let mut stmt = conn.prepare(
        "SELECT conversation_id, model FROM messages
         WHERE role = 'assistant' AND model IS NOT NULL AND length(trim(model)) > 0
         ORDER BY conversation_id ASC, sort_order ASC, id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut grouped: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for row in rows {
        let (id, model) = row?;
        grouped.entry(id).or_default().push(model);
    }
    for models in grouped.values_mut() {
        *models = crate::registry::collapse_used_models(std::mem::take(models));
    }
    Ok(grouped)
}

pub fn list_conversations(conn: &Connection) -> Result<Vec<Conversation>> {
    let mut stmt = conn.prepare(&format!("{HEAD_SQL} ORDER BY sort_order ASC, id ASC"))?;
    let heads = stmt.query_map([], map_head)?;
    let mut out = Vec::new();
    for head in heads {
        let head = head?;
        let messages = load_messages(conn, &head.id)?;
        out.push(row_to_conversation(
            head.id,
            head.title,
            head.created_at,
            head.updated_at,
            head.kind,
            head.journey_id,
            head.sort_order,
            head.usage,
            head.compaction,
            head.effort,
            head.model,
            head.context_window,
            head.permission,
            head.archived,
            messages,
            head.models_used,
            head.instructions,
            head.parent_id,
            head.provider_account,
        )?);
    }
    Ok(out)
}

pub fn get_conversation(conn: &Connection, id: &str) -> Result<Conversation> {
    let head = conn
        .query_row(&format!("{HEAD_SQL} WHERE id = ?1"), [id], map_head)
        .optional()?;
    let Some(head) = head else {
        return Err(Error::NotFound("conversation not found".into()));
    };
    let messages = load_messages(conn, &head.id)?;
    conversation_from_head(head, messages)
}

/// The head row plus only the last `message_limit` messages. The full read can follow.
pub fn get_conversation_tail(
    conn: &Connection,
    id: &str,
    message_limit: u32,
) -> Result<Conversation> {
    let head = conn
        .query_row(&format!("{HEAD_SQL} WHERE id = ?1"), [id], map_head)
        .optional()?;
    let Some(head) = head else {
        return Err(Error::NotFound("conversation not found".into()));
    };
    let messages = load_messages_tail(conn, &head.id, message_limit)?;
    conversation_from_head(head, messages)
}

/// Head columns only. Settings and compaction do not need message bodies.
pub fn get_conversation_head(conn: &Connection, id: &str) -> Result<Conversation> {
    let head = conn
        .query_row(&format!("{HEAD_SQL} WHERE id = ?1"), [id], map_head)
        .optional()?;
    let Some(head) = head else {
        return Err(Error::NotFound("conversation not found".into()));
    };
    conversation_from_head(head, Vec::new())
}

fn conversation_from_head(
    head: ConvHead,
    messages: Vec<serde_json::Value>,
) -> Result<Conversation> {
    row_to_conversation(
        head.id,
        head.title,
        head.created_at,
        head.updated_at,
        head.kind,
        head.journey_id,
        head.sort_order,
        head.usage,
        head.compaction,
        head.effort,
        head.model,
        head.context_window,
        head.permission,
        head.archived,
        messages,
        head.models_used,
        head.instructions,
        head.parent_id,
        head.provider_account,
    )
}

pub fn save_conversation(conn: &Connection, conv: &Conversation) -> Result<()> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let result = save_conversation_in_tx(conn, conv);
    match result {
        Ok(()) => conn.execute_batch("COMMIT")?,
        Err(_) => {
            let _ = conn.execute_batch("ROLLBACK");
        }
    }
    result
}

/// Write `messages[from_index..]` and move `updated_at` forward.
/// A prompt save must not put the clock back to the first message. The later stamp wins.
/// `from_index` is the first sort_order to replace. Earlier rows stay as they are.
/// `context_usage` is the last model round. Leave it `None` to keep the stored snapshot.
pub fn save_conversation_suffix_with_usage(
    conn: &Connection,
    id: &str,
    updated_at: &str,
    messages: &[serde_json::Value],
    from_index: usize,
    context_usage: Option<&ChatUsage>,
) -> Result<()> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        let stored = stored_updated_at(conn, id)?;
        let updated_at = keep_later_timestamp(stored.as_deref(), updated_at);
        let usage = context_usage.map(serde_json::to_string).transpose()?;
        let n = if usage.is_some() {
            conn.execute(
                "UPDATE conversations SET updated_at = ?1, context_usage = ?2 WHERE id = ?3",
                params![updated_at, usage, id],
            )?
        } else {
            conn.execute(
                "UPDATE conversations SET updated_at = ?1 WHERE id = ?2",
                params![updated_at, id],
            )?
        };
        if n == 0 {
            return Err(Error::NotFound("conversation not found".into()));
        }
        replace_messages_from(conn, id, messages, from_index)?;
        Ok(())
    })();
    match result {
        Ok(()) => conn.execute_batch("COMMIT")?,
        Err(_) => {
            let _ = conn.execute_batch("ROLLBACK");
        }
    }
    result
}

/// The sidebar clock is when the chat last finished. An older payload, such as the
/// first prompt still held in memory, must not replace that. An empty stamp is a
/// mid-turn save and leaves the stored clock alone.
fn keep_later_timestamp(stored: Option<&str>, incoming: &str) -> String {
    let incoming = incoming.trim();
    let Some(stored) = stored.map(str::trim).filter(|value| !value.is_empty()) else {
        return incoming.to_string();
    };
    if incoming.is_empty() {
        return stored.to_string();
    }
    match (
        chrono::DateTime::parse_from_rfc3339(stored),
        chrono::DateTime::parse_from_rfc3339(incoming),
    ) {
        (Ok(left), Ok(right)) if left >= right => stored.to_string(),
        (Ok(_), Ok(_)) => incoming.to_string(),
        _ if stored >= incoming => stored.to_string(),
        _ => incoming.to_string(),
    }
}

fn stored_updated_at(conn: &Connection, id: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT updated_at FROM conversations WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()?)
}

fn save_conversation_in_tx(conn: &Connection, conv: &Conversation) -> Result<()> {
    let existing = stored_updated_at(conn, &conv.id)?;
    let updated_at = keep_later_timestamp(existing.as_deref(), &conv.updated_at);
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
    let kind = if conv.kind.is_empty() {
        "chat".to_string()
    } else {
        conv.kind.clone()
    };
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
    let (account_mode, provider_account) = super::account_save(&conv.provider_account);
    if existing.is_some() {
        // Journey, order, and archived live on their own commands. A turn save
        // must not put a moved or archived chat back where it started.
        conn.execute(
            "UPDATE conversations SET title = ?1, updated_at = ?2, kind = ?3,
             context_usage = COALESCE(?4, context_usage),
             compaction = COALESCE(?5, compaction),
             effort = COALESCE(?6, effort),
             model = COALESCE(?7, model),
             context_window = COALESCE(?8, context_window),
             permission = COALESCE(?9, permission),
             models_used = COALESCE(?10, models_used),
             instructions = CASE WHEN ?11 = '' THEN instructions ELSE ?11 END,
             parent_id = COALESCE(?12, parent_id),
             provider_account = CASE
                WHEN ?13 = 0 THEN provider_account
                WHEN ?13 = 1 THEN NULL
                ELSE ?14
             END
             WHERE id = ?15",
            params![
                conv.title,
                updated_at,
                kind,
                usage,
                compaction,
                effort,
                model,
                context_window.map(|value| value as i64),
                permission,
                super::models_used_for_save(conv),
                conv.instructions.trim(),
                conv.parent_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty()),
                account_mode,
                provider_account,
                conv.id
            ],
        )?;
        sync_messages(conn, &conv.id, &conv.messages)?;
        return Ok(());
    }
    let sort = next_sort(conn, conv.journey_id.as_deref())?;
    insert_conversation(conn, conv, sort)
}

pub fn set_conversation_compaction(
    conn: &Connection,
    id: &str,
    compaction: &Compaction,
) -> Result<()> {
    let raw = serde_json::to_string(compaction)?;
    let n = conn.execute(
        "UPDATE conversations SET compaction = ?1 WHERE id = ?2",
        params![raw, id],
    )?;
    if n == 0 {
        return Err(Error::NotFound("conversation not found".into()));
    }
    Ok(())
}

/// Change only the model settings of one chat. Messages and the clock stay as they are.
pub fn set_conversation_model(conn: &Connection, id: &str, model: &str, effort: &str, context_window: Option<u64>) -> Result<()> {
    let effort = Some(effort.trim()).filter(|value| !value.is_empty());
    let n = conn.execute(
        "UPDATE conversations SET model = ?1, effort = ?2, context_window = ?3 WHERE id = ?4",
        params![model.trim(), effort, context_window.filter(|v| *v > 0).map(|v| v as i64), id],
    )?;
    if n == 0 {
        return Err(Error::NotFound("conversation not found".into()));
    }
    Ok(())
}

/// Only the title, so rows a turn is writing stay as they are.
pub fn set_conversation_title(conn: &Connection, id: &str, title: &str) -> Result<()> {
    let n = conn.execute("UPDATE conversations SET title = ?1 WHERE id = ?2", params![title.trim(), id])?;
    if n == 0 {
        return Err(Error::NotFound("conversation not found".into()));
    }
    Ok(())
}

pub fn set_conversation_archived(conn: &Connection, id: &str, archived: bool) -> Result<()> {
    let n = conn.execute(
        "UPDATE conversations SET archived = ?1 WHERE id = ?2",
        params![if archived { 1 } else { 0 }, id],
    )?;
    if n == 0 {
        return Err(Error::NotFound("conversation not found".into()));
    }
    Ok(())
}

/// Server archive. Also bumps `updated_at`. The desktop flag leaves that column alone.
pub fn set_archived(conn: &Connection, id: &str, archived: bool) -> Result<()> {
    let n = conn.execute(
        "UPDATE conversations SET archived = ?1, updated_at = ?2 WHERE id = ?3",
        params![if archived { 1 } else { 0 }, super::now_iso(), id],
    )?;
    if n == 0 {
        return Err(Error::NotFound("conversation not found".into()));
    }
    Ok(())
}

pub fn delete_conversation(conn: &Connection, id: &str) -> Result<()> {
    let n = conn.execute("DELETE FROM conversations WHERE id = ?1", [id])?;
    if n == 0 {
        return Err(Error::NotFound("conversation not found".into()));
    }
    Ok(())
}

pub fn reorder_conversations(
    conn: &Connection,
    ids: &[String],
) -> Result<Vec<ConversationSummary>> {
    if ids.is_empty() {
        return list_conversation_summaries(conn);
    }
    let all = list_conversation_summaries(conn)?;
    let mut listed = Vec::new();
    for id in ids {
        if let Some(row) = all.iter().find(|c| c.id == *id) {
            listed.push(row);
        }
    }
    if listed.is_empty() {
        return Ok(all);
    }
    let journey = listed[0].journey_id.clone();
    if listed.iter().any(|c| c.journey_id != journey) {
        return Err(Error::Other("mixed journeys".into()));
    }
    for (i, row) in listed.iter().enumerate() {
        conn.execute(
            "UPDATE conversations SET sort_order = ?1 WHERE id = ?2",
            params![i as i64, row.id],
        )?;
    }
    list_conversation_summaries(conn)
}
