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

pub(super) use twanagent_service::{Fit, FoldStep};

pub(super) fn context_failure_text(message: &str) -> &str {
    if twanagent_service::compact::is_context_length_error(message) {
        CONTEXT_LIMIT_MESSAGE
    } else {
        message
    }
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
    *compaction = Some(super::compaction(next));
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
        let text = agent_instructions(
            Path::new("workspace"),
            "",
            "approve-all",
            "any-model",
            false,
            "chat",
        );
        assert!(text.contains("edit_file"), "{text}");
        assert!(text.contains("write_file"), "{text}");
        assert!(
            text.contains("Never change file contents from the shell"),
            "{text}"
        );
    }
}
