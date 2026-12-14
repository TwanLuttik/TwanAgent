use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::AppHandle;

use super::drive::stream_round;
use super::subagent::{emit_subagent, forget_stream};
use super::tools::{group_prompt, strip_capability_lines};
use super::{
    emit_saved, record_round_usage, save, stopped, stopped_flag, LiveTurn, CONTEXT_LIMIT_MESSAGE,
};

pub(super) fn agent_instructions(
    workspace: &Path,
    system: &str,
    permission: &str,
    model: &str,
    plan: bool,
    conversation_id: &str,
) -> String {
    let base = if system.trim().is_empty() {
        let perm = match permission {
            "approve-all" => "File edits and shell commands run without asking.",
            "read-only" => "Read-only: do not edit files or run shell commands.",
            _ => "File edits apply immediately. Shell commands require the user to approve.",
        };
        let plan_line = if plan {
            " Plan mode tools are available. Use them only when the user asks for a plan."
        } else {
            ""
        };
        format!(
            "You are a coding agent in TwanAgent ({model}).\nWorkspace: {}\n{perm}{plan_line}\nEdit files only with edit_file or write_file. Never change file contents from the shell. Don't commit unless asked. Be concise.",
            workspace.display()
        )
    } else {
        system.trim().to_string()
    };
    let base = format!("{base}{}", group_prompt(workspace));
    let base = strip_capability_lines(&base);
    let block = twanagent_service::capabilities::prompt_block(conversation_id);
    let base = if block.is_empty() {
        base
    } else if base.is_empty() {
        block
    } else {
        format!("{base}\n{block}")
    };
    base
}

pub(super) fn build_prompt(
    workspace: &Path,
    transcript: &[Value],
    compaction: Option<&super::super::types::DevCompaction>,
    system: &str,
    permission: &str,
    model: &str,
    plan: bool,
    conversation_id: &str,
) -> Vec<Value> {
    let base = agent_instructions(workspace, system, permission, model, plan, conversation_id);
    let held = compaction.map(super::service_compaction);
    let context = twanagent_service::compact::messages_for_context(transcript, held.as_ref());
    let mut messages = vec![json!({ "role": "system", "content": base })];
    messages.extend(twanagent_service::compact::api_messages(&context));
    messages
}

pub(super) use twanagent_service::{Fit, FoldStep};

pub(super) fn context_failure_text(message: &str) -> &str {
    if twanagent_service::compact::is_context_length_error(message) {
        CONTEXT_LIMIT_MESSAGE
    } else {
        message
    }
}

/// The next prompt is measured from the last stored round, not from the webview.
pub(super) fn load_budget(
    data_dir: &Path,
    workspace: &str,
    id: &str,
) -> (u64, Option<super::super::types::DevCompaction>, u64) {
    let dir = super::super::conv::conv_store_dir(data_dir, workspace);
    let Ok(row) = crate::store::with_conn(&dir, |conn| crate::store::get_conversation(conn, id))
    else {
        return (0, None, 0);
    };
    let tokens = row
        .context_usage
        .as_ref()
        .map(|usage| usage.prompt_tokens)
        .unwrap_or(0);
    let window = row.context_window.filter(|value| *value > 0).unwrap_or(0);
    (tokens, row.compaction, window)
}

pub(super) fn fit_prompt(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    id: &str,
    model: &str,
    effort: &str,
    window: u64,
    cancel: &Arc<AtomicBool>,
    live: &Arc<LiveTurn>,
    transcript: &mut Vec<Value>,
    compaction: &mut Option<super::super::types::DevCompaction>,
    prompt_tokens: &mut u64,
    child_id: Option<&str>,
) -> Fit {
    if stopped(live) || stopped_flag(cancel) {
        return Fit::Stopped;
    }
    let held = compaction.as_ref().map(super::service_compaction);
    let can_fold = twanagent_service::compact::plan_fold(transcript, held.as_ref()).is_some();
    twanagent_service::budget_fit(model, window, *prompt_tokens, can_fold, |times| {
        fold_up_to(
            app,
            data_dir,
            workspace,
            workspace_key,
            id,
            model,
            effort,
            window,
            cancel,
            live,
            transcript,
            compaction,
            prompt_tokens,
            child_id,
            times,
        )
    })
}

pub(super) fn recover_overflow(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    id: &str,
    model: &str,
    effort: &str,
    window: u64,
    cancel: &Arc<AtomicBool>,
    live: &Arc<LiveTurn>,
    transcript: &mut Vec<Value>,
    compaction: &mut Option<super::super::types::DevCompaction>,
    prompt_tokens: &mut u64,
    overflow_retries: &mut u8,
    message: &str,
    child_id: Option<&str>,
) -> bool {
    twanagent_service::budget_recover(overflow_retries, message, || {
        fold_up_to(
            app,
            data_dir,
            workspace,
            workspace_key,
            id,
            model,
            effort,
            window,
            cancel,
            live,
            transcript,
            compaction,
            prompt_tokens,
            child_id,
            4,
        )
    })
}

fn fold_up_to(
    app: &AppHandle,
    data_dir: &Path,
    workspace: &Path,
    workspace_key: &str,
    id: &str,
    model: &str,
    effort: &str,
    window: u64,
    cancel: &Arc<AtomicBool>,
    live: &Arc<LiveTurn>,
    transcript: &mut Vec<Value>,
    compaction: &mut Option<super::super::types::DevCompaction>,
    prompt_tokens: &mut u64,
    child_id: Option<&str>,
    times: u8,
) -> FoldStep {
    twanagent_service::fold_steps(
        times,
        || stopped(live) || stopped_flag(cancel),
        || {
            fold_once(
                app,
                data_dir,
                workspace,
                workspace_key,
                id,
                model,
                effort,
                window,
                cancel,
                live,
                transcript,
                compaction,
                prompt_tokens,
                child_id,
            )
        },
    )
}

fn fold_once(
    app: &AppHandle,
    data_dir: &Path,
    _workspace: &Path,
    workspace_key: &str,
    id: &str,
    model: &str,
    effort: &str,
    window: u64,
    cancel: &Arc<AtomicBool>,
    live: &Arc<LiveTurn>,
    transcript: &mut Vec<Value>,
    compaction: &mut Option<super::super::types::DevCompaction>,
    prompt_tokens: &mut u64,
    child_id: Option<&str>,
) -> FoldStep {
    let held = compaction.as_ref().map(super::service_compaction);
    let Some(plan) = twanagent_service::compact::plan_fold(transcript, held.as_ref()) else {
        return FoldStep::None;
    };
    if stopped(live) || stopped_flag(cancel) {
        return FoldStep::Stopped;
    }
    let stream_id = match child_id {
        Some(child) => format!("compact:{child}"),
        None => format!("compact:{id}"),
    };
    // A child summary is not the chat id Stop cancels on its own. Remember it with the
    // other child streams so the same click reaches this request.
    if child_id.is_some() {
        if let Ok(mut streams) = live.child_streams.lock() {
            streams.push(stream_id.clone());
        }
    }
    let round = match stream_round(
        app,
        id,
        &stream_id,
        None,
        model,
        effort,
        window,
        twanagent_service::compact::compaction_prompt(&plan.older, &plan.previous_summary),
        cancel,
        None,
        true,
        Vec::new(),
    )
    .await_round()
    {
        Ok(round) => {
            if child_id.is_some() {
                forget_stream(live, &stream_id);
            }
            round
        }
        Err(_) => {
            if child_id.is_some() {
                forget_stream(live, &stream_id);
            }
            return if stopped(live) || stopped_flag(cancel) {
                FoldStep::Stopped
            } else {
                FoldStep::None
            };
        }
    };
    record_round_usage(data_dir, workspace_key, id, model, round.usage.as_ref());
    if stopped(live) || stopped_flag(cancel) || round.error.as_deref() == Some("Stopped.") {
        return FoldStep::Stopped;
    }
    if round.error.is_some() {
        return FoldStep::None;
    }
    let summary = if !round.text.trim().is_empty() {
        round.text.trim().to_string()
    } else {
        round.reasoning.trim().to_string()
    };
    let Some(next) = twanagent_service::compact::commit_fold(transcript, &summary, plan.through)
    else {
        return FoldStep::None;
    };
    // The summary request is not the size of the next prompt.
    *prompt_tokens = 0;
    *compaction = Some(super::dev_compaction(next));
    if let Some(state) = compaction.as_ref() {
        persist_fold(
            app,
            data_dir,
            workspace_key,
            id,
            live,
            transcript,
            state,
            child_id,
        );
    }
    FoldStep::Folded
}

/// Parent folds are stored on the conversation. A child folds in memory only.
fn persist_fold(
    app: &AppHandle,
    data_dir: &Path,
    workspace_key: &str,
    id: &str,
    live: &super::LiveTurn,
    transcript: &[Value],
    compaction: &super::super::types::DevCompaction,
    child_id: Option<&str>,
) {
    if let Some(child_id) = child_id {
        emit_subagent(
            app,
            id,
            "update",
            child_id,
            json!({ "messages": transcript }),
        );
        return;
    }
    let cleared = super::super::types::DevChatUsage {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
    };
    // The notice is inserted in the middle, so every later row shifts.
    live.saved_len
        .store(0, std::sync::atomic::Ordering::Relaxed);
    save(data_dir, workspace_key, id, transcript, 0, Some(&cleared));
    let dir = super::super::conv::conv_store_dir(data_dir, workspace_key);
    let _ = crate::store::with_conn(&dir, |conn| {
        crate::store::set_conversation_compaction(conn, id, compaction)
    });
    emit_saved(app, id, transcript, 0, Some(&cleared), Some(compaction));
    live.saved_len
        .store(transcript.len(), std::sync::atomic::Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_system_prompt_forbids_shell_file_edits_for_every_model() {
        let prompt = build_prompt(
            Path::new("workspace"),
            &[],
            None,
            "",
            "approve-all",
            "any-model",
            false,
            "chat",
        );
        let text = prompt[0]["content"].as_str().unwrap();
        assert!(text.contains("edit_file"), "{text}");
        assert!(text.contains("write_file"), "{text}");
        assert!(
            text.contains("Never change file contents from the shell"),
            "{text}"
        );
    }

    #[test]
    fn the_next_round_starts_from_the_stored_prompt_and_summary() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("proj");
        std::fs::create_dir_all(&workspace).unwrap();
        let ws = workspace.to_str().unwrap();
        let row = crate::workspace::Conversation {
            id: "c1".into(),
            title: "Hello".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            kind: "chat".into(),
            messages: vec![json!({ "role": "user", "content": "hi" })],
            context_usage: Some(crate::workspace::types::DevChatUsage {
                prompt_tokens: 400_000,
                completion_tokens: 10,
                total_tokens: 400_010,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
            }),
            compaction: Some(crate::workspace::types::DevCompaction {
                summary: "Read the first files.".into(),
                through: 5,
            }),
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
        };
        let store = crate::workspace::conv::conv_store_dir(dir.path(), ws);
        crate::store::with_conn(&store, |conn| crate::store::save_conversation(conn, &row))
            .unwrap();
        let (tokens, compaction, window) = load_budget(dir.path(), ws, "c1");
        assert_eq!(tokens, 400_000);
        assert_eq!(window, 0);
        let compaction = compaction.expect("summary");
        assert_eq!(compaction.summary, "Read the first files.");
        assert_eq!(compaction.through, 5);
        let (missing, none, missing_window) = load_budget(dir.path(), ws, "missing");
        assert_eq!(missing, 0);
        assert!(none.is_none());
        assert_eq!(missing_window, 0);
    }

    #[test]
    fn the_model_prompt_sends_the_summary_instead_of_the_folded_reads() {
        let mut stored = vec![
            json!({ "role": "user", "content": "find the crash" }),
            json!({ "role": "assistant", "content": "", "reasoning": "private thought", "tool_calls": [{ "id": "1", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "1", "content": "first-file" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "2", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "2", "content": "second-file" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "3", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "3", "content": "third-file" }),
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "4", "name": "read_file", "arguments": "{}" }] }),
            json!({ "role": "tool", "tool_call_id": "4", "content": "last-file" }),
        ];
        let state = super::super::dev_compaction(
            twanagent_service::compact::commit_fold(&mut stored, "Read the first files.", 5)
                .unwrap(),
        );
        let prompt = build_prompt(
            Path::new("workspace"),
            &stored,
            Some(&state),
            "",
            "ask",
            "grok-4.7",
            false,
            "chat",
        );
        let rendered = serde_json::to_string(&prompt).unwrap();
        assert!(rendered.contains("Read the first files."));
        assert!(!rendered.contains("private thought"));
        assert!(!rendered.contains("Conversation compacted"));
        assert!(!rendered.contains("first-file"));
        assert!(rendered.contains("last-file"));
        assert!(prompt
            .iter()
            .any(|msg| msg["tool_calls"][0]["id"].as_str() == Some("4")));
        assert!(prompt
            .iter()
            .all(|msg| msg["tool_calls"][0]["id"].as_str() != Some("1")));
    }
}
