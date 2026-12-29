use super::*;
use rusqlite::Connection;
use tempfile::tempdir;

fn chat(id: &str, updated_at: &str) -> Conversation {
    Conversation {
        id: id.into(),
        title: id.into(),
        created_at: "t".into(),
        updated_at: updated_at.into(),
        kind: "chat".into(),
        messages: vec![],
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

fn ids(conn: &Connection) -> Vec<String> {
    list_conversation_summaries(conn)
        .unwrap()
        .into_iter()
        .map(|row| row.id)
        .collect()
}

#[test]
fn an_older_save_keeps_the_finish_time() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &chat("c1", "2026-04-02T12:00:00Z")).unwrap();
    let mut older = chat("c1", "2026-04-02T10:00:00Z");
    older.title = "Still".into();
    save_conversation(&conn, &older).unwrap();
    let row = conversation_summary(&conn, "c1").unwrap();
    assert_eq!(row.updated_at, "2026-04-02T12:00:00Z");
    assert_eq!(row.title, "Still");
    save_conversation_suffix_with_usage(&conn, "c1", "2026-04-02T11:00:00Z", &[], 0, None).unwrap();
    assert_eq!(
        conversation_summary(&conn, "c1").unwrap().updated_at,
        "2026-04-02T12:00:00Z"
    );
    save_conversation_suffix_with_usage(&conn, "c1", "", &[], 0, None).unwrap();
    assert_eq!(
        conversation_summary(&conn, "c1").unwrap().updated_at,
        "2026-04-02T12:00:00Z"
    );
    save_conversation_suffix_with_usage(&conn, "c1", "2026-04-02T12:05:00Z", &[], 0, None).unwrap();
    assert_eq!(
        conversation_summary(&conn, "c1").unwrap().updated_at,
        "2026-04-02T12:05:00Z"
    );
}

#[test]
fn finishing_a_chat_does_not_move_it() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    conn.execute(
        "INSERT INTO conversations (id, title, created_at, updated_at, kind, sort_order, archived)
         VALUES ('old', 'old', 't', '2026-01-01T00:00:00Z', 'chat', 0, 0),
                ('new', 'new', 't', '2026-02-01T00:00:00Z', 'chat', 0, 0)",
        [],
    )
    .unwrap();
    drop(conn);
    let conn = open(dir.path()).unwrap();
    assert_eq!(ids(&conn), ["new", "old"]);
    save_conversation(&conn, &chat("old", "2026-03-01T00:00:00Z")).unwrap();
    assert_eq!(ids(&conn), ["new", "old"]);
}

#[test]
fn a_new_chat_goes_to_the_top_and_leaves_the_rest() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    save_conversation(&conn, &chat("first", "2026-01-01T00:00:00Z")).unwrap();
    save_conversation(&conn, &chat("second", "2026-01-02T00:00:00Z")).unwrap();
    save_conversation(&conn, &chat("first", "2026-04-01T00:00:00Z")).unwrap();
    save_conversation(&conn, &chat("third", "2026-05-01T00:00:00Z")).unwrap();
    assert_eq!(ids(&conn), ["third", "second", "first"]);
}

#[test]
fn sent_model_stays_when_replies_name_another() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = chat("c1", "2026-01-01T00:00:00Z");
    row.model = Some("gpt-6.1-sol".into());
    row.models_used = vec!["grok-4.6".into(), "claude-sonnet-4-6".into()];
    row.messages = vec![
        serde_json::json!({"role":"user","content":"hi"}),
        serde_json::json!({"role":"assistant","content":"from grok","model":"grok-4.7"}),
        serde_json::json!({"role":"assistant","content":"still grok","model":"grok-4.6"}),
        serde_json::json!({"role":"assistant","content":"failed","model":"gpt-6.1-sol","error":true}),
        serde_json::json!({"role":"assistant","content":"from claude","model":"claude-sonnet-4-6"}),
    ];
    save_conversation(&conn, &row).unwrap();
    let summaries = list_conversation_summaries(&conn).unwrap();
    assert_eq!(
        summaries[0].models_used,
        vec!["grok-4.6".to_string(), "claude-sonnet-4-6".to_string()]
    );
    let mut bare = chat("c2", "2026-01-02T00:00:00Z");
    bare.messages = row.messages.clone();
    save_conversation(&conn, &bare).unwrap();
    let listed = list_conversation_summaries(&conn).unwrap();
    let filled = listed.iter().find(|item| item.id == "c2").unwrap();
    assert_eq!(filled.models_used, summaries[0].models_used);
}

#[test]
fn suffix_save_keeps_prefix_row_ids_and_a_fold_rewrites_from_zero() {
    let dir = tempdir().unwrap();
    let conn = open(dir.path()).unwrap();
    let mut row = chat("c1", "2026-01-01T00:00:00Z");
    row.messages = vec![
        serde_json::json!({"role":"user","content":"hi"}),
        serde_json::json!({"role":"assistant","content":"one"}),
    ];
    save_conversation(&conn, &row).unwrap();
    let before: Vec<i64> = {
        let mut stmt = conn
            .prepare("SELECT id FROM messages WHERE conversation_id = 'c1' ORDER BY sort_order")
            .unwrap();
        stmt.query_map([], |row| row.get(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    row.messages
        .push(serde_json::json!({"role":"tool","tool_call_id":"t","content":"ok"}));
    save_conversation(&conn, &row).unwrap();
    let after: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, content FROM messages WHERE conversation_id = 'c1' ORDER BY sort_order",
            )
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(|row| row.unwrap())
            .collect()
    };
    assert_eq!(after.len(), 3);
    assert_eq!(after[0].0, before[0]);
    assert_eq!(after[1].0, before[1]);
    row.messages = vec![
        serde_json::json!({"role":"system","content":"Conversation compacted"}),
        serde_json::json!({"role":"user","content":"hi"}),
    ];
    save_conversation(&conn, &row).unwrap();
    let folded = get_conversation(&conn, "c1").unwrap();
    assert_eq!(folded.messages[0]["content"], "Conversation compacted");
    assert_eq!(folded.messages.len(), 2);
}

#[test]
fn old_server_body_is_read_once() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("store.db");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "
            CREATE TABLE conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                kind TEXT NOT NULL DEFAULT 'chat',
                journey_id TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                context_usage TEXT,
                compaction TEXT,
                effort TEXT,
                model TEXT,
                context_window INTEGER,
                permission TEXT,
                archived INTEGER NOT NULL DEFAULT 0,
                models_used TEXT,
                instructions TEXT NOT NULL DEFAULT '',
                parent_id TEXT
            );
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL,
                sort_order INTEGER NOT NULL,
                body TEXT NOT NULL
            );
            INSERT INTO conversations (id, title, created_at, updated_at, kind, sort_order)
            VALUES ('c1', 'Hello', 't', 't', 'chat', 0);
            INSERT INTO messages (conversation_id, sort_order, body)
            VALUES ('c1', 0, '{\"role\":\"user\",\"content\":\"hello from server\"}');
            ",
        )
        .unwrap();
    }
    let conn = open(dir.path()).unwrap();
    let row = get_conversation(&conn, "c1").unwrap();
    assert_eq!(row.messages.len(), 1);
    assert_eq!(row.messages[0]["role"], "user");
    assert_eq!(row.messages[0]["content"], "hello from server");
    drop(conn);
    let conn = open(dir.path()).unwrap();
    let again = get_conversation(&conn, "c1").unwrap();
    assert_eq!(again.messages.len(), 1);
    assert_eq!(again.messages[0]["content"], "hello from server");
}

#[test]
fn author_round_trip() {
    let dir = tempdir().unwrap();
    {
        let conn = open(dir.path()).unwrap();
        let mut row = chat("cap", "2026-01-01T00:00:00Z");
        row.kind = "captain".into();
        row.messages = vec![
            serde_json::json!({"role":"user","content":"goal"}),
            serde_json::json!({
                "role":"assistant",
                "content":"Looking",
                "author_kind":"teammate",
                "author_name":"Scout",
                "author_id":"child-1"
            }),
        ];
        save_conversation(&conn, &row).unwrap();
    }
    let conn = open(dir.path()).unwrap();
    let loaded = get_conversation(&conn, "cap").unwrap();
    assert_eq!(loaded.kind, "captain");
    assert_eq!(loaded.messages[0]["author_kind"], "");
    assert_eq!(loaded.messages[0]["author_name"], "");
    assert_eq!(loaded.messages[0]["author_id"], "");
    assert_eq!(loaded.messages[1]["author_kind"], "teammate");
    assert_eq!(loaded.messages[1]["author_name"], "Scout");
    assert_eq!(loaded.messages[1]["author_id"], "child-1");
}
