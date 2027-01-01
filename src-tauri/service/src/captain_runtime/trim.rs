//! A continued member with a long history starts its next pass from a digest.
//! The digest is built from the transcript without a model call and stored as
//! an ordinary compaction, so the full transcript stays for the UI and `recall_work`.

use super::*;
use crate::captain_plan::{self as plan, Outcome};
use crate::compact::{self, Compaction};

/// Context size from which a continued member is trimmed.
const LARGE: u64 = 50_000;
const OPENS: &str = "Digest of your earlier passes. The tool output behind them was left out; reread a file when you need its contents.";
const STORY_CHARS: usize = 12_000;

fn is_digest(summary: &str) -> bool {
    summary.trim_start().starts_with(OPENS)
}

fn closes(row: &Value) -> bool {
    field(row, "role") == "assistant" && !field(row, "content").is_empty() && row["tool_calls"].as_array().is_none_or(Vec::is_empty)
}

fn digest(child: &Conversation, before: Option<&Compaction>) -> String {
    let rows = &child.messages;
    let mut parts = vec![OPENS.to_string()];
    // A summary a model wrote earlier holds findings no report may repeat.
    if let Some(old) = before.filter(|old| !is_digest(&old.summary)) {
        parts.push(format!("Earlier summary:\n{}", plan::cut(&old.summary, 4000)));
    }
    let mut story = recall::story(rows, 600, 4000);
    // The record kept beside every summary holds the first task in full.
    if story.first().is_some_and(|first| first.starts_with("Task: ")) {
        story.remove(0);
    }
    if !story.is_empty() {
        parts.push(recall::newest(story, STORY_CHARS));
    }
    let run = captain::current_run(rows);
    let finished = captain::closing(rows).is_some_and(|report| plan::outcome(report) == Outcome::Done);
    if !finished {
        let notes: Vec<String> = run.iter().filter(|row| field(row, "role") == "assistant" && !closes(row) && !field(row, "content").is_empty()).map(|row| format!("- {}", plan::cut(field(row, "content"), 400))).collect();
        if !notes.is_empty() {
            parts.push(format!("Your notes during the unfinished pass:\n{}", notes[notes.len().saturating_sub(6)..].join("\n")));
        }
    }
    let (_, read) = recall::files(rows);
    if !read.is_empty() {
        parts.push(format!("Files you read: {}", read[read.len().saturating_sub(20)..].join(", ")));
    }
    let mut commands: Vec<(String, &str)> = Vec::new();
    for (_, name, args, result) in plan::answered(run) {
        if name != "run_command" {
            continue;
        }
        let args: Value = serde_json::from_str(args).unwrap_or_default();
        let command = plan::cut(&field(&args, "command").split_whitespace().collect::<Vec<_>>().join(" "), 200);
        if !command.is_empty() {
            commands.retain(|(known, _)| *known != command);
            commands.push((command, result));
        }
    }
    let recent = &commands[commands.len().saturating_sub(6)..];
    if !recent.is_empty() {
        let lines: Vec<String> = recent
            .iter()
            .enumerate()
            .map(|(i, (command, result))| {
                if finished || i + 2 < recent.len() {
                    return format!("- {command}");
                }
                let count = result.chars().count();
                format!("- {command}\n  ended with: {}", result.chars().skip(count.saturating_sub(600)).collect::<String>())
            })
            .collect();
        parts.push(format!("Last commands you ran:\n{}", lines.join("\n")));
    }
    parts.join("\n\n")
}

/// Give a finished member more to do. Only for one that is not running.
pub(super) fn reopen(service: &ProjectService, child: Conversation, author: &str, text: &str, permission: &str) -> Result<Conversation> {
    let before = child.compaction.as_ref().map(|c| Compaction { summary: c.summary.clone(), through: c.through }).filter(|c| !c.summary.trim().is_empty() && c.through > 0 && (c.through as usize) < child.messages.len());
    let from = before.as_ref().map_or(0, |c| c.through as usize);
    let measured = child.context_usage.as_ref().map_or(0, |u| u.prompt_tokens);
    let size = if measured > 0 { measured } else { compact::estimate_tokens(&child.messages[from..]) };
    let summary = (size >= LARGE).then(|| digest(&child, before.as_ref()));
    let mut child = captain::reopen_teammate(service, child, author, text, permission)?;
    if let Some(summary) = summary {
        let at = child.messages.len() - 1;
        if let Some(state) = compact::commit_fold(&mut child.messages, &summary, at) {
            child.compaction = Some(crate::store::Compaction { summary: state.summary, through: state.through });
            // The old measure would fold the new pass at once.
            if let Some(usage) = child.context_usage.as_mut() {
                *usage = crate::store::ChatUsage { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };
            }
            service.save_conversation(&child)?;
        }
    }
    Ok(child)
}
