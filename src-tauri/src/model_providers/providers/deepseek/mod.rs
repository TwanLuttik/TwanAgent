//! DeepSeek chat completions.

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter};

use crate::error::{Error, Result};
use crate::grok_cli::{effort_label, DevEffort, DevModel};
use crate::model_providers::event::StreamPiece;
use crate::workspace::types::DevChatEvent;

pub const PROVIDER_DEEPSEEK: &str = "deepseek";
pub const SIGN_IN_ERROR: &str = "DeepSeek isn’t signed in. Add a DeepSeek API key in Settings.";

pub fn deepseek_models() -> Vec<DevModel> {
    twanagent_service::deepseek::catalog()
        .iter()
        .map(|(id, name, efforts)| {
            let mut capabilities = vec!["thinking".into(), "effort".into()];
            if twanagent_service::deepseek::accepts_images(id) {
                capabilities.insert(0, "vision".into());
            }
            DevModel {
                id: (*id).into(),
                name: (*name).into(),
                efforts: efforts
                    .iter()
                    .map(|effort| DevEffort {
                        id: (*effort).into(),
                        label: if *effort == "none" {
                            "None".into()
                        } else {
                            effort_label(effort)
                        },
                    })
                    .collect(),
                context_window: Some(twanagent_service::deepseek::CONTEXT_WINDOW),
                context_windows: Vec::new(),
                provider: PROVIDER_DEEPSEEK.into(),
                capabilities,
            }
        })
        .collect()
}

/// Saved key, then `DEEPSEEK_API_KEY`.
pub fn resolve_deepseek_auth(data_dir: &std::path::Path) -> Option<String> {
    crate::secrets::resolve_deepseek_key_on_disk(data_dir)
}

/// A named chat login, then the saved key. A missing id keeps the saved key.
pub fn resolve_deepseek_auth_for_chat(
    data_dir: &std::path::Path,
    stored: Option<&str>,
) -> Option<String> {
    if let Some(token) =
        crate::model_providers::accounts::token_for(data_dir, PROVIDER_DEEPSEEK, stored)
    {
        return Some(token);
    }
    resolve_deepseek_auth(data_dir)
}

pub async fn stream(
    app: &AppHandle,
    stream_id: &str,
    token: &str,
    messages: serde_json::Value,
    model: &str,
    effort: Option<&str>,
    tools: &serde_json::Value,
    cancel: Arc<AtomicBool>,
) -> Result<()> {
    let body = twanagent_service::deepseek::chat_body(model, effort, &messages, tools);
    let resp = match crate::model_providers::runner::until_stopped(
        &cancel,
        crate::model_providers::runner::http_client()
            .post(twanagent_service::deepseek::CHAT_URL)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .json(&body)
            .send(),
    )
    .await
    {
        Err(()) => return Err(Error::Other("Stopped.".into())),
        Ok(Err(err)) => return Err(Error::Other(format!("DeepSeek request failed: {err}"))),
        Ok(Ok(resp)) => resp,
    };
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(Error::Other(
            twanagent_service::deepseek::http_error_message(status.as_u16(), &text),
        ));
    }
    let fallback = Arc::new(Mutex::new(Fallback::default()));
    let parse_slot = fallback.clone();
    let stop_slot = fallback.clone();
    crate::model_providers::runner::consume_sse(
        app,
        stream_id,
        resp,
        cancel,
        move |data| parse_data(data, &parse_slot),
        move |session| {
            let held = stop_slot
                .lock()
                .ok()
                .map(|slot| slot.clone())
                .unwrap_or_default();
            if !session.saw_reasoning() && !held.reasoning.is_empty() {
                crate::workspace::chat::note_round_piece(stream_id, "reasoning", &held.reasoning);
                let _ = app.emit(
                    "dev-chat",
                    DevChatEvent {
                        stream_id: stream_id.into(),
                        kind: "reasoning".into(),
                        text: Some(held.reasoning),
                        tool_calls: None,
                        usage: None,
                        thinking: None,
                        reasoning_items: None,
                        content_blocks: None,
                        conversation: None,
                        epoch: 0,
                    },
                );
            }
            if !session.has_tools() {
                push_message_tools(session, &held.message_tools);
            }
            twanagent_service::xai::unseen_reply_tail(&session.streamed_text(), &held.text)
        },
    )
    .await
}

#[derive(Clone, Default)]
struct Fallback {
    text: String,
    reasoning: String,
    message_tools: Vec<twanagent_service::xai::ToolFragment>,
}

fn push_message_tools(
    session: &mut crate::model_providers::runner::StreamSession,
    calls: &[twanagent_service::xai::ToolFragment],
) {
    for call in calls {
        if call.name.is_empty() {
            continue;
        }
        session.push(StreamPiece::ToolStart {
            index: call.index,
            id: call.id.clone(),
            name: call.name.clone(),
        });
        if !call.arguments.is_empty() {
            session.push(StreamPiece::ToolDelta {
                index: call.index,
                partial: call.arguments.clone(),
            });
        }
    }
}

fn parse_data(data: &str, fallback: &Mutex<Fallback>) -> Vec<StreamPiece> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(data) else {
        return Vec::new();
    };
    if let Some(message) = twanagent_service::deepseek::stream_error_message(&json) {
        return vec![StreamPiece::Failed(message)];
    }
    let mut pieces = Vec::new();
    if let Some(usage) = twanagent_service::xai::parse_usage(&json) {
        pieces.push(StreamPiece::Usage {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            cache_read_tokens: twanagent_service::xai::reported_cache(&json).unwrap_or(u64::MAX),
            cache_creation_tokens: 0,
        });
    }
    let Some(choice) = json.get("choices").and_then(|rows| rows.get(0)) else {
        return pieces;
    };
    let delta = choice
        .get("delta")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let text = delta
        .get("content")
        .map(twanagent_service::xai::text_from_content)
        .unwrap_or_default();
    if !text.is_empty() {
        pieces.push(StreamPiece::Delta(text));
    }
    let thought = twanagent_service::xai::reasoning_from_delta(&delta);
    if !thought.is_empty() {
        pieces.push(StreamPiece::Reasoning(thought));
    }
    let message_text = twanagent_service::xai::fallback_choice_text(choice);
    let message_thought = twanagent_service::xai::message_reasoning(choice);
    let message_tools = twanagent_service::xai::message_tool_calls(choice);
    if !message_text.is_empty() || !message_thought.is_empty() || !message_tools.is_empty() {
        if let Ok(mut slot) = fallback.lock() {
            if !message_text.is_empty() {
                slot.text = message_text;
            }
            if !message_thought.is_empty() {
                slot.reasoning = message_thought;
            }
            if !message_tools.is_empty() {
                slot.message_tools = message_tools;
            }
        }
    }
    for call in twanagent_service::xai::tool_fragments(&delta) {
        if !call.id.is_empty() || !call.name.is_empty() {
            pieces.push(StreamPiece::ToolStart {
                index: call.index,
                id: call.id,
                name: call.name,
            });
        }
        if !call.arguments.is_empty() {
            pieces.push(StreamPiece::ToolDelta {
                index: call.index,
                partial: call.arguments,
            });
        }
    }
    if let Some(message) = twanagent_service::deepseek::choice_stop_error(choice) {
        pieces.push(StreamPiece::Failed(message.to_string()));
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_lists_flash_and_pro() {
        let rows = deepseek_models();
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["deepseek-flash", "deepseek-v4-pro"]
        );
        assert!(rows.iter().all(|row| row.provider == PROVIDER_DEEPSEEK));
        assert!(rows
            .iter()
            .all(|row| row.context_window == Some(twanagent_service::deepseek::CONTEXT_WINDOW)));
        assert!(rows[0].capabilities.iter().any(|cap| cap == "vision"));
        assert!(!rows[1].capabilities.iter().any(|cap| cap == "vision"));
        assert_eq!(rows[0].efforts[0].id, "none");
        assert_eq!(rows[0].efforts[0].label, "None");
        assert_eq!(rows[1].name, "DeepSeek V4 Pro");
    }

    #[test]
    fn named_account_is_used_and_the_saved_key_stays() {
        let dir = tempfile::tempdir().unwrap();
        crate::secrets::set_deepseek_key(dir.path(), "sk-saved-key").unwrap();
        let list = crate::model_providers::accounts::save_provider_account(
            dir.path(),
            PROVIDER_DEEPSEEK,
            None,
            "Work",
            "sk-named-work-token",
        )
        .unwrap();
        let stored = format!(r#"{{"deepseek":"{}"}}"#, list.accounts[0].id);
        assert_eq!(
            resolve_deepseek_auth_for_chat(dir.path(), Some(&stored)).as_deref(),
            Some("sk-named-work-token")
        );
        assert_eq!(
            crate::secrets::get_deepseek_key(dir.path()).as_deref(),
            Some("sk-saved-key")
        );
        assert_eq!(
            resolve_deepseek_auth_for_chat(dir.path(), Some(r#"{"anthropic":"abc"}"#)),
            resolve_deepseek_auth(dir.path())
        );
    }
}
