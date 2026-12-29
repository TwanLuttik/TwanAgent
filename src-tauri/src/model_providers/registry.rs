use std::path::Path;

use super::grok_cli::{self, DevModel};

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

pub fn find(model_id: &str) -> ProviderId {
    match twanagent_service::registry::find(model_id) {
        twanagent_service::registry::ProviderId::Minimax => ProviderId::Minimax,
        twanagent_service::registry::ProviderId::Anthropic => ProviderId::Anthropic,
        twanagent_service::registry::ProviderId::OpenAi => ProviderId::OpenAi,
        twanagent_service::registry::ProviderId::DeepSeek => ProviderId::DeepSeek,
        twanagent_service::registry::ProviderId::Xai => ProviderId::Xai,
    }
}

pub fn sign_in_error(id: ProviderId) -> &'static str {
    match id {
        ProviderId::Anthropic => super::anthropic::SIGN_IN_ERROR,
        ProviderId::Minimax => super::minimax::SIGN_IN_ERROR,
        ProviderId::OpenAi => super::openai::SIGN_IN_ERROR,
        ProviderId::DeepSeek => super::deepseek::SIGN_IN_ERROR,
        ProviderId::Xai => {
            "Grok isn’t signed in. Run grok login, or add an xAI API key in Settings."
        }
    }
}

pub fn plan_mode(id: ProviderId) -> bool {
    matches!(id, ProviderId::Xai)
}

/// Fallback rows from every provider, with a signed-in provider's live list replacing its fallback.
///
/// The live lists are cached. Each provider is asked at most once per catalog
/// TTL, and a provider that is down is not asked again until the retry
/// backoff passes. The auth is resolved once and passed in, so a token that
/// is near expiry is not refreshed twice for one probe.
pub async fn list_models(
    data_dir: &Path,
    claude: Option<&super::anthropic::ClaudeAuth>,
    minimax: Option<&super::minimax::MinimaxAuth>,
) -> Vec<DevModel> {
    // The caller already paid for `grok --version`. Take the model rows without spawning it again.
    let mut rows = grok_cli::load_models_public(grok_cli::grok_home().as_deref());
    rows.retain(|row| {
        row.provider != super::anthropic::PROVIDER_ANTHROPIC
            && row.provider != super::minimax::PROVIDER_MINIMAX
            && row.provider != super::openai::PROVIDER_OPENAI
            && row.provider != super::deepseek::PROVIDER_DEEPSEEK
    });
    rows.extend(super::anthropic::catalog_models(data_dir, claude).await);
    rows.extend(super::minimax::catalog_models(data_dir, minimax).await);
    rows.extend(super::openai::openai_models());
    rows.extend(super::deepseek::deepseek_models());
    super::custom::merge(data_dir, rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matcher_keeps_unknown_ids_on_xai() {
        assert_eq!(find("grok-4.6"), ProviderId::Xai);
        assert_eq!(find("claude-sonnet-4-6"), ProviderId::Anthropic);
        assert_eq!(find("claude-sonnet-4-5-20250929"), ProviderId::Anthropic);
        assert_eq!(find("MiniMax-M3"), ProviderId::Minimax);
        assert_eq!(find("MiniMax-M2.7"), ProviderId::Minimax);
        assert_eq!(find("gpt-6.1-sol"), ProviderId::OpenAi);
        assert_eq!(find("deepseek-flash"), ProviderId::DeepSeek);
        assert_eq!(find("deepseek-v4-pro"), ProviderId::DeepSeek);
        assert_eq!(find("deepseek-"), ProviderId::Xai);
        assert_eq!(find("gpt-"), ProviderId::Xai);
        assert_eq!(find(""), ProviderId::Xai);
        assert!(plan_mode(ProviderId::Xai));
        assert!(!plan_mode(ProviderId::Anthropic));
        assert!(!plan_mode(ProviderId::Minimax));
        assert!(!plan_mode(ProviderId::OpenAi));
        assert!(!plan_mode(ProviderId::DeepSeek));
        assert!(sign_in_error(ProviderId::OpenAi).contains("OpenAI"));
        assert!(sign_in_error(ProviderId::DeepSeek).contains("DeepSeek"));
    }
}
