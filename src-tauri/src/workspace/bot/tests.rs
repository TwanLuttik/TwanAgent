#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn sample(id: &str) -> BotRecord {
        BotRecord {
            id: id.into(),
            title: "Ada".into(),
            instructions: "Be brief.".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            messages: Vec::new(),
            model: String::new(),
            effort: String::new(),
            permission: String::new(),
            context_window: None,
            tasks: Vec::new(),
            archived: false,
            placing: false,
        }
    }

    #[test]
    fn a_task_on_this_mac_is_inserted_in_the_desktop_store() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let project = root.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        let project_path = project.to_string_lossy().to_string();
        let saved = insert_local_task(
            &data,
            &project_path,
            "bot-1",
            "Fix",
            "do the work",
            "grok-4",
            "",
            "ask",
            None,
        )
        .unwrap();
        let desktop = crate::workspace::conv::conv_store_dir(&data, &project_path);
        let row = crate::store::with_conn(&desktop, |conn| {
            crate::store::get_conversation(conn, &saved.id)
        })
        .expect("task chat must be in the desktop store");
        assert_eq!(row.parent_id.as_deref(), Some("bot-1"));
        assert_eq!(
            row.messages[0]
                .get("content")
                .and_then(|value| value.as_str()),
            Some("do the work")
        );
        let service = twanagent_service::open_server(&project, &data).unwrap();
        assert!(
            service.get_conversation(&saved.id).is_err(),
            "a desktop turn cannot read the service project store"
        );
    }

    #[test]
    fn an_unlisted_source_does_not_promote_the_placing_copy() {
        let homes = vec![
            HomeList::Answered(std::collections::HashSet::new()),
            HomeList::Unlisted,
        ];
        assert!(
            !promote_placing("bot-1", &homes),
            "an offline source must leave the copy hidden"
        );
    }

    #[test]
    fn a_source_that_answered_without_the_id_can_be_promoted() {
        let answered = vec![
            HomeList::Answered(std::collections::HashSet::new()),
            HomeList::Answered(std::collections::HashSet::new()),
        ];
        assert!(promote_placing("bot-1", &answered));
        let mut present = std::collections::HashSet::new();
        present.insert("bot-1".to_string());
        assert!(!promote_placing("bot-1", &[HomeList::Answered(present)]));
        assert!(
            !promote_placing("bot-1", &[]),
            "no answered home is not proof the source is gone"
        );
    }

    #[test]
    fn a_failed_remote_delete_frame_stays_a_failure() {
        let err = delete_frame_result(ServerFrame::Error {
            message: "disk full".into(),
        })
        .unwrap_err();
        assert!(
            err.to_string().contains("disk full"),
            "delete failure was replaced by {err}"
        );
        assert!(delete_frame_result(ServerFrame::Ok).is_ok());
    }

    #[test]
    fn a_failed_destination_delete_stays_a_failure() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = Snapshot {
            record: sample("bot-1"),
            files: vec![],
        };
        let err = place_snapshot(
            &snapshot,
            |record| {
                twanagent_service::bots::write_record(root.path(), record).map_err(Error::from)
            },
            |_path, _bytes| Ok(()),
            || Err(Error::Other("the copied record does not match".into())),
            || Ok(Vec::new()),
            || Err(Error::Other("could not delete the copy".into())),
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("could not delete"),
            "delete failure was replaced by {err}"
        );
    }

    #[test]
    fn a_failed_copy_removes_the_partial_home() {
        let root = tempfile::tempdir().unwrap();
        let mut snapshot = Snapshot {
            record: sample("bot-1"),
            files: vec![NoteFile {
                path: "notes.md".into(),
                bytes: b"hello".to_vec(),
            }],
        };
        snapshot.record.messages = vec![serde_json::json!({"role": "user", "content": "hi"})];
        let err = place_snapshot(
            &snapshot,
            |record| {
                twanagent_service::bots::write_record(root.path(), record).map_err(Error::from)
            },
            |path, bytes| {
                twanagent_service::bots::put_file(root.path(), "bot-1", path, bytes)?;
                Ok(())
            },
            || twanagent_service::bots::read_record(root.path(), "bot-1").map_err(Error::from),
            || Ok(Vec::new()),
            || twanagent_service::bots::delete_home(root.path(), "bot-1").map_err(Error::from),
        );
        assert!(err.unwrap_err().to_string().contains("do not match"));
        assert!(twanagent_service::bots::read_record(root.path(), "bot-1").is_err());
        assert!(!twanagent_service::bots::notes_dir(root.path(), "bot-1")
            .unwrap()
            .exists());
    }

    #[test]
    fn a_checked_copy_keeps_the_notes() {
        let root = tempfile::tempdir().unwrap();
        let snapshot = Snapshot {
            record: sample("bot-1"),
            files: vec![NoteFile {
                path: "notes.md".into(),
                bytes: b"hello".to_vec(),
            }],
        };
        place_local(root.path(), &snapshot).unwrap();
        assert_eq!(
            twanagent_service::bots::read_note(root.path(), "bot-1", "notes.md").unwrap(),
            b"hello"
        );
        assert_eq!(
            twanagent_service::bots::read_record(root.path(), "bot-1")
                .unwrap()
                .title,
            "Ada"
        );
    }

    #[test]
    fn a_running_task_is_not_a_move() {
        assert!(task_is_running("running"));
        assert!(task_is_running(""));
        assert!(!task_is_running("done"));
        assert!(!task_is_running("failed"));
    }

    #[test]
    fn listing_lifts_a_project_bot_once_and_keeps_its_task() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let store = data.join("dev").join("proj");
        fs::create_dir_all(&store).unwrap();
        let bot = crate::workspace::Conversation {
            id: "bot-1".into(),
            title: "Ada".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-02T00:00:00Z".into(),
            kind: "bot".into(),
            messages: vec![serde_json::json!({"role": "user", "content": "hello"})],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 0,
            effort: None,
            model: Some("grok-4".into()),
            models_used: Vec::new(),
            context_window: None,
            permission: None,
            archived: false,
            instructions: "Be brief.".into(),
            parent_id: None,
        };
        let task = crate::workspace::Conversation {
            id: "task-1".into(),
            title: "Fix".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "chat".into(),
            messages: vec![serde_json::json!({"role": "user", "content": "do it"})],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 1,
            effort: None,
            model: None,
            models_used: Vec::new(),
            context_window: None,
            permission: None,
            archived: false,
            instructions: String::new(),
            parent_id: Some("bot-1".into()),
        };
        crate::store::with_conn(&store, |conn| {
            crate::store::save_conversation(conn, &bot)?;
            crate::store::save_conversation(conn, &task)
        })
        .unwrap();
        let removed = lift_project(&data, "/work/app", &store).unwrap();
        assert_eq!(removed, vec!["bot-1".to_string()]);
        crate::store::with_conn(&store, |conn| {
            assert!(crate::store::get_conversation(conn, "bot-1").is_err());
            assert_eq!(
                crate::store::get_conversation(conn, "task-1")
                    .unwrap()
                    .parent_id
                    .as_deref(),
                Some("bot-1")
            );
            Ok(())
        })
        .unwrap();
        let record = twanagent_service::bots::read_record(&data, "bot-1").unwrap();
        assert_eq!(record.instructions, "Be brief.");
        assert_eq!(record.tasks[0].id, "task-1");
        assert_eq!(record.tasks[0].project, "/work/app");
        let mut changed = record.clone();
        changed.title = "Changed".into();
        twanagent_service::bots::write_record(&data, &changed).unwrap();
        crate::store::with_conn(&store, |conn| crate::store::save_conversation(conn, &bot))
            .unwrap();
        lift_project(&data, "/work/app", &store).unwrap();
        assert_eq!(
            twanagent_service::bots::read_record(&data, "bot-1")
                .unwrap()
                .title,
            "Changed"
        );
    }
}
