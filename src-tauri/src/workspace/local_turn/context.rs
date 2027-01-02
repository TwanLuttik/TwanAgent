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
    let given = system.trim();
    // A spawned worktree chat sends only this sentence. It still needs the coding prompt.
    let worktree_note = given.starts_with("This checkout is worktree ");
    let base = if given.is_empty() || worktree_note {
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
        let browser = if cfg!(target_os = "macos") {
            " Use browser_screenshot to open an http page and look at it. The picture is shown in the chat."
        } else {
            ""
        };
        let prompt = format!(
            "You are a coding agent in TwanAgent ({model}).\nWorkspace: {}\n{perm}{plan_line}\nEdit files only with edit_file or write_file. Never change file contents from the shell. Don't commit unless asked.{browser} Be concise.",
            workspace.display()
        );
        if worktree_note {
            format!("{prompt}\n{given}")
        } else {
            prompt
        }
    } else {
        given.to_string()
    };
    let base = format!("{base}{}", group_prompt(workspace));
    let mut base = strip_capability_lines(&base);
    if permission != "read-only" && !conversation_id.trim().is_empty() {
        use twanagent_service::tool_paths::{scratch_prompt, SCRATCH_PROMPT_START};
        if !base.contains(SCRATCH_PROMPT_START) {
            if !base.is_empty() {
                base.push('\n');
            }
            base.push_str(&scratch_prompt(conversation_id));
        }
    }
    let block = twanagent_service::capabilities::prompt_block(conversation_id);
    let base = if block.is_empty() {
        base
    } else if base.is_empty() {
        block
    } else {
        format!("{base}\n{block}")
    };
    append_app_tools_line(&base)
}

/// Told to every conversation, on every turn. This is not a skill, and it is
/// not written into the transcript when the chat is created.
pub(super) const APP_TOOLS_LINE: &str = "This conversation is running in TwanAgent. Features of the app are function tools on this turn, not a skill and not files to search for. Call the tool when it is in the tool list. Do not look for the feature as a file, a GitHub issue, or an external MCP server.";

pub(super) fn append_app_tools_line(base: &str) -> String {
    if base.contains(APP_TOOLS_LINE) {
        return base.to_string();
    }
    if base.trim().is_empty() {
        APP_TOOLS_LINE.to_string()
    } else {
        format!("{base}\n{APP_TOOLS_LINE}")
    }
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
    record_round_usage(data_dir, workspace_key, id, model, round.usage.as_ref(), round.duration_ms, round.cache_known);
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
        assert!(text.contains(&twanagent_service::tool_paths::scratch_label("chat")), "{text}");
        assert!(text.contains("write_file"), "{text}");
        assert!(
            text.contains("Never change file contents from the shell"),
            "{text}"
        );
    }

    #[test]
    fn every_turn_is_told_that_twanagent_features_are_tools() {
        let text = agent_instructions(Path::new("workspace"), "", "ask", "grok-4.6", false, "chat");
        assert_eq!(text.matches(APP_TOOLS_LINE).count(), 1, "{text}");
        assert!(text.contains("not a skill"), "{text}");
        assert!(!text.contains("mcp__twanagent__"), "{text}");

        let client = format!(
            "You are a coding agent in TwanAgent.\nCall load_skill before you start.\n{APP_TOOLS_LINE}"
        );
        let again = agent_instructions(
            Path::new("workspace"),
            &client,
            "ask",
            "grok-4.6",
            false,
            "chat",
        );
        assert_eq!(again.matches(APP_TOOLS_LINE).count(), 1, "{again}");
        assert!(
            !again.contains("Call load_skill before you start"),
            "{again}"
        );
    }

    #[test]
    fn a_worktree_note_keeps_the_coding_prompt() {
        let note = "This checkout is worktree feat-login on branch feat/login. The main checkout is billing. Edits here do not change the other checkout.";
        let text = agent_instructions(
            Path::new("workspace"),
            note,
            "ask",
            "grok-4.6",
            false,
            "chat",
        );
        assert!(text.contains("You are a coding agent"), "{text}");
        assert!(
            text.contains("Never change file contents from the shell"),
            "{text}"
        );
        assert!(text.contains(note), "{text}");
    }
}
