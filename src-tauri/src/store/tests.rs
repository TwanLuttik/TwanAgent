use std::fs;

use rusqlite::Connection;
use serde_json::{json, Value};
use tempfile::tempdir;

use super::{json_path, *};
use crate::workspace::types::{DevChatUsage, DevCompaction, SidebarItem};
use crate::workspace::Conversation;

fn conv(id: &str, title: &str, messages: Vec<Value>) -> Conversation {
    Conversation {
        id: id.into(),
        title: title.into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        kind: "chat".into(),
        messages,
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: None,
        model: None,
        models_used: Vec::new(),
        context_window: None,
        permission: None,
        archived: false,
        instructions: String::new(),
        parent_id: None,
        provider_account: None,
    }
}

#[test]
fn empty_project_creates_store_db() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    assert!(db_path(dir.path()).exists());
    assert!(list_conversations(&conn).unwrap().is_empty());
    assert!(list_journeys(&conn).unwrap().is_empty());
}

#[test]
fn imports_conversations_json_once() {
    let dir = tempdir().unwrap();
    fs::write(
        json_path(dir.path()),
        r#"[{
                "id":"c1",
                "title":"Hello",
                "created_at":"t0",
                "updated_at":"t1",
                "kind":"terminal",
                "messages":[
                    {"role":"user","content":"hi"},
                    {"role":"tool","content":"ok","tool_call_id":"t1"}
                ],
                "context_usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}
            }]"#,
    )
    .unwrap();
    let conn = open(dir.path()).unwrap();
    let rows = list_conversations(&conn).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].title, "Hello");
    assert_eq!(rows[0].kind, "terminal");
    assert_eq!(rows[0].messages.len(), 2);
    assert_eq!(rows[0].context_usage.as_ref().unwrap().prompt_tokens, 10);
    assert!(!json_path(dir.path()).exists());
    fs::write(
        json_path(dir.path()),
        r#"[{"id":"other","title":"Nope","created_at":"t","updated_at":"t","messages":[]}]"#,
    )
    .unwrap();
    // Release the per-db lock before opening the same directory again.
    drop(conn);
    let again = open(dir.path()).unwrap();
    let rows = list_conversations(&again).unwrap();
    assert_eq!(rows[0].id, "c1");
    assert_eq!(rows.len(), 1);
}

#[test]
fn conversation_tail_keeps_the_last_user_turns() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv(
        "c1",
        "Hello",
        vec![
            json!({"role":"user","content":"one"}),
            json!({"role":"assistant","content":"a"}),
            json!({"role":"user","content":"two"}),
            json!({"role":"tool","content":"ran"}),
            json!({"role":"user","content":"three"}),
            json!({"role":"assistant","content":"c"}),
        ],
    );
    save_conversation(&conn, &row).unwrap();
    let tail = get_conversation_tail(&conn, "c1", 3).unwrap();
    let text: Vec<String> = tail
        .messages
        .iter()
        .map(|msg| msg["content"].as_str().unwrap_or("").to_string())
        .collect();
    assert_eq!(text, ["ran", "three", "c"]);
    let short = get_conversation_tail(&conn, "c1", 9).unwrap();
    assert_eq!(short.messages.len(), 6);
    let indexed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'messages_conv_order'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(indexed, 1);
}

#[test]
fn older_store_gains_message_order_index() {
    let dir = tempdir().unwrap();
    let conn = Connection::open(dir.path().join("store.db")).unwrap();
    conn.execute_batch(
        "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
         INSERT INTO schema_migrations (version) VALUES (11);
         CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            journey_id TEXT,
            sort_order INTEGER NOT NULL,
            context_usage TEXT,
            compaction TEXT,
            effort TEXT,
            model TEXT,
            context_window INTEGER,
            permission TEXT,
            archived INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL,
            sort_order INTEGER NOT NULL,
            role TEXT NOT NULL,
            content TEXT,
            tool_calls TEXT,
            tool_call_id TEXT,
            images TEXT,
            reasoning TEXT,
            duration_ms INTEGER,
            finished_at TEXT,
            reasoning_items TEXT
         );
         INSERT INTO conversations (id, title, created_at, updated_at, kind, sort_order, archived)
         VALUES ('old', 'Legacy', 't', 't', 'chat', 0, 0);
         INSERT INTO messages (conversation_id, sort_order, role, content) VALUES
           ('old', 0, 'user', 'one'),
           ('old', 1, 'assistant', 'two'),
           ('old', 2, 'user', 'three');",
    )
    .unwrap();
    drop(conn);
    let conn = open(dir.path()).unwrap();
    let tail = get_conversation_tail(&conn, "old", 2).unwrap();
    assert_eq!(tail.messages.len(), 2);
    assert_eq!(tail.messages[0]["content"], "two");
    assert_eq!(tail.messages[1]["content"], "three");
    let indexed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'messages_conv_order'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(indexed, 1);
    let version: i64 = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, 17);
}

#[test]
fn save_without_usage_keeps_stored_context_usage() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]);
    row.context_usage = Some(DevChatUsage {
        prompt_tokens: 138000,
        completion_tokens: 20,
        total_tokens: 138020,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
    });
    save_conversation(&conn, &row).unwrap();
    row.context_usage = None;
    row.title = "Hello again".into();
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.title, "Hello again");
    assert_eq!(loaded.context_usage.as_ref().unwrap().prompt_tokens, 138000);
    assert!(loaded.compaction.is_none());
}

#[test]
fn save_keeps_compaction_until_a_new_one_is_written() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]);
    row.compaction = Some(DevCompaction {
        summary: "Fixed login.".into(),
        through: 4,
    });
    save_conversation(&conn, &row).unwrap();
    row.compaction = None;
    row.title = "Hello again".into();
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.compaction.as_ref().unwrap().summary, "Fixed login.");
    assert_eq!(loaded.compaction.as_ref().unwrap().through, 4);
    row.compaction = Some(DevCompaction {
        summary: "Also added tests.".into(),
        through: 8,
    });
    save_conversation(&conn, &row).unwrap();
    let updated = get_conversation(&conn, "c1").unwrap();
    assert_eq!(updated.compaction.as_ref().unwrap().through, 8);
}

#[test]
fn a_turn_can_replace_the_stored_summary_without_rewriting_the_row() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]);
    save_conversation(&conn, &row).unwrap();
    set_conversation_compaction(
        &conn,
        "c1",
        &DevCompaction {
            summary: "Read the first files.".into(),
            through: 5,
        },
    )
    .unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(
        loaded.compaction.as_ref().unwrap().summary,
        "Read the first files."
    );
    assert_eq!(loaded.compaction.as_ref().unwrap().through, 5);
    assert_eq!(loaded.title, "Hello");
}

fn message_row_ids(conn: &Connection, id: &str) -> Vec<(i64, i64, String)> {
    let mut stmt = conn
        .prepare(
            "SELECT id, sort_order, content FROM messages WHERE conversation_id = ?1 ORDER BY sort_order ASC, id ASC",
        )
        .unwrap();
    stmt.query_map([id], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, Option<String>>(2)?.unwrap_or_default(),
        ))
    })
    .unwrap()
    .map(|row| row.unwrap())
    .collect()
}

#[test]
fn suffix_write_leaves_the_prefix_rows() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let original = vec![
        json!({"role":"user","content":"hi"}),
        json!({"role":"assistant","content":"one"}),
    ];
    save_conversation(&conn, &conv("c1", "Hello", original.clone())).unwrap();
    let before = message_row_ids(&conn, "c1");
    let mut next = original;
    next.push(json!({"role":"tool","tool_call_id":"t1","content":"ok"}));
    save_conversation_suffix_with_usage(&conn, "c1", "2026-02-01T00:00:00Z", &next, 2, None)
        .unwrap();
    let after = message_row_ids(&conn, "c1");
    assert_eq!(after.len(), 3);
    assert_eq!(after[0], before[0]);
    assert_eq!(after[1], before[1]);
    assert_eq!(after[2].1, 2);
    assert_eq!(after[2].2, "ok");
    let updated_at: String = conn
        .query_row(
            "SELECT updated_at FROM conversations WHERE id = 'c1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(updated_at, "2026-02-01T00:00:00Z");
    let title: String = conn
        .query_row(
            "SELECT title FROM conversations WHERE id = 'c1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(title, "Hello");
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["content"], "hi");
    assert_eq!(loaded.messages[2]["tool_call_id"], "t1");
}

#[test]
fn fold_rewrite_from_zero_replaces_prefix_rows() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let original = vec![
        json!({"role":"user","content":"hi"}),
        json!({"role":"assistant","content":"one"}),
        json!({"role":"tool","tool_call_id":"t1","content":"ok"}),
    ];
    save_conversation(&conn, &conv("c1", "Hello", original)).unwrap();
    let before = message_row_ids(&conn, "c1");
    let folded = vec![
        json!({"role":"system","content":"Conversation compacted"}),
        json!({"role":"user","content":"hi"}),
        json!({"role":"assistant","content":"one"}),
    ];
    save_conversation_suffix_with_usage(&conn, "c1", "2026-02-01T00:00:02Z", &folded, 0, None)
        .unwrap();
    let after = message_row_ids(&conn, "c1");
    assert_ne!(after[0].0, before[2].0);
    assert_eq!(after.len(), 3);
    assert_eq!(after[0].2, "Conversation compacted");
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["content"], "Conversation compacted");
    assert!(loaded
        .messages
        .iter()
        .all(|msg| msg["content"].as_str() != Some("ok")));
}

#[test]
fn suffix_write_can_store_context_usage() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]),
    )
    .unwrap();
    let next = vec![
        json!({"role":"user","content":"hi"}),
        json!({"role":"assistant","content":"ok"}),
    ];
    let usage = DevChatUsage {
        prompt_tokens: 1380,
        completion_tokens: 20,
        total_tokens: 1400,
        cache_read_tokens: 100,
        cache_creation_tokens: 0,
    };
    save_conversation_suffix_with_usage(
        &conn,
        "c1",
        "2026-02-01T00:00:00Z",
        &next,
        1,
        Some(&usage),
    )
    .unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.context_usage.as_ref().unwrap().prompt_tokens, 1380);
    assert_eq!(
        loaded.context_usage.as_ref().unwrap().cache_read_tokens,
        100
    );
    save_conversation_suffix_with_usage(&conn, "c1", "2026-02-01T00:00:01Z", &next, 2, None)
        .unwrap();
    let kept = get_conversation(&conn, "c1").unwrap();
    assert_eq!(kept.context_usage.as_ref().unwrap().prompt_tokens, 1380);
}

#[test]
fn longer_transcript_inserts_only_the_new_rows() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let original = vec![
        json!({"role":"user","content":"hi"}),
        json!({"role":"assistant","content":"one"}),
    ];
    save_conversation(&conn, &conv("c1", "Hello", original.clone())).unwrap();
    let before = message_row_ids(&conn, "c1");
    let mut next = original;
    next.push(json!({"role":"user","content":"more"}));
    next.push(json!({"role":"assistant","content":"two"}));
    save_conversation(&conn, &conv("c1", "Hello", next)).unwrap();
    let after = message_row_ids(&conn, "c1");
    assert_eq!(after.len(), 4);
    assert_eq!(&after[..2], &before[..]);
    assert_eq!(after[2].2, "more");
    assert_eq!(after[3].2, "two");
    assert!(after[2].0 > before[1].0);
}

#[test]
fn replacing_the_last_message_rewrites_only_that_row() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![
                json!({"role":"user","content":"hi"}),
                json!({"role":"assistant","content":"one"}),
                json!({"role":"assistant","content":"draft"}),
            ],
        ),
    )
    .unwrap();
    let before = message_row_ids(&conn, "c1");
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![
                json!({"role":"user","content":"hi"}),
                json!({"role":"assistant","content":"one"}),
                json!({"role":"assistant","content":"final"}),
            ],
        ),
    )
    .unwrap();
    let after = message_row_ids(&conn, "c1");
    assert_eq!(after.len(), 3);
    assert_eq!(after[0], before[0]);
    assert_eq!(after[1], before[1]);
    assert_ne!(after[2].0, before[2].0);
    assert_eq!(after[2].1, 2);
    assert_eq!(after[2].2, "final");
}

#[test]
fn a_mismatch_before_the_boundary_updates_the_earlier_row() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![
                json!({"role":"user","content":"hi"}),
                json!({"role":"assistant","content":"one"}),
                json!({"role":"assistant","content":"two"}),
            ],
        ),
    )
    .unwrap();
    let before = message_row_ids(&conn, "c1");
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![
                json!({"role":"user","content":"hi"}),
                json!({"role":"assistant","content":"changed"}),
                json!({"role":"assistant","content":"also"}),
            ],
        ),
    )
    .unwrap();
    let after = message_row_ids(&conn, "c1");
    assert_eq!(after[0], before[0]);
    assert_ne!(after[1].0, before[1].0);
    assert_eq!(after[1].2, "changed");
    assert_eq!(after[2].2, "also");
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[1]["content"], "changed");
    assert_eq!(loaded.messages[2]["content"], "also");
}

#[test]
fn key_order_does_not_rewrite_a_matching_message() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![json!({
                "role":"assistant",
                "content":"Done.",
                "tool_calls":[{"id":"c","name":"read_file","arguments":"{}"}]
            })],
        ),
    )
    .unwrap();
    let before = message_row_ids(&conn, "c1");
    let reordered = serde_json::json!({
        "tool_calls":[{"arguments":"{}","name":"read_file","id":"c"}],
        "content":"Done.",
        "role":"assistant"
    });
    save_conversation(&conn, &conv("c1", "Hello", vec![reordered])).unwrap();
    assert_eq!(message_row_ids(&conn, "c1"), before);
}

#[test]
fn appending_a_message_keeps_the_earlier_rows() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]),
    )
    .unwrap();
    let first_id: i64 = conn
        .query_row(
            "SELECT id FROM messages WHERE conversation_id = 'c1' AND sort_order = 0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![
                json!({"role":"user","content":"hi"}),
                json!({"role":"assistant","content":"Done."}),
            ],
        ),
    )
    .unwrap();
    let kept: i64 = conn
        .query_row(
            "SELECT id FROM messages WHERE conversation_id = 'c1' AND sort_order = 0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kept, first_id);
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE conversation_id = 'c1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 2);
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[1]["content"], "Done.");
}

#[test]
fn save_does_not_move_a_chat_out_of_its_journey() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]),
    )
    .unwrap();
    let journey = create_journey(&conn, dir.path(), "c1").unwrap();
    let mut row = conv(
        "c1",
        "Hello again",
        vec![json!({"role":"user","content":"next"})],
    );
    row.journey_id = None;
    row.sort_order = 99;
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.journey_id.as_deref(), Some(journey.id.as_str()));
    assert_ne!(loaded.sort_order, 99);
    assert_eq!(loaded.title, "Hello again");
}

#[test]
fn archive_survives_a_later_save() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &conv("c1", "Hello", vec![])).unwrap();
    set_conversation_archived(&conn, "c1", true).unwrap();
    let mut row = conv(
        "c1",
        "Hello again",
        vec![json!({"role":"user","content":"hi"})],
    );
    row.archived = false;
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert!(loaded.archived);
    assert_eq!(loaded.title, "Hello again");
    let summaries = list_conversation_summaries(&conn).unwrap();
    assert_eq!(summaries.len(), 1);
    assert!(summaries[0].archived);
    set_conversation_archived(&conn, "c1", false).unwrap();
    assert!(!get_conversation(&conn, "c1").unwrap().archived);
    assert!(set_conversation_archived(&conn, "missing", true).is_err());
}

#[test]
fn older_store_gains_archived_column() {
    let dir = tempdir().unwrap();
    let conn = Connection::open(dir.path().join("store.db")).unwrap();
    conn.execute_batch(
        "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
         INSERT INTO schema_migrations (version) VALUES (7);
         CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            journey_id TEXT,
            sort_order INTEGER NOT NULL,
            context_usage TEXT,
            compaction TEXT,
            effort TEXT
         );
         INSERT INTO conversations (id, title, created_at, updated_at, kind, sort_order)
         VALUES ('old', 'Legacy', 't', 't', 'chat', 0);",
    )
    .unwrap();
    drop(conn);
    let conn = open(dir.path()).unwrap();
    let rows = list_conversation_summaries(&conn).unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!rows[0].archived);
    let version: i64 = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();
    // Opening any older store runs every later migration, including provider accounts.
    assert_eq!(version, 17);
}

#[test]
fn save_keeps_composer_settings_until_new_ones_are_written() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]);
    row.model = Some("grok-4.6".into());
    row.context_window = Some(500_000);
    row.permission = Some("read-only".into());
    save_conversation(&conn, &row).unwrap();
    row.model = None;
    row.context_window = None;
    row.permission = None;
    row.title = "Hello again".into();
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.model.as_deref(), Some("grok-4.6"));
    assert_eq!(loaded.context_window, Some(500_000));
    assert_eq!(loaded.permission.as_deref(), Some("read-only"));
    let summaries = list_conversation_summaries(&conn).unwrap();
    assert_eq!(summaries[0].model.as_deref(), Some("grok-4.6"));
    assert_eq!(summaries[0].context_window, Some(500_000));
    assert_eq!(summaries[0].permission.as_deref(), Some("read-only"));
    row.model = Some("grok-4.7".into());
    row.context_window = Some(256_000);
    row.permission = Some("approve-all".into());
    save_conversation(&conn, &row).unwrap();
    let updated = get_conversation(&conn, "c1").unwrap();
    assert_eq!(updated.model.as_deref(), Some("grok-4.7"));
    assert_eq!(updated.context_window, Some(256_000));
    assert_eq!(updated.permission.as_deref(), Some("approve-all"));
}

#[test]
fn save_keeps_models_used_until_a_new_list_is_written() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]);
    row.model = Some("claude-sonnet-4-6".into());
    row.models_used = vec!["grok-4.7".into(), "claude-sonnet-4-6".into()];
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(
        loaded.models_used,
        vec!["grok-4.7".to_string(), "claude-sonnet-4-6".to_string()]
    );
    row.models_used.clear();
    row.title = "Hello again".into();
    save_conversation(&conn, &row).unwrap();
    let kept = get_conversation(&conn, "c1").unwrap();
    assert_eq!(
        kept.models_used,
        vec!["grok-4.7".to_string(), "claude-sonnet-4-6".to_string()]
    );
    row.model = Some("grok-4.6".into());
    row.models_used = vec!["claude-sonnet-4-6".into(), "grok-4.6".into()];
    save_conversation(&conn, &row).unwrap();
    let summaries = list_conversation_summaries(&conn).unwrap();
    assert_eq!(
        summaries[0].models_used,
        vec!["claude-sonnet-4-6".to_string(), "grok-4.6".to_string()]
    );
}

#[test]
fn sent_model_is_kept_over_reply_stamps() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv(
        "c1",
        "Hello",
        vec![
            json!({"role":"user","content":"hi"}),
            json!({"role":"assistant","content":"from grok","model":"grok-4.7"}),
            json!({"role":"assistant","content":"still grok","model":"grok-4.6"}),
            json!({"role":"assistant","content":"failed","model":"gpt-6.1-sol","error":true}),
            json!({"role":"assistant","content":"from claude","model":"claude-sonnet-4-6"}),
        ],
    );
    row.model = Some("gpt-6.1-sol".into());
    row.models_used = vec!["grok-4.6".into(), "claude-sonnet-4-6".into()];
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(
        loaded.models_used,
        vec!["grok-4.6".to_string(), "claude-sonnet-4-6".to_string()]
    );
    let summaries = list_conversation_summaries(&conn).unwrap();
    assert_eq!(summaries[0].models_used, loaded.models_used);
    let bare = conv(
        "c2",
        "Empty mark",
        vec![
            json!({"role":"user","content":"hi"}),
            json!({"role":"assistant","content":"from grok","model":"grok-4.7"}),
            json!({"role":"assistant","content":"from claude","model":"claude-sonnet-4-6"}),
        ],
    );
    save_conversation(&conn, &bare).unwrap();
    let listed = list_conversation_summaries(&conn).unwrap();
    let filled = listed.iter().find(|item| item.id == "c2").unwrap();
    assert_eq!(
        filled.models_used,
        vec!["grok-4.7".to_string(), "claude-sonnet-4-6".to_string()]
    );
}

#[test]
fn older_store_gains_composer_setting_columns() {
    let dir = tempdir().unwrap();
    let conn = Connection::open(dir.path().join("store.db")).unwrap();
    conn.execute_batch(
        "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
         INSERT INTO schema_migrations (version) VALUES (8);
         CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            journey_id TEXT,
            sort_order INTEGER NOT NULL,
            context_usage TEXT,
            compaction TEXT,
            effort TEXT,
            archived INTEGER NOT NULL DEFAULT 0
         );
         INSERT INTO conversations (id, title, created_at, updated_at, kind, sort_order, archived)
         VALUES ('old', 'Legacy', 't', 't', 'chat', 0, 0);",
    )
    .unwrap();
    drop(conn);
    let conn = open(dir.path()).unwrap();
    let rows = list_conversation_summaries(&conn).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].model, None);
    assert_eq!(rows[0].context_window, None);
    assert_eq!(rows[0].permission, None);
    let version: i64 = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, 17);
}

#[test]
fn save_keeps_effort_until_a_new_one_is_written() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv("c1", "Hello", vec![json!({"role":"user","content":"hi"})]);
    row.effort = Some("low".into());
    save_conversation(&conn, &row).unwrap();
    row.effort = None;
    row.title = "Hello again".into();
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.effort.as_deref(), Some("low"));
    row.effort = Some("high".into());
    save_conversation(&conn, &row).unwrap();
    assert_eq!(
        get_conversation(&conn, "c1").unwrap().effort.as_deref(),
        Some("high")
    );
}

#[test]
fn persists_message_images() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv(
        "c1",
        "Hello",
        vec![json!({
            "role":"user",
            "content":"see",
            "images":[{
                "id":"i1",
                "path":"/tmp/a.jpg",
                "name":"a.jpg",
                "mime":"image/jpeg",
                "width":10,
                "height":10,
                "resized":false
            }]
        })],
    );
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["images"][0]["id"], "i1");
    assert_eq!(loaded.messages[0]["images"][0]["path"], "/tmp/a.jpg");
}

#[test]
fn persists_turn_duration() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv(
        "c1",
        "Hello",
        vec![json!({
            "role":"assistant",
            "content":"Done.",
            "durationMs": 12400
        })],
    );
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["durationMs"], 12400);
    assert_eq!(loaded.messages[0]["content"], "Done.");
}

#[test]
fn persists_finished_at() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv(
        "c1",
        "Hello",
        vec![json!({
            "role":"assistant",
            "content":"Done.",
            "durationMs": 12400,
            "finishedAt": "2026-09-16T15:04:00Z"
        })],
    );
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["finishedAt"], "2026-09-16T15:04:00Z");
    assert_eq!(loaded.messages[0]["durationMs"], 12400);
}

#[test]
fn persists_the_model_that_wrote_a_reply() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv(
        "c1",
        "Hello",
        vec![
            json!({"role":"user","content":"hi"}),
            json!({
                "role":"assistant",
                "content":"Done.",
                "model":"claude-sonnet-4-6"
            }),
            json!({"role":"assistant","content":"Next.","model":"  grok-4.7  "}),
        ],
    );
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0].get("model"), None);
    assert_eq!(loaded.messages[1]["model"], "claude-sonnet-4-6");
    assert_eq!(loaded.messages[2]["model"], "grok-4.7");
}

#[test]
fn older_store_gains_finished_at_column() {
    let dir = tempdir().unwrap();
    let conn = Connection::open(dir.path().join("store.db")).unwrap();
    conn.execute_batch(
        "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
         INSERT INTO schema_migrations (version) VALUES (9);
         CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'chat',
            journey_id TEXT,
            sort_order INTEGER NOT NULL,
            context_usage TEXT,
            compaction TEXT,
            effort TEXT,
            model TEXT,
            context_window INTEGER,
            permission TEXT,
            archived INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL,
            sort_order INTEGER NOT NULL,
            role TEXT NOT NULL,
            content TEXT,
            tool_calls TEXT,
            tool_call_id TEXT,
            images TEXT,
            reasoning TEXT,
            duration_ms INTEGER
         );
         INSERT INTO conversations (id, title, created_at, updated_at, kind, sort_order, archived)
         VALUES ('old', 'Legacy', 't', 't', 'chat', 0, 0);
         INSERT INTO messages (conversation_id, sort_order, role, content, duration_ms)
         VALUES ('old', 0, 'assistant', 'Done.', 800);",
    )
    .unwrap();
    drop(conn);
    let conn = open(dir.path()).unwrap();
    let loaded = get_conversation(&conn, "old").unwrap();
    assert_eq!(loaded.messages[0]["content"], "Done.");
    assert_eq!(loaded.messages[0]["durationMs"], 800);
    assert!(loaded.messages[0].get("finishedAt").is_none());
    let version: i64 = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(version, 17);
}

#[test]
fn persists_reasoning_items_apart_from_the_visible_summary() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = conv(
        "c1",
        "Hello",
        vec![json!({
            "role":"assistant",
            "content":"Done.",
            "reasoning":"Check the tests first.",
            "reasoning_items":[{
                "type":"reasoning",
                "id":"rs_1",
                "encrypted_content":"enc-secret",
                "summary":[]
            }]
        })],
    );
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["reasoning"], "Check the tests first.");
    assert_eq!(
        loaded.messages[0]
            .pointer("/reasoning_items/0/encrypted_content")
            .and_then(Value::as_str),
        Some("enc-secret")
    );
    assert!(!loaded.messages[0]["reasoning"]
        .as_str()
        .unwrap()
        .contains("enc-secret"));
    row.messages[0]["reasoning_items"][0]["encrypted_content"] = json!("enc-2");
    save_conversation(&conn, &row).unwrap();
    let updated = get_conversation(&conn, "c1").unwrap();
    assert_eq!(
        updated.messages[0]
            .pointer("/reasoning_items/0/encrypted_content")
            .and_then(Value::as_str),
        Some("enc-2")
    );
    assert_eq!(updated.messages[0]["reasoning"], "Check the tests first.");
}

#[test]
fn corrupt_reasoning_items_do_not_drop_the_message() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Hello",
            vec![
                json!({
                    "role":"assistant",
                    "content":"Done.",
                    "reasoning":"Check the tests first.",
                    "tool_calls":[{ "id":"call_1", "name":"read_file", "arguments":"{}" }]
                }),
                json!({"role":"user","content":"next"}),
            ],
        ),
    )
    .unwrap();
    conn.execute(
        "UPDATE messages SET reasoning_items = ?1 WHERE conversation_id = 'c1' AND sort_order = 0",
        rusqlite::params![r#"{not json"#],
    )
    .unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages.len(), 2);
    assert_eq!(loaded.messages[0]["role"], "assistant");
    assert_eq!(loaded.messages[0]["content"], "Done.");
    assert_eq!(loaded.messages[0]["reasoning"], "Check the tests first.");
    assert_eq!(loaded.messages[0]["tool_calls"][0]["id"], "call_1");
    assert!(loaded.messages[0].get("reasoning_items").is_none());
    assert_eq!(loaded.messages[1]["content"], "next");
}

#[test]
fn persists_assistant_reasoning() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let row = conv(
        "c1",
        "Hello",
        vec![json!({
            "role":"assistant",
            "content":"Done.",
            "reasoning":"Check the tests first."
        })],
    );
    save_conversation(&conn, &row).unwrap();
    let loaded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(loaded.messages[0]["reasoning"], "Check the tests first.");
    assert_eq!(loaded.messages[0]["content"], "Done.");
}

#[test]
fn failed_import_leaves_no_db() {
    let dir = tempdir().unwrap();
    fs::write(json_path(dir.path()), "not-json").unwrap();
    assert!(open(dir.path()).is_err());
    assert!(!db_path(dir.path()).exists());
    assert!(!dir.path().join("store.db.tmp").exists());
    assert!(json_path(dir.path()).exists());
}

#[test]
fn create_journey_moves_seed_and_writes_empty_markdown() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(
        &conn,
        &conv(
            "c1",
            "Marketing",
            vec![json!({"role":"user","content":"ideas"})],
        ),
    )
    .unwrap();
    let journey = create_journey(&conn, dir.path(), "c1").unwrap();
    assert_eq!(journey.title, "Marketing");
    assert!(!journey.collapsed);
    let seed = get_conversation(&conn, "c1").unwrap();
    assert_eq!(seed.journey_id.as_deref(), Some(journey.id.as_str()));
    assert_eq!(seed.sort_order, 0);
    let md = knowledge_path(dir.path(), &journey.id);
    assert_eq!(fs::read_to_string(md).unwrap(), "");
    assert!(create_journey(&conn, dir.path(), "c1").is_err());
}

#[test]
fn delete_journey_keep_vs_delete_chats() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &conv("a", "A", vec![])).unwrap();
    save_conversation(&conn, &conv("b", "B", vec![])).unwrap();
    let keep = create_journey(&conn, dir.path(), "a").unwrap();
    delete_journey(&conn, dir.path(), &keep.id, false).unwrap();
    let a = get_conversation(&conn, "a").unwrap();
    assert_eq!(a.journey_id, None);
    assert!(!knowledge_path(dir.path(), &keep.id).exists());

    let gone = create_journey(&conn, dir.path(), "b").unwrap();
    delete_journey(&conn, dir.path(), &gone.id, true).unwrap();
    assert!(get_conversation(&conn, "b").is_err());
    assert!(list_journeys(&conn).unwrap().is_empty());
}

#[test]
fn move_and_reorder() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &conv("a", "A", vec![])).unwrap();
    save_conversation(&conn, &conv("b", "B", vec![])).unwrap();
    save_conversation(&conn, &conv("c", "C", vec![])).unwrap();
    let journey = create_journey(&conn, dir.path(), "a").unwrap();
    move_conversation(&conn, "b", Some(&journey.id)).unwrap();
    let kids = list_conversations(&conn)
        .unwrap()
        .into_iter()
        .filter(|c| c.journey_id.as_deref() == Some(journey.id.as_str()))
        .map(|c| c.id)
        .collect::<Vec<_>>();
    assert_eq!(kids, ["a", "b"]);
    reorder_conversations(&conn, &["b".into(), "a".into()]).unwrap();
    let kids = list_conversation_summaries(&conn)
        .unwrap()
        .into_iter()
        .filter(|c| c.journey_id.as_deref() == Some(journey.id.as_str()))
        .map(|c| c.id)
        .collect::<Vec<_>>();
    assert_eq!(kids, ["b", "a"]);
    assert!(reorder_conversations(&conn, &["c".into(), "b".into()]).is_err());
    reorder_sidebar(
        &conn,
        &[
            SidebarItem {
                kind: "conversation".into(),
                id: "c".into(),
            },
            SidebarItem {
                kind: "journey".into(),
                id: journey.id.clone(),
            },
        ],
    )
    .unwrap();
    let c = get_conversation(&conn, "c").unwrap();
    let j = list_journeys(&conn).unwrap().into_iter().next().unwrap();
    assert!(c.sort_order < j.sort_order);
    move_conversation(&conn, "b", None).unwrap();
    assert_eq!(get_conversation(&conn, "b").unwrap().journey_id, None);
}

#[test]
fn knowledge_get_save_and_update() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &conv("a", "A", vec![])).unwrap();
    let journey = create_journey(&conn, dir.path(), "a").unwrap();
    fs::remove_file(knowledge_path(dir.path(), &journey.id)).unwrap();
    assert_eq!(get_knowledge(dir.path(), &conn, &journey.id).unwrap(), "");
    assert!(knowledge_path(dir.path(), &journey.id).exists());
    save_knowledge(dir.path(), &conn, &journey.id, "alpha beta").unwrap();
    let replaced = update_knowledge(
        dir.path(),
        &conn,
        &journey.id,
        "replace",
        Some("one two"),
        None,
        None,
    )
    .unwrap();
    assert_eq!(replaced, "one two");
    let edited = update_knowledge(
        dir.path(),
        &conn,
        &journey.id,
        "edit",
        None,
        Some("two"),
        Some("three"),
    )
    .unwrap();
    assert_eq!(edited, "one three");
    let err = update_knowledge(
        dir.path(),
        &conn,
        &journey.id,
        "edit",
        None,
        Some("missing"),
        Some("x"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("not found"));
    save_knowledge(dir.path(), &conn, &journey.id, "foo foo").unwrap();
    let err = update_knowledge(
        dir.path(),
        &conn,
        &journey.id,
        "edit",
        None,
        Some("foo"),
        Some("bar"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("2 times"));
    let _ = err;
}

#[test]
fn set_journey_color_persists_and_rejects_unknown() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &conv("a", "A", vec![])).unwrap();
    let journey = create_journey(&conn, dir.path(), "a").unwrap();
    assert_eq!(journey.color, "");
    let next = set_journey_color(&conn, &journey.id, "blue").unwrap();
    assert_eq!(next.color, "blue");
    assert_eq!(list_journeys(&conn).unwrap()[0].color, "blue");
    assert!(set_journey_color(&conn, &journey.id, "neon").is_err());
    let cleared = set_journey_color(&conn, &journey.id, "").unwrap();
    assert_eq!(cleared.color, "");
}
