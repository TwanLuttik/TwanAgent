//! MiniMax text chat. The request is the Anthropic Messages body with MiniMax's own caps.
//! Login and the `mmx` CLI stay with the desktop. The server only needs the URL and the body.

use serde_json::Value;

use super::anthropic::to_messages_body_with_images;

pub const KEY_REJECTED: &str = "MiniMax rejected the API key.";
const GLOBAL_HOST: &str = "https://api.minimax.io";

/// A MiniMax text model. The prefix is case-sensitive, matching the API ids.
pub fn is_minimax_model(id: &str) -> bool {
    has_prefix(id) || super::custom::claimed_by(id, super::ProviderId::Minimax)
}

pub(super) fn has_prefix(id: &str) -> bool {
    let id = id.trim();
    let Some(rest) = id.strip_prefix("MiniMax-") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '.')
}

/// `{base}/anthropic/v1/messages`. Empty base uses the global host.
pub fn messages_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let base = if base.is_empty() { GLOBAL_HOST } else { base };
    format!("{base}/anthropic/v1/messages")
}

pub fn http_error_message(status: u16, body: &str) -> String {
    if status == 401 || status == 403 {
        return KEY_REJECTED.into();
    }
    format!(
        "MiniMax error {status}: {}",
        body.chars().take(400).collect::<String>()
    )
}

/// Catalog window when the chat did not choose one. M2 is 204.8k. M3 and M4 are 1M.
/// A chosen 512k stays on the conversation and is not replaced by this.
pub fn context_window_for(id: &str) -> Option<u64> {
    if !is_minimax_model(id) {
        return None;
    }
    Some(if family(id) == "M2" {
        204_800
    } else {
        1_000_000
    })
}

/// Output cap sent as `max_tokens`. MiniMax reserves it against the context window.
pub fn max_output_tokens(id: &str) -> u32 {
    let id = id.trim();
    if !is_minimax_model(id) {
        return 4_096;
    }
    let cap = if id == "MiniMax-M4" { 131_072 } else { 128_000 };
    super::custom::output_cap(id, cap)
}

/// The model family. `MiniMax-M3.1-Flash` is `M3`, `MiniMax-M2.7-highspeed` is `M2`.
/// Empty when the id is not a MiniMax text model.
pub fn family(id: &str) -> &str {
    let id = id.trim();
    let Some(rest) = id.strip_prefix("MiniMax-") else {
        return "";
    };
    rest.split('.').next().unwrap_or("")
}

/// The id the API answers to.
///
/// The picker used to offer `MiniMax-M3.1-Flash-Preview`. The API renamed it,
/// so a chat that still carries the old id has to be sent the new one.
pub fn api_model_id(model: &str) -> &str {
    match model.trim() {
        "MiniMax-M3.1-Flash-Preview" => "MiniMax-M3.1-Flash",
        other => other,
    }
}

/// OpenAI-shaped messages become the Messages body MiniMax accepts.
/// `max_output` is the model's output cap. Effort is not an Anthropic output_config field here.
/// M3, M3.1 and M4 understand images. M2 rejects an image block, so those bytes stay off the request.
pub fn accepts_images(model: &str) -> bool {
    matches!(family(model), "M3" | "M4")
}

pub fn to_minimax_body(messages: &Value, model: &str, tools: &Value, max_output: u32) -> Value {
    let mut body =
        to_messages_body_with_images(messages, model, None, tools, accepts_images(model));
    body["model"] = Value::String(api_model_id(model).to_string());
    body["max_tokens"] = Value::from(max_output);
    if let Some(obj) = body.as_object_mut() {
        obj.remove("output_config");
        if is_minimax_model(model) {
            obj.insert("thinking".into(), serde_json::json!({ "type": "adaptive" }));
        } else {
            obj.remove("thinking");
        }
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matcher_claims_minimax_ids_only() {
        assert!(is_minimax_model("MiniMax-M3"));
        assert!(is_minimax_model(" MiniMax-M2.7 "));
        assert!(is_minimax_model("MiniMax-Future-1"));
        assert!(!is_minimax_model("minimax-m3"));
        assert!(!is_minimax_model("MiniMax-"));
        assert!(!is_minimax_model(""));
    }

    #[test]
    fn the_family_is_the_part_before_the_dot() {
        assert_eq!(family("MiniMax-M4"), "M4");
        assert_eq!(family("MiniMax-M3"), "M3");
        assert_eq!(family("MiniMax-M3.1-Flash"), "M3");
        assert_eq!(family("MiniMax-M2.7-highspeed"), "M2");
        assert_eq!(family("minimax-m3"), "");
        assert_eq!(family("grok-4.6"), "");
    }

    #[test]
    fn the_preview_id_is_sent_as_the_current_one() {
        assert_eq!(
            api_model_id("MiniMax-M3.1-Flash-Preview"),
            "MiniMax-M3.1-Flash"
        );
        assert_eq!(api_model_id("MiniMax-M3"), "MiniMax-M3");
        assert_eq!(api_model_id(" MiniMax-M4 "), "MiniMax-M4");
        let body = to_minimax_body(
            &serde_json::json!([{ "role": "user", "content": "hi" }]),
            "MiniMax-M3.1-Flash-Preview",
            &serde_json::json!([]),
            128_000,
        );
        assert_eq!(body["model"], "MiniMax-M3.1-Flash");
    }

    #[test]
    fn images_reach_m3_and_m4_but_not_m2() {
        assert!(accepts_images("MiniMax-M3"));
        assert!(accepts_images("MiniMax-M3.1-Flash"));
        assert!(accepts_images("MiniMax-M4"));
        assert!(!accepts_images("MiniMax-M2.7"));
        assert!(!accepts_images("MiniMax-M2.7-highspeed"));
        assert!(!accepts_images("MiniMax-M40"));
        assert!(!accepts_images("grok-4.6"));
        assert!(!accepts_images(""));
    }

    #[test]
    fn body_uses_the_caller_cap_and_drops_effort() {
        let body = to_minimax_body(
            &serde_json::json!([
                { "role": "system", "content": "You are MiniMax." },
                { "role": "user", "content": "hi" }
            ]),
            "MiniMax-M3",
            &serde_json::json!([]),
            128_000,
        );
        assert_eq!(body["model"], "MiniMax-M3");
        assert_eq!(body["max_tokens"], 128_000);
        assert_eq!(body["system"], "You are MiniMax.");
        assert!(body.get("output_config").is_none());
        assert_eq!(body["thinking"]["type"], "adaptive");
        let with_image = to_minimax_body(
            &serde_json::json!([{
                "role": "user",
                "content": "see [board.png]",
                "images": [{ "name": "board.png", "dataUrl": "data:image/png;base64,aaaa" }]
            }]),
            "MiniMax-M3.1-Flash",
            &serde_json::json!([]),
            128_000,
        );
        assert_eq!(with_image["messages"][0]["content"][0]["text"], "see");
        assert_eq!(with_image["messages"][0]["content"][1]["type"], "image");
        assert_eq!(
            with_image["messages"][0]["content"][1]["source"]["data"],
            "aaaa"
        );
        let older = to_minimax_body(
            &serde_json::json!([{
                "role": "user",
                "content": "see",
                "images": [{ "name": "board.png", "dataUrl": "data:image/png;base64,aaaa" }]
            }]),
            "MiniMax-M2.7",
            &serde_json::json!([]),
            128_000,
        );
        assert!(older["messages"][0]["content"]
            .as_array()
            .unwrap()
            .iter()
            .all(|block| block["type"] != "image"));
        assert_eq!(
            messages_url(""),
            "https://api.minimax.io/anthropic/v1/messages"
        );
        assert_eq!(
            messages_url("https://api.minimax.cn/"),
            "https://api.minimax.cn/anthropic/v1/messages"
        );
    }
}
