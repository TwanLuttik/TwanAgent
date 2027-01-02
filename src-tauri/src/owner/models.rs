//! The desktop composer's models, for paired phones.

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use twanagent_service::mobile::models::{Catalog, Entry};

use crate::grok_cli::{DevModel, DevRuntime};
use crate::state::AppState;

const CHANGED: &str = "dev-mobile-model";

fn entry(m: DevModel) -> Entry {
    Entry {
        id: m.id,
        name: m.name,
        provider: m.provider,
        efforts: m.efforts.into_iter().map(|e| (e.id, e.label)).collect(),
        context_window: m.context_window,
        context_windows: m.context_windows,
    }
}

/// Only the model rows and whether each provider can run. Hints and the account stay here.
fn from_runtime(r: DevRuntime) -> Catalog {
    let unavailable = if r.providers.is_empty() {
        if r.ready { Vec::new() } else { vec!["xai".to_string()] }
    } else {
        r.providers.into_iter().filter(|p| !p.ready).map(|p| p.id).collect()
    };
    Catalog { models: r.models.into_iter().map(entry).collect(), unavailable, default_effort: r.default_effort }
}

pub(super) fn catalog(app: &AppHandle) -> Option<Catalog> {
    let state = app.try_state::<AppState>()?;
    Some(from_runtime(crate::workspace::keys::current_runtime(&state.data_dir)))
}

pub(super) fn choose(app: &AppHandle, home: &str, req: &Value) -> Result<(), String> {
    let now = crate::workspace::local_turn::captains::choose_local_model(app, home, req).map_err(|e| e.to_string())?;
    let _ = app.emit(CHANGED, json!({ "id": req["id"], "home": home, "model": now["model"], "effort": now["effort"], "context_window": now["context_window"] }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_providers as p;

    #[test]
    fn servers_offer_the_bundled_desktop_models() {
        let mut rows = p::grok_cli::load_models_public(None);
        rows.extend(p::anthropic::claude_models());
        rows.extend(p::minimax::minimax_models());
        rows.extend(p::openai::openai_models());
        rows.extend(p::deepseek::deepseek_models());
        assert_eq!(rows.into_iter().map(entry).collect::<Vec<_>>(), twanagent_service::mobile::models::bundled());
    }

    #[test]
    fn accounts_stay_on_the_desktop() {
        let r = DevRuntime {
            installed: true,
            logged_in: true,
            version: None,
            email: Some("dev@example".into()),
            default_model: "grok-4.7".into(),
            default_effort: "high".into(),
            models: p::grok_cli::load_models_public(None),
            has_key: false,
            ready: true,
            hint: "Using Grok CLI · dev@example".into(),
            providers: vec![crate::grok_cli::ProviderStatus { id: "openai".into(), ready: false, hint: "dev@example".into() }],
        };
        let c = from_runtime(r);
        assert_eq!(c.unavailable, ["openai"]);
        assert!(!format!("{c:?}").contains("dev@example"));
    }
}
