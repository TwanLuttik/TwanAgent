#[cfg(test)]
mod tests {
    use super::*;
    use crate::turn::ModelStep;

    struct TaskThenText;

    impl ScriptedModel for TaskThenText {
        fn steps(&self) -> Vec<ModelStep> {
            vec![
                ModelStep::Tool {
                    id: "t1".into(),
                    name: "start_task".into(),
                    arguments: r#"{"title":"Fix","prompt":"do the work","project":"/other"}"#
                        .into(),
                },
                ModelStep::Text("Started.".into()),
            ]
        }
    }

    fn sample(id: &str) -> BotRecord {
        BotRecord {
            id: id.into(),
            title: "Ada".into(),
            instructions: "Be brief.".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            messages: Vec::new(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            context_window: None,
            tasks: Vec::new(),
            archived: false,
            placing: false,
        }
    }

    fn save_task(
        entry: &CatalogProject,
        title: &str,
        prompt: &str,
        record: &BotRecord,
        root: &Path,
    ) -> Result<TaskAnswer> {
        let conversation = create_project_task(
            root,
            Path::new(&entry.path),
            &record.id,
            title,
            prompt,
            &record.model,
            &record.effort,
            &record.permission,
            record.context_window,
        )?;
        Ok(TaskAnswer {
            ok: true,
            conversation_id: conversation.id,
            title: conversation.title,
            error: String::new(),
        })
    }

    #[test]
    fn task_lines_print_the_saved_status_not_this_process() {
        let tasks = vec![
            BotTask {
                id: "run".into(),
                project: "/work".into(),
                title: "Fix".into(),
                status: "running".into(),
                desktop_path: String::new(),
            },
            BotTask {
                id: "done".into(),
                project: "/work".into(),
                title: "Ship".into(),
                status: "done".into(),
                desktop_path: String::new(),
            },
            BotTask {
                id: "bad".into(),
                project: "/other".into(),
                title: "Break".into(),
                status: "failed".into(),
                desktop_path: String::new(),
            },
        ];
        let lines = task_lines(&tasks);
        assert!(lines.contains("Fix (run) running"), "{lines}");
        assert!(lines.contains("Ship (done) done"), "{lines}");
        assert!(lines.contains("Break (bad) failed"), "{lines}");
        assert!(!lines.contains("idle"), "{lines}");
        let blank = task_lines(&[BotTask {
            id: "w".into(),
            project: "/work".into(),
            title: "Wait".into(),
            status: String::new(),
            desktop_path: String::new(),
        }]);
        assert!(blank.contains("Wait (w) running"), "{blank}");
    }

    #[test]
    fn a_notes_path_outside_the_folder_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let err = put_file(root.path(), "bot-1", "../secret.txt", b"no").unwrap_err();
        assert!(
            err.to_string().contains("outside") || err.to_string().contains("relative"),
            "{err}"
        );
        assert!(!root.path().join("secret.txt").exists());
        let secret = root.path().join("secret.txt");
        let abs = put_file(root.path(), "bot-1", &secret.to_string_lossy(), b"no").unwrap_err();
        assert!(abs.to_string().contains("path must be relative"), "{abs}");
        assert!(!secret.exists());
        put_file(root.path(), "bot-1", "notes.md", b"hi").unwrap();
        assert_eq!(
            fs::read(root.path().join("bots/bot-1/notes.md")).unwrap(),
            b"hi"
        );
    }

    #[test]
    fn start_task_accepts_a_catalog_path_and_refuses_any_other() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        let mut record = sample("bot-1");
        write_record(root.path(), &record).unwrap();
        let catalog = vec![CatalogProject {
            name: "Proj".into(),
            path: project.to_string_lossy().into_owned(),
            on_bot_machine: true,
            desktop_path: String::new(),
        }];
        let gate = crate::turn::TurnGate::new();
        let root_path = root.path().to_path_buf();
        let bad = start_task_tool(
            root.path(),
            &mut record,
            &catalog,
            r#"{"title":"X","prompt":"go","project":"/nope"}"#,
            &AtomicBool::new(false),
            &gate,
            &mut |entry, title, prompt, bot| save_task(entry, title, prompt, bot, &root_path),
            &mut |_| {},
        );
        assert!(bad.contains("unknown project"), "{bad}");
        assert!(record.tasks.is_empty());
        let started = AtomicBool::new(false);
        let good = start_task_tool(
            root.path(),
            &mut record,
            &catalog,
            &format!(
                r#"{{"title":"Fix","prompt":"go","project":"{}"}}"#,
                project.display()
            ),
            &AtomicBool::new(false),
            &gate,
            &mut |entry, title, prompt, bot| {
                started.store(true, Ordering::Relaxed);
                save_task(entry, title, prompt, bot, &root_path)
            },
            &mut |frame| {
                if matches!(frame, ServerFrame::TaskStarted { .. }) {
                    assert!(
                        started.load(Ordering::Relaxed),
                        "the project turn starts before the desktop is told"
                    );
                }
            },
        );
        assert!(good.contains("running"), "{good}");
        assert_eq!(record.tasks.len(), 1);
        let opened = crate::open_server(&project, root.path()).unwrap();
        let saved = opened.get_conversation(&record.tasks[0].id).unwrap();
        assert_eq!(saved.parent_id.as_deref(), Some("bot-1"));
    }

    #[test]
    fn a_cross_machine_start_waits_for_the_result() {
        let root = tempfile::tempdir().unwrap();
        let record = sample("bot-1");
        write_record(root.path(), &record).unwrap();
        let turn = BotTurn {
            id: "bot-1".into(),
            prompt: "fix it".into(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            context_window: None,
            catalog: vec![CatalogProject {
                name: "Other".into(),
                path: "/other".into(),
                on_bot_machine: false,
                desktop_path: String::new(),
            }],
        };
        let gate = crate::turn::TurnGate::new();
        let saved = run_scripted(
            root.path(),
            &turn,
            &TaskThenText,
            &gate,
            &mut |_, _, _, _| {
                Err(Error::Other(
                    "this project is not on the bot machine".into(),
                ))
            },
            &mut |frame| {
                let ServerFrame::StartTask { nonce, title, .. } = frame else {
                    return;
                };
                gate.answer_task(
                    *nonce,
                    TaskAnswer {
                        ok: true,
                        conversation_id: "c-9".into(),
                        title: title.clone(),
                        error: String::new(),
                    },
                );
            },
        )
        .unwrap();
        let tool = saved
            .messages
            .iter()
            .find(|row| row["role"] == "tool")
            .unwrap();
        assert!(tool["content"].as_str().unwrap().contains("c-9"));
        assert_eq!(saved.messages.last().unwrap()["content"], "Started.");
        assert_eq!(saved.tasks[0].id, "c-9");
        assert_eq!(saved.tasks[0].project, "/other");
    }

    #[test]
    fn a_placing_copy_is_not_the_home_until_it_is_cleared() {
        let root = tempfile::tempdir().unwrap();
        let mut record = sample("bot-1");
        record.placing = true;
        write_record(root.path(), &record).unwrap();
        put_file(root.path(), "bot-1", "notes.md", b"hello").unwrap();
        assert!(list_records(root.path()).unwrap().is_empty());
        assert!(read_home(root.path(), "bot-1").is_err());
        assert_eq!(list_placing(root.path()).unwrap().len(), 1);
        clear_placing(root.path(), "bot-1").unwrap();
        let home = read_home(root.path(), "bot-1").unwrap();
        assert!(!home.placing);
        assert_eq!(list_records(root.path()).unwrap()[0].id, "bot-1");
        assert_eq!(
            fs::read(notes_dir(root.path(), "bot-1").unwrap().join("notes.md")).unwrap(),
            b"hello"
        );
    }

    #[test]
    fn a_late_task_result_does_not_fill_the_next_wait() {
        let gate = crate::turn::TurnGate::new();
        let (first, _older) = gate.arm_task();
        let (second, current) = gate.arm_task();
        assert!(!gate.answer_task(
            first,
            TaskAnswer {
                ok: true,
                conversation_id: "old".into(),
                title: "Old".into(),
                error: String::new(),
            }
        ));
        assert!(gate.answer_task(
            second,
            TaskAnswer {
                ok: true,
                conversation_id: "new".into(),
                title: "New".into(),
                error: String::new(),
            }
        ));
        let answer = current
            .wait(&AtomicBool::new(false), Duration::from_secs(1))
            .unwrap();
        assert_eq!(answer.conversation_id, "new");
    }

    #[test]
    fn a_running_task_refuses_the_move() {
        let err = refuse_move(true, true).unwrap_err();
        assert!(err.to_string().contains("running"), "{err}");
        assert!(refuse_move(false, false)
            .unwrap_err()
            .to_string()
            .contains("paired"));
        assert!(refuse_move(false, true).is_ok());
    }

    #[test]
    fn listing_lifts_a_project_bot_once_and_keeps_its_tasks() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("proj");
        let data = root.path().join("data");
        let service = crate::open_server(&project, &data).unwrap();
        let bot = Conversation {
            id: "bot-1".into(),
            title: "Ada".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-02T00:00:00Z".into(),
            kind: "bot".into(),
            messages: vec![json!({"role":"user","content":"hello"})],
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
        let task = Conversation {
            id: "task-1".into(),
            title: "Fix".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "chat".into(),
            messages: vec![json!({"role":"user","content":"do it"})],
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
        service.save_conversation(&bot).unwrap();
        service.save_conversation(&task).unwrap();
        let removed = lift_store(&data, &project.to_string_lossy(), &service.store_dir).unwrap();
        assert_eq!(removed, vec!["bot-1".to_string()]);
        assert!(service.get_conversation("bot-1").is_err());
        assert_eq!(
            service
                .get_conversation("task-1")
                .unwrap()
                .parent_id
                .as_deref(),
            Some("bot-1")
        );
        let record = read_record(&data, "bot-1").unwrap();
        assert_eq!(record.messages[0]["content"], "hello");
        assert_eq!(record.tasks[0].id, "task-1");
        assert_eq!(record.instructions, "Be brief.");
        let mut changed = record.clone();
        changed.title = "Changed".into();
        write_record(&data, &changed).unwrap();
        service.save_conversation(&bot).unwrap();
        lift_store(&data, &project.to_string_lossy(), &service.store_dir).unwrap();
        assert_eq!(read_record(&data, "bot-1").unwrap().title, "Changed");
        assert!(service.get_conversation("task-1").is_ok());
    }

    #[test]
    fn local_task_model_uses_the_catalog_path() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("app");
        fs::create_dir_all(&project).unwrap();
        write_record(root.path(), &sample("bot-1")).unwrap();
        let path = project.to_string_lossy().into_owned();
        let turn = BotTurn {
            id: "bot-1".into(),
            prompt: "work".into(),
            model: "grok-4".into(),
            effort: String::new(),
            permission: "ask".into(),
            context_window: None,
            catalog: vec![CatalogProject {
                name: "App".into(),
                path: path.clone(),
                on_bot_machine: true,
                desktop_path: String::new(),
            }],
        };
        let mut record = read_record(root.path(), "bot-1").unwrap();
        let gate = crate::turn::TurnGate::new();
        let text = start_task_tool(
            root.path(),
            &mut record,
            &turn.catalog,
            &format!(r#"{{"title":"Ship","prompt":"ship it","project":"{path}"}}"#),
            &AtomicBool::new(false),
            &gate,
            &mut |entry, title, prompt, bot| save_task(entry, title, prompt, bot, root.path()),
            &mut |_| {},
        );
        assert!(text.contains("running"), "{text}");
        let opened = crate::open_server(&project, root.path()).unwrap();
        let saved = opened.get_conversation(&record.tasks[0].id).unwrap();
        assert_eq!(saved.parent_id.as_deref(), Some("bot-1"));
        assert_eq!(saved.messages[0]["content"], "ship it");
    }

    #[test]
    fn get_bot_file_reads_a_note_and_refuses_a_path_outside() {
        let root = tempfile::tempdir().unwrap();
        write_record(root.path(), &sample("bot-1")).unwrap();
        put_file(root.path(), "bot-1", "notes.md", b"hello").unwrap();
        let outside = handle_store(
            root.path(),
            ClientFrame::GetBotFile {
                id: "bot-1".into(),
                path: "../secret".into(),
            },
        );
        assert!(matches!(outside, ServerFrame::Error { .. }), "{outside:?}");
        let frame = handle_store(
            root.path(),
            ClientFrame::GetBotFile {
                id: "bot-1".into(),
                path: "notes.md".into(),
            },
        );
        let ServerFrame::BotFileBytes { bytes, path } = frame else {
            panic!("{frame:?}");
        };
        assert_eq!(path, "notes.md");
        let decoded =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, bytes).unwrap();
        assert_eq!(decoded, b"hello");
    }
}
