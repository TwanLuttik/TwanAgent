//! MiniMax text chat. The official CLI is `mmx` (`mmx-cli`).
//!
//! Text goes to the Anthropic-shaped Messages API at `{base}/anthropic/v1/messages`,
//! with the token in `x-api-key`. That is the same wire format Claude uses, so the
//! body and SSE parser stay in `anthropic`. This module owns the model ids, the
//! `mmx` binary, and `~/.mmx/config.json`.

use crate::grok_cli::{effort_label, DevEffort, DevModel};

mod auth;
mod usage;

pub use auth::{
    forget_mmx_version, has_usage_login, minimax_cli_info, mmx_bin, mmx_home, mmx_version,
    resolve_minimax_auth_for_chat, resolve_minimax_auth_fresh, resolve_minimax_auth_fresh_in,
    MinimaxAuth, MinimaxCliInfo,
};
pub use usage::{
    __cmd__minimax_account_usage, __cmd__minimax_account_usage_cached,
    __tauri_command_name_minimax_account_usage, __tauri_command_name_minimax_account_usage_cached,
    account_usage, balance_url, cached_account_usage, is_secret_api_key, minimax_account_usage,
    minimax_account_usage_cached, parse_balance, parse_quota, quota_url, AccountUsage,
    AccountUsageWindow,
};

pub const PROVIDER_MINIMAX: &str = "minimax";
pub const DEFAULT_MODEL: &str = "MiniMax-M4";
pub const SIGN_IN_ERROR: &str =
    "MiniMax isn’t signed in. Run mmx auth login, or add a MiniMax API key in Settings.";
pub const KEY_REJECTED: &str = twanagent_service::minimax::KEY_REJECTED;

/// Text models `mmx text chat` and the MiniMax coding config both offer.
/// Context and output caps follow the coding catalog. Vision is on M3 and M4.
/// The live list from the API says which ids exist; this table says what each
/// one is. A live id that is not here still shows up, with the provider's
/// default window.
///
/// The M2 family is retired. The API keeps listing it, so the live rows are
/// filtered, and a request to one of those models fails.
const MINIMAX_MODELS: &[(&str, &str, u64, u32, bool, &[&str])] = &[
    (
        "MiniMax-M4",
        "MiniMax M4",
        1_000_000,
        131_072,
        true,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "MiniMax-M3.1-Flash",
        "MiniMax M3.1 Flash",
        1_000_000,
        128_000,
        true,
        &["low", "medium", "high", "xhigh", "max"],
    ),
    (
        "MiniMax-M3",
        "MiniMax M3",
        1_000_000,
        128_000,
        true,
        &["low", "medium", "high", "xhigh", "max"],
    ),
];

pub fn minimax_models() -> Vec<DevModel> {
    MINIMAX_MODELS
        .iter()
        .map(
            |(id, name, window, _max_tokens, vision, efforts)| DevModel {
                id: (*id).into(),
                name: (*name).into(),
                efforts: efforts
                    .iter()
                    .map(|id| DevEffort {
                        id: (*id).into(),
                        label: effort_label(id),
                    })
                    .collect(),
                context_window: Some(*window),
                context_windows: context_windows_for(id),
                provider: PROVIDER_MINIMAX.into(),
                capabilities: capabilities_for(*vision),
            },
        )
        .collect()
}

fn context_windows_for(id: &str) -> Vec<u64> {
    // Only M3 is priced in two tiers. The others have one price and one window.
    if id == "MiniMax-M3" {
        vec![512_000, 1_000_000]
    } else {
        Vec::new()
    }
}

fn capabilities_for(vision: bool) -> Vec<String> {
    let mut caps = vec!["thinking".into(), "effort".into()];
    if vision {
        caps.insert(0, "vision".into());
    }
    caps
}

pub fn minimax_model(
    id: &str,
) -> Option<&'static (
    &'static str,
    &'static str,
    u64,
    u32,
    bool,
    &'static [&'static str],
)> {
    let id = id.trim();
    MINIMAX_MODELS.iter().find(|(row_id, ..)| *row_id == id)
}

/// `{base}/anthropic/v1/models`. The Anthropic-shaped route answers with a
/// `display_name` for each row. The OpenAI-shaped `{base}/v1/models` route is
/// the fallback and carries the id only.
pub fn models_url(base_url: &str) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let base = if base.is_empty() {
        "https://api.minimax.io"
    } else {
        base
    };
    format!("{base}/anthropic/v1/models")
}

/// The rows in a models page.
///
/// Both shapes are read. The Anthropic shape answers `{"data":[{"id",
/// "display_name"}]}`. The OpenAI shape answers `{"data":[{"id"}]}`. A row
/// that names a model MiniMax does not own is skipped, and so is a retired
/// model: the API keeps listing it, but a request to it fails.
pub fn parse_models_page(body: &str) -> Vec<DevModel> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(rows) = json.get("data").and_then(|value| value.as_array()) else {
        return Vec::new();
    };
    let mut models: Vec<DevModel> = Vec::new();
    for row in rows {
        let Some(id) = row
            .get("id")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        if !is_minimax_model(id) || is_retired(id) {
            continue;
        }
        if models.iter().any(|model: &DevModel| model.id == id) {
            continue;
        }
        let known = minimax_model(id);
        // The provider repeats the id as the display name. The catalog name is
        // better, so a known id leaves the name to the catalog.
        let name = match known {
            Some(_) => String::new(),
            None => friendly_name(id),
        };
        models.push(DevModel {
            id: id.to_string(),
            name,
            efforts: efforts_for(id),
            // A known model keeps the window the catalog gives it.
            context_window: if known.is_none() {
                family_window(id)
            } else {
                None
            },
            context_windows: Vec::new(),
            provider: PROVIDER_MINIMAX.into(),
            capabilities: Vec::new(),
        });
    }
    models
}

/// The M2 family is retired. The API still lists it.
pub fn is_retired(id: &str) -> bool {
    twanagent_service::minimax::family(id) == "M2"
}

/// `MiniMax-M2.5-highspeed` reads as `MiniMax M2.5 highspeed`.
fn friendly_name(id: &str) -> String {
    id.replacen('-', " ", 1)
}

/// The window for a family the catalog has not seen. The M2 family is the
/// small one; the rest carry a million tokens.
fn family_window(id: &str) -> Option<u64> {
    match twanagent_service::minimax::family(id) {
        "M2" => Some(204_800),
        "M3" | "M4" => Some(1_000_000),
        _ => None,
    }
}

/// The effort levels a family offers. The catalog says the same thing for a
/// known id; this is for an id the catalog has not seen.
fn efforts_for(id: &str) -> Vec<DevEffort> {
    let ids: &[&str] = match twanagent_service::minimax::family(id) {
        "M2" => &["low", "medium", "high"],
        _ => &["low", "medium", "high", "xhigh", "max"],
    };
    ids.iter()
        .map(|id| DevEffort {
            id: (*id).into(),
            label: effort_label(id),
        })
        .collect()
}

/// The models this account can call.
///
/// The list comes from the API, not from a table, so a model that ships while
/// the app is closed still shows up. The rows carry the id only. The catalog
/// fills in the window, the efforts, and the capabilities.
pub async fn available_models(auth: &MinimaxAuth) -> Vec<DevModel> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let body = fetch_models_page(&client, &models_url(&auth.base_url), &auth.token).await;
    match body {
        Some(body) => parse_models_page(&body),
        None => Vec::new(),
    }
}

/// One page of the models list. The API key goes in `x-api-key`; the `mmx`
/// login goes in `Authorization`. Both are tried because the two logins are
/// different credentials for the same account.
async fn fetch_models_page(client: &reqwest::Client, url: &str, token: &str) -> Option<String> {
    let bearer = format!("Bearer {token}");
    let attempts = [("x-api-key", token), ("authorization", bearer.as_str())];
    for (header, value) in attempts {
        let Ok(response) = client
            .get(url)
            .header(header, value)
            .header("accept", "application/json")
            .send()
            .await
        else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let body = response.text().await.ok()?;
        if !parse_models_page(&body).is_empty() {
            return Some(body);
        }
    }
    None
}

/// The provider's models, from the cache when the list is still good.
///
/// The catalog is the fallback. The live rows are merged over it, so a model
/// that is not in the catalog still shows up and a catalog family never
/// disappears.
pub async fn catalog_models(
    data_dir: &std::path::Path,
    auth: Option<&MinimaxAuth>,
) -> Vec<DevModel> {
    let catalog = minimax_models();
    let Some(auth) = auth else {
        return catalog;
    };
    crate::model_providers::catalog::provider_models(
        data_dir,
        PROVIDER_MINIMAX,
        catalog,
        || async {
            match available_models(auth).await {
                rows if !rows.is_empty() => crate::model_providers::catalog::Fetched::Rows(rows),
                _ => crate::model_providers::catalog::Fetched::Failed,
            }
        },
    )
    .await
}

/// A MiniMax text model. The prefix is case-sensitive, matching the API ids.
pub fn is_minimax_model(id: &str) -> bool {
    twanagent_service::registry::find_by_prefix(id)
        == twanagent_service::registry::ProviderId::Minimax
}

pub fn max_tokens_for(id: &str) -> u32 {
    twanagent_service::minimax::max_output_tokens(id)
}

pub fn context_window_for(id: &str) -> Option<u64> {
    let id = id.trim();
    minimax_model(id)
        .map(|row| row.2)
        .or_else(|| family_window(id))
}

/// `{base}/anthropic/v1/messages`. Empty base uses the global host.
pub fn messages_url(base_url: &str) -> String {
    twanagent_service::minimax::messages_url(base_url)
}

pub fn http_error_message(status: u16, body: &str) -> String {
    twanagent_service::minimax::http_error_message(status, body)
}

/// OpenAI-shaped messages become the Messages body `mmx text chat` sends.
/// Plan tools are omitted. Effort is not an Anthropic output_config field here.
pub fn to_minimax_body(
    messages: &serde_json::Value,
    model: &str,
    tools: &serde_json::Value,
) -> serde_json::Value {
    twanagent_service::minimax::to_minimax_body(messages, model, tools, max_tokens_for(model))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_lists_the_text_models() {
        let rows = minimax_models();
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"]
        );
        assert!(rows.iter().all(|row| row.provider == PROVIDER_MINIMAX));
        assert!(rows.iter().all(|row| row.context_window == Some(1_000_000)));
        assert!(rows
            .iter()
            .all(|row| row.capabilities.iter().any(|cap| cap == "vision")));
        // Only M3 is priced in two tiers.
        assert!(rows[0].context_windows.is_empty());
        assert!(rows[1].context_windows.is_empty());
        assert_eq!(rows[2].context_windows, vec![512_000, 1_000_000]);
        assert_eq!(max_tokens_for("MiniMax-M4"), 131_072);
        assert_eq!(max_tokens_for("MiniMax-M3.1-Flash"), 128_000);
        assert_eq!(max_tokens_for("MiniMax-M3"), 128_000);
    }

    #[test]
    fn the_live_page_keeps_the_current_models_and_drops_the_retired_ones() {
        let body = r#"{
            "data": [
                {"id":"MiniMax-M4","type":"model","display_name":"MiniMax-M4","created_at":"2026-12-03T05:45:20Z"},
                {"id":"MiniMax-M3.1-Flash","type":"model","display_name":"MiniMax-M3.1-Flash"},
                {"id":"MiniMax-M3","type":"model","display_name":"MiniMax-M3"},
                {"id":"MiniMax-M2.7","type":"model","display_name":"MiniMax-M2.7"},
                {"id":"MiniMax-M2.5-highspeed","type":"model","display_name":"MiniMax-M2.5-Highspeed"},
                {"id":"grok-4.6","type":"model","display_name":"Not MiniMax"}
            ],
            "has_more": false
        }"#;
        let rows = parse_models_page(body);
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"]
        );
        // The catalog names these rows, so the live name is left empty.
        assert!(rows.iter().all(|row| row.name.is_empty()));
        assert!(rows.iter().all(|row| row.provider == PROVIDER_MINIMAX));
        // The catalog fills in the window and the capabilities.
        assert!(rows.iter().all(|row| row.context_window.is_none()));
    }

    #[test]
    fn the_openai_shape_is_read_too() {
        let body = r#"{"object":"list","data":[
            {"id":"MiniMax-M4","object":"model","created":1796276720,"owned_by":"minimax"},
            {"id":"MiniMax-M3","object":"model","created":1780272000,"owned_by":"minimax"}
        ]}"#;
        let rows = parse_models_page(body);
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["MiniMax-M4", "MiniMax-M3"]
        );
    }

    #[test]
    fn the_live_page_merges_over_the_catalog() {
        // The page the MiniMax API answers with.
        let body = r#"{
            "data": [
                {"id":"MiniMax-M4","type":"model","display_name":"MiniMax-M4","created_at":"2026-12-03T05:45:20Z"},
                {"id":"MiniMax-M3.1-Flash","type":"model","display_name":"MiniMax-M3.1-Flash"},
                {"id":"MiniMax-M3","type":"model","display_name":"MiniMax-M3"},
                {"id":"MiniMax-M2.7","type":"model","display_name":"MiniMax-M2.7"},
                {"id":"MiniMax-M2.5-highspeed","type":"model","display_name":"MiniMax-M2.5-Highspeed"}
            ],
            "has_more": false
        }"#;
        let rows = crate::model_providers::catalog::merge_over_catalog(
            minimax_models(),
            parse_models_page(body),
        );
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"]
        );
        // The catalog names the rows and gives them their window.
        assert_eq!(rows[0].name, "MiniMax M4");
        assert_eq!(rows[1].name, "MiniMax M3.1 Flash");
        assert_eq!(rows[2].name, "MiniMax M3");
        assert!(rows.iter().all(|row| row.context_window == Some(1_000_000)));
        assert!(rows
            .iter()
            .all(|row| row.capabilities.iter().any(|cap| cap == "vision")));
        assert_eq!(rows[2].context_windows, vec![512_000, 1_000_000]);
        // The retired family is gone, even though the API still lists it.
        assert!(!rows.iter().any(|row| row.id.starts_with("MiniMax-M2")));
    }

    #[test]
    fn a_model_the_catalog_has_not_seen_still_shows_up() {
        let body = r#"{"data":[{"id":"MiniMax-M5","display_name":"MiniMax-M5"}]}"#;
        let rows = parse_models_page(body);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "MiniMax-M5");
        assert_eq!(rows[0].name, "MiniMax M5");
        assert_eq!(rows[0].context_window, None);
        assert_eq!(rows[0].efforts.len(), 5);
    }

    #[test]
    fn a_broken_page_is_empty() {
        assert!(parse_models_page("nope").is_empty());
        assert!(parse_models_page("{}").is_empty());
        assert!(parse_models_page(r#"{"data":{}}"#).is_empty());
        assert!(parse_models_page(r#"{"data":[{"display_name":"No id"}]}"#).is_empty());
    }

    #[test]
    fn the_retired_family_is_dropped() {
        assert!(is_retired("MiniMax-M2.7"));
        assert!(is_retired("MiniMax-M2.5-highspeed"));
        assert!(is_retired("MiniMax-M2"));
        assert!(!is_retired("MiniMax-M3"));
        assert!(!is_retired("MiniMax-M4"));
        assert!(!is_retired("MiniMax-M5"));
    }

    #[test]
    fn the_models_url_uses_the_saved_base() {
        assert_eq!(
            models_url("https://api.minimax.io"),
            "https://api.minimax.io/anthropic/v1/models"
        );
        assert_eq!(
            models_url("https://api.minimax.cn/"),
            "https://api.minimax.cn/anthropic/v1/models"
        );
        assert_eq!(models_url(""), "https://api.minimax.io/anthropic/v1/models");
    }

    #[test]
    fn matcher_claims_minimax_ids_only() {
        assert!(is_minimax_model("MiniMax-M3"));
        assert!(is_minimax_model(" MiniMax-M2.7 "));
        assert!(is_minimax_model("MiniMax-M3.1-Flash"));
        assert!(is_minimax_model("MiniMax-Future-1"));
        assert!(!is_minimax_model("minimax-m3"));
        assert!(!is_minimax_model("claude-sonnet-4-6"));
        assert!(!is_minimax_model("grok-4.6"));
        assert!(!is_minimax_model(""));
        assert!(!is_minimax_model("MiniMax-"));
    }

    #[test]
    fn messages_url_uses_the_saved_base() {
        assert_eq!(
            messages_url("https://api.minimax.io"),
            "https://api.minimax.io/anthropic/v1/messages"
        );
        assert_eq!(
            messages_url("https://api.minimax.cn/"),
            "https://api.minimax.cn/anthropic/v1/messages"
        );
        assert_eq!(
            messages_url(""),
            "https://api.minimax.io/anthropic/v1/messages"
        );
        assert_ne!(
            messages_url("https://api.minimax.io"),
            crate::grok_cli::endpoint(false)
        );
        assert_ne!(
            messages_url("https://api.minimax.io"),
            crate::anthropic::MESSAGES_URL
        );
    }

    #[test]
    fn body_is_messages_shaped_and_drops_plan_tools() {
        let tools = crate::workspace::chat::tools_json_for(false, false);
        let body = to_minimax_body(
            &serde_json::json!([
                { "role": "system", "content": "You are MiniMax." },
                { "role": "user", "content": "hi" }
            ]),
            "MiniMax-M3",
            &tools,
        );
        assert_eq!(body["model"], "MiniMax-M3");
        assert_eq!(body["max_tokens"], 128_000);
        assert_eq!(body["stream"], true);
        assert_eq!(body["system"], "You are MiniMax.");
        assert!(body.get("output_config").is_none());
        assert_eq!(body["thinking"]["type"], "adaptive");
        let names: Vec<_> = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|row| row["name"].as_str())
            .collect();
        assert!(names.contains(&"read_file"));
        assert!(names.contains(&"grep"));
        assert!(names.contains(&"glob"));
        assert!(!names.iter().any(|name| name.contains("plan")));
        assert_eq!(max_tokens_for("MiniMax-M2.7"), 128_000);
        assert_eq!(context_window_for("MiniMax-M2.7"), Some(204_800));
    }

    #[test]
    fn key_error_does_not_mention_xai() {
        assert_eq!(http_error_message(401, "nope"), KEY_REJECTED);
        let other = http_error_message(400, "bad model");
        assert!(other.starts_with("MiniMax error 400:"));
        assert!(SIGN_IN_ERROR.contains("mmx auth login"));
    }
}
