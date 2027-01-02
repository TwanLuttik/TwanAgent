/// Which chat protocol owns a model id. Unknown ids stay on xAI.
/// Specific providers are matched before the xAI fallback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderId {
    Xai,
    Anthropic,
    Minimax,
    OpenAi,
    DeepSeek,
}

pub use super::custom::{install as install_custom, route as custom_route, CustomRoute};

/// Window to compact against. A chosen size wins. Otherwise the catalog default.
pub fn budget_window(chosen: u64, model: &str) -> u64 {
    if chosen > 0 {
        chosen
    } else {
        catalog_window(model).unwrap_or(0)
    }
}

/// Output tokens the request reserves. xAI does not send a max, so it reserves nothing.
pub fn output_reserve(model: &str) -> u64 {
    match find(model) {
        ProviderId::Anthropic => u64::from(super::anthropic::max_tokens_for(model)),
        ProviderId::Minimax => u64::from(super::minimax::max_output_tokens(model)),
        ProviderId::OpenAi => u64::from(super::custom::output_cap(
            model,
            super::openai::MAX_OUTPUT_TOKENS,
        )),
        ProviderId::DeepSeek => u64::from(super::custom::output_cap(
            model,
            super::deepseek::MAX_OUTPUT_TOKENS,
        )),
        ProviderId::Xai => 0,
    }
}

fn catalog_window(model: &str) -> Option<u64> {
    if let Some(window) = super::custom::context_window(model) {
        return Some(window);
    }
    match find(model) {
        ProviderId::Anthropic => super::anthropic::context_window_for(model),
        ProviderId::Minimax => super::minimax::context_window_for(model),
        ProviderId::OpenAi => super::openai::context_window_for(model),
        ProviderId::DeepSeek => super::deepseek::context_window_for(model),
        ProviderId::Xai => xai_context_window(model),
    }
}

/// Catalog window when the chat never picked a size.
/// Grok 5 Beta is 576k. Grok 4.5, 4.6, and 4.7 are 500k. Grok 4.3 and Grok 4.20 are 1M.
/// Grok 3 is 131k.
fn xai_context_window(model: &str) -> Option<u64> {
    let id = model.trim().to_ascii_lowercase();
    if super::xai::is_grok_5_beta(&id) {
        Some(super::xai::GROK_5_BETA_WINDOW)
    } else if id.starts_with("grok-4.20") || id.starts_with("grok-4.3") {
        Some(1_000_000)
    } else if id.starts_with("grok-4") {
        Some(500_000)
    } else if id.starts_with("grok-3") {
        Some(131_072)
    } else {
        None
    }
}

/// Prompt size where this model starts billing the long-context rate.
/// Grok 5 Beta bills that rate from 256k, Grok 4 from 200k.
pub fn long_context_from(model: &str) -> Option<u64> {
    let id = model.trim().to_ascii_lowercase();
    if find(model) != ProviderId::Xai {
        None
    } else if super::xai::is_grok_5_beta(&id) {
        Some(super::xai::GROK_5_BETA_LONG_CONTEXT)
    } else if id.starts_with("grok-4") {
        Some(200_000)
    } else {
        None
    }
}

/// Fold once the prompt hits the cheaper of the long-context price and 80% of the window.
/// A zero result means "do not fold early".
pub fn compact_at(model: &str, window: u64) -> u64 {
    let price = long_context_from(model).unwrap_or(0);
    let portion = window.saturating_mul(80) / 100;
    match (price, portion) {
        (0, portion) => portion,
        (price, 0) => price,
        (price, portion) => price.min(portion),
    }
}

const LADDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// The effort one step below `effort` on this model. `None` when the model takes
/// no effort, is already at `low`, or runs on a default this code doesn't know.
/// Never steps down to `none`, which turns thinking off.
pub fn lower_effort(model: &str, effort: &str) -> Option<&'static str> {
    const BASIC: &[&str] = &["low", "medium", "high"];
    let model = model.trim();
    if custom_route(model).is_some() {
        return None;
    }
    let id = model.to_ascii_lowercase();
    let (levels, default): (&[&str], &str) = match find_by_prefix(model) {
        // MiniMax requests carry no effort.
        ProviderId::Minimax => return None,
        ProviderId::Xai if super::xai::is_grok_5_beta(&id) => (super::xai::GROK_5_BETA_EFFORTS, super::xai::GROK_5_BETA_DEFAULT_EFFORT),
        ProviderId::Xai if id.starts_with("grok-4.6") || id.starts_with("grok-4.7") => (&["low", "medium", "high", "xhigh"], ""),
        ProviderId::Xai if id.starts_with("grok-4.5") => (BASIC, ""),
        ProviderId::Xai => return None,
        ProviderId::Anthropic => (super::anthropic::catalog_efforts(model)?, ""),
        ProviderId::OpenAi => (super::openai::catalog().iter().find(|row| row.0 == model)?.4, ""),
        ProviderId::DeepSeek => (&["low", "high", "max"], "high"),
    };
    let mut now = effort.trim().to_ascii_lowercase();
    if now.is_empty() {
        now = default.to_string();
    }
    if find_by_prefix(model) == ProviderId::DeepSeek && matches!(now.as_str(), "medium" | "xhigh") {
        now = "high".into();
    }
    let rank = |level: &str| LADDER.iter().position(|l| *l == level);
    let mut at = rank(&now)?;
    // A level the model lacks runs as the one its provider maps it to.
    if !levels.contains(&now.as_str()) {
        let top = levels.iter().filter_map(|l| rank(l)).max()?;
        at = if now == "xhigh" { top } else { at.min(top) };
    }
    let floor = rank("low")?;
    (floor..at).rev().map(|i| LADDER[i]).find(|l| levels.contains(l))
}

/// Oldest provider first, one model id per provider.
/// A later id for the same provider replaces the earlier one and moves to the end.
pub fn collapse_used_models(models: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut order: Vec<ProviderId> = Vec::new();
    let mut chosen: Vec<String> = Vec::new();
    for raw in models {
        let id = raw.trim();
        if id.is_empty() {
            continue;
        }
        let provider = find(id);
        if let Some(at) = order.iter().position(|item| *item == provider) {
            order.remove(at);
            chosen.remove(at);
        }
        order.push(provider);
        chosen.push(id.to_string());
    }
    chosen
}

/// Providers that have replied, oldest first.
/// A composer pick is not a reply, and an error row is not one either.
pub fn reply_models_used(messages: &[serde_json::Value]) -> Vec<String> {
    collapse_used_models(messages.iter().filter_map(assistant_reply_model))
}

fn assistant_reply_model(message: &serde_json::Value) -> Option<String> {
    if message.get("role").and_then(|value| value.as_str()) != Some("assistant") {
        return None;
    }
    if message.get("error").and_then(|value| value.as_bool()) == Some(true) {
        return None;
    }
    message
        .get("model")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// The provider a custom id was tied to, otherwise the one its prefix names.
pub fn find(model_id: &str) -> ProviderId {
    match super::custom::route(model_id) {
        Some(route) => route.provider,
        None => find_by_prefix(model_id),
    }
}

/// Routing that ignores custom ids. This is what a server does.
pub fn find_by_prefix(model_id: &str) -> ProviderId {
    if super::minimax::has_prefix(model_id) {
        ProviderId::Minimax
    } else if super::anthropic::has_prefix(model_id) {
        ProviderId::Anthropic
    } else if super::openai::has_prefix(model_id) {
        ProviderId::OpenAi
    } else if super::deepseek::has_prefix(model_id) {
        ProviderId::DeepSeek
    } else {
        ProviderId::Xai
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reply_models_ignore_a_composer_pick() {
        let messages = vec![
            serde_json::json!({"role": "user", "content": "hi", "model": "gpt-6.1-sol"}),
            serde_json::json!({"role": "assistant", "content": "from grok", "model": "grok-4.7"}),
            serde_json::json!({"role": "assistant", "content": "still grok", "model": "grok-4.6"}),
            serde_json::json!({"role": "assistant", "content": "failed", "model": "gpt-6.1-sol", "error": true}),
            serde_json::json!({"role": "assistant", "content": "from claude", "model": "claude-sonnet-4-6"}),
        ];
        assert_eq!(
            reply_models_used(&messages),
            vec!["grok-4.6".to_string(), "claude-sonnet-4-6".to_string()]
        );
        assert!(reply_models_used(&[]).is_empty());
    }

    #[test]
    fn lower_effort_follows_each_models_levels() {
        assert_eq!(lower_effort("grok-4.6", "high"), Some("medium"));
        assert_eq!(lower_effort("grok-4.6", "max"), Some("high"));
        assert_eq!(lower_effort("grok-4.5", "xhigh"), Some("medium"));
        assert_eq!(lower_effort("grok-5-beta", ""), Some("low"));
        assert_eq!(lower_effort("grok-5-beta", "xhigh"), Some("high"));
        assert_eq!(lower_effort("claude-sonnet-4-6", "max"), Some("high"));
        assert_eq!(lower_effort("claude-opus-4-8", "max"), Some("xhigh"));
        assert_eq!(lower_effort("gpt-6.1-sol", "medium"), Some("low"));
        assert_eq!(lower_effort("deepseek-flash", ""), Some("low"));
        assert_eq!(lower_effort("deepseek-flash", "medium"), Some("low"));
        for (model, effort) in [("gpt-6-luna", "low"), ("gpt-6-luna", "none"), ("MiniMax-M3", "high"), ("grok-4.6", ""), ("grok-3", "high"), ("gpt-future_1", "high"), ("grok-4.6", "odd")] {
            assert_eq!(lower_effort(model, effort), None, "{model} {effort}");
        }
    }

    #[test]
    fn matcher_keeps_unknown_ids_on_xai() {
        assert_eq!(find("grok-4.6"), ProviderId::Xai);
        assert_eq!(find("claude-sonnet-4-6"), ProviderId::Anthropic);
        assert_eq!(find("claude-sonnet-4-5-20250929"), ProviderId::Anthropic);
        assert_eq!(find("MiniMax-M3"), ProviderId::Minimax);
        assert_eq!(find("MiniMax-M2.7"), ProviderId::Minimax);
        assert_eq!(find("gpt-6.1-sol"), ProviderId::OpenAi);
        assert_eq!(find("gpt-future_1"), ProviderId::OpenAi);
        assert_eq!(find("deepseek-flash"), ProviderId::DeepSeek);
        assert_eq!(find("deepseek-v4-pro"), ProviderId::DeepSeek);
        assert_eq!(find("deepseek-"), ProviderId::Xai);
        assert_eq!(find("gpt-"), ProviderId::Xai);
        assert_eq!(find(""), ProviderId::Xai);
    }

    #[test]
    fn the_chosen_window_wins_and_output_is_reserved() {
        assert_eq!(budget_window(512_000, "MiniMax-M3"), 512_000);
        assert_eq!(budget_window(0, "MiniMax-M3"), 1_000_000);
        assert_eq!(budget_window(0, "MiniMax-M2.7"), 204_800);
        assert_eq!(budget_window(0, "claude-haiku-4-5"), 200_000);
        assert_eq!(budget_window(0, "claude-opus-4-8"), 1_000_000);
        assert_eq!(budget_window(0, "grok-4.6"), 500_000);
        assert_eq!(budget_window(0, "grok-4.7"), 500_000);
        assert_eq!(budget_window(0, "grok-4.3"), 1_000_000);
        assert_eq!(budget_window(0, "grok-4.3-latest"), 1_000_000);
        assert_eq!(budget_window(0, "grok-4.20-0309-reasoning"), 1_000_000);
        assert_eq!(
            budget_window(0, "grok-4.20-non-reasoning-latest"),
            1_000_000
        );
        assert_eq!(budget_window(256_000, "grok-4.3"), 256_000);
        assert_eq!(budget_window(0, "grok-3"), 131_072);
        assert_eq!(budget_window(0, "grok-3-mini"), 131_072);
        assert_eq!(long_context_from("grok-4.7"), Some(200_000));
        assert_eq!(long_context_from("grok-4.3"), Some(200_000));
        assert_eq!(long_context_from("grok-4.20-0309-reasoning"), Some(200_000));
        assert_eq!(long_context_from("grok-3"), None);
        assert_eq!(budget_window(0, "grok-5-beta"), 576_000);
        assert_eq!(long_context_from("grok-5-beta"), Some(256_000));
        assert_eq!(compact_at("grok-5-beta", 576_000), 256_000);
        assert_eq!(compact_at("grok-4.3", 1_000_000), 200_000);
        assert_eq!(long_context_from("claude-haiku-4-5"), None);
        assert_eq!(compact_at("grok-4.7", 500_000), 200_000);
        assert_eq!(compact_at("grok-4.7", 32_000), 25_600);
        assert_eq!(compact_at("MiniMax-M3", 1_000_000), 800_000);
        assert_eq!(output_reserve("MiniMax-M4"), 131_072);
        assert_eq!(output_reserve("MiniMax-M3"), 128_000);
        assert_eq!(output_reserve("claude-sonnet-4-6"), 64_000);
        assert_eq!(output_reserve("gpt-6.1-sol"), 128_000);
        assert_eq!(budget_window(0, "deepseek-flash"), 1_048_576);
        assert_eq!(budget_window(0, "deepseek-v4-pro"), 1_048_576);
        assert_eq!(output_reserve("deepseek-flash"), 131_072);
        assert_eq!(output_reserve("grok-4.6"), 0);
    }
}
