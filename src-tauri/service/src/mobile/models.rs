//! The model settings a phone may change. Choices are resolved the way the
//! desktop composer does in `src/lib/turn.ts` and `src/lib/context.ts`.

use super::clean::Cleaner;
use super::proto::{Effort, ModelGroup, ModelOption, ModelSettings, Models, RpcError, RpcResult};
use crate::captain_runtime::ModelChoice;
use crate::providers::{self, registry, xai, ProviderId};

/// Picker order and names, as in `src/components/composer/ModelSelect.tsx`.
const PROVIDERS: [(ProviderId, &str, &str); 5] = [
    (ProviderId::Xai, "xai", "Grok"),
    (ProviderId::Anthropic, "anthropic", "Claude"),
    (ProviderId::Minimax, "minimax", "MiniMax"),
    (ProviderId::OpenAi, "openai", "OpenAI"),
    (ProviderId::DeepSeek, "deepseek", "DeepSeek"),
];

const MOST: usize = 300;

/// One row of a host's model catalog.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub provider: String,
    /// (id, label)
    pub efforts: Vec<(String, String)>,
    pub context_window: Option<u64>,
    pub context_windows: Vec<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Catalog {
    pub models: Vec<Entry>,
    /// Providers this host can't run.
    pub unavailable: Vec<String>,
    pub default_effort: String,
}

pub(crate) fn provider_of(model: &str) -> &'static str {
    if model.trim().is_empty() {
        return "";
    }
    let id = registry::find(model);
    PROVIDERS.iter().find(|p| p.0 == id).map_or("xai", |p| p.1)
}

fn group_of(e: &Entry) -> &'static str {
    PROVIDERS.iter().find(|p| p.1 == e.provider).map_or_else(|| provider_of(&e.id), |p| p.1)
}

fn current_id(id: &str) -> &str {
    providers::minimax::api_model_id(id)
}

fn own_default(model: &str) -> &'static str {
    if xai::is_grok_5_beta(model) { xai::GROK_5_BETA_DEFAULT_EFFORT } else { "" }
}

fn nearest(model: &str, effort: &str) -> &'static str {
    if !xai::is_grok_5_beta(model) {
        return "";
    }
    match effort {
        "xhigh" => "max",
        "none" | "minimal" => "low",
        _ => "",
    }
}

fn offers(m: &ModelOption, effort: &str) -> bool {
    !effort.is_empty() && m.efforts.iter().any(|e| e.id == effort)
}

/// `effortForModel`: keep a level this model offers, else its default.
fn effort_for(m: &ModelOption, wanted: &str) -> String {
    let wanted = wanted.trim();
    [wanted, nearest(&m.id, wanted)].into_iter().find(|e| offers(m, e)).unwrap_or(&m.default_effort).to_string()
}

/// `contextWindowChoices`.
fn choices(windows: &[u64], default: Option<u64>) -> Vec<u64> {
    let mut rows = Vec::new();
    for w in windows.iter().copied().filter(|w| *w > 0) {
        if !rows.contains(&w) {
            rows.push(w);
        }
    }
    if let Some(d) = default.filter(|d| *d > 0 && !rows.contains(d)) {
        rows.insert(0, d);
    }
    if rows.len() > 1 { rows } else { Vec::new() }
}

/// `resolveContextWindow`.
fn window_for(m: &ModelOption, wanted: Option<u64>) -> Option<u64> {
    wanted.filter(|w| m.context_windows.contains(w)).or(m.context_window)
}

fn fallback_window(model: &str) -> u64 {
    match registry::budget_window(0, model) {
        0 => 500_000,
        w => w,
    }
}

/// What `choose_model` would store unchanged, and what is safe to show.
fn usable(c: &Cleaner, id: &str, max: usize) -> bool {
    !id.is_empty() && id == id.trim() && id.chars().count() <= max && !id.chars().any(char::is_control) && c.text(id) == id
}

pub(crate) fn groups(c: &Cleaner, catalog: &Catalog) -> Vec<ModelGroup> {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<ModelGroup> = PROVIDERS
        .iter()
        .map(|(_, id, label)| ModelGroup { id: (*id).into(), label: (*label).into(), available: !catalog.unavailable.iter().any(|u| u == id), models: Vec::new() })
        .collect();
    for e in catalog.models.iter().take(MOST) {
        if !usable(c, &e.id, 120) || !seen.insert(e.id.as_str()) {
            continue;
        }
        let mut efforts: Vec<Effort> = Vec::new();
        for (id, label) in &e.efforts {
            if usable(c, id, 40) && !efforts.iter().any(|x| x.id == *id) {
                let label = c.label(label, 40);
                efforts.push(Effort { id: id.clone(), label: if label.is_empty() { id.clone() } else { label } });
            }
        }
        let listed = e.context_window.filter(|w| *w > 0);
        let windows = choices(&e.context_windows, listed);
        let name = c.label(&e.name, 80);
        let mut m = ModelOption {
            id: e.id.clone(),
            name: if name.is_empty() { e.id.clone() } else { name },
            efforts,
            default_effort: String::new(),
            context_window: Some(listed.or_else(|| windows.first().copied()).unwrap_or_else(|| fallback_window(&e.id))),
            context_windows: windows,
        };
        let app = catalog.default_effort.trim();
        m.default_effort = [own_default(&e.id), app, nearest(&e.id, app)]
            .into_iter()
            .find(|x| offers(&m, x))
            .or_else(|| m.efforts.first().map(|x| x.id.as_str()))
            .unwrap_or("")
            .to_string();
        let group = group_of(e);
        if let Some(g) = out.iter_mut().find(|g| g.id == group) {
            g.models.push(m);
        }
    }
    out.retain(|g| !g.models.is_empty());
    out
}

fn find<'a>(groups: &'a [ModelGroup], id: &str) -> Option<(&'a ModelGroup, &'a ModelOption)> {
    groups.iter().find_map(|g| g.models.iter().find(|m| m.id == id).map(|m| (g, m)))
}

/// The stored choice as the phone sees it.
pub(crate) fn shown(c: &Cleaner, now: &ModelChoice) -> ModelSettings {
    let model = current_id(&now.model);
    ModelSettings {
        model: c.line(model, 120),
        effort: c.line(&now.effort, 40),
        context_window: now.context_window.filter(|w| *w > 0),
        provider: provider_of(model).into(),
    }
}

pub(crate) fn listing(c: &Cleaner, catalog: &Catalog, now: &ModelChoice) -> Models {
    Models { groups: groups(c, catalog), current: shown(c, now) }
}

/// Check a requested change against the catalog. What the request leaves out
/// carries over from `now` when the model offers it.
pub(crate) fn resolve(c: &Cleaner, catalog: &Catalog, now: &ModelChoice, model: &str, effort: Option<&str>, window: Option<u64>) -> RpcResult<ModelChoice> {
    let groups = groups(c, catalog);
    let (group, m) = find(&groups, model).ok_or_else(|| RpcError::not_found("That model is no longer available."))?;
    if !group.available {
        return Err(RpcError::unavailable(&format!("{} isn't connected. Set it up on your desktop.", group.label)));
    }
    let effort = match effort {
        Some(e) if offers(m, e) => e.to_string(),
        Some(_) => return Err(RpcError::invalid("This model doesn't offer that thinking level.")),
        None => effort_for(m, &now.effort),
    };
    let context_window = match window {
        Some(w) if m.context_windows.contains(&w) || m.context_window == Some(w) => Some(w),
        Some(_) => return Err(RpcError::invalid("This model doesn't offer that context size.")),
        None => window_for(m, now.context_window),
    };
    Ok(ModelChoice { model: m.id.clone(), effort, context_window })
}

/// What a new captain starts on when the phone names no model. Mirrors
/// `startingModel` in `src/hooks/library/captains.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Start {
    /// Preferred models, best first.
    pub models: Vec<String>,
    pub effort: String,
    pub context_window: Option<u64>,
}

/// The first preferred model this host can run, else the first it can run.
pub(crate) fn default_model(groups: &[ModelGroup], start: &Start) -> String {
    let open = || groups.iter().filter(|g| g.available).flat_map(|g| g.models.iter());
    start
        .models
        .iter()
        .map(|m| current_id(m.trim()))
        .find(|m| !m.is_empty() && open().any(|o| o.id == *m))
        .or_else(|| open().next().map(|o| o.id.as_str()))
        .unwrap_or("")
        .to_string()
}

/// The model a new captain gets.
pub(crate) fn starting(c: &Cleaner, catalog: &Catalog, start: &Start, asked: &str) -> RpcResult<Option<ModelChoice>> {
    let model = if asked.is_empty() { default_model(&groups(c, catalog), start) } else { asked.to_string() };
    if model.is_empty() {
        return Ok(None);
    }
    let from = ModelChoice { model: String::new(), effort: start.effort.clone(), context_window: start.context_window };
    resolve(c, catalog, &from, &model, None, None).map(Some)
}

pub(crate) fn role_shown(c: &Cleaner, row: &crate::captain_db::RoleModel) -> (String, String) {
    (c.line(current_id(&row.model), 120), c.line(&row.effort, 40))
}

/// One role's model, filled in like the desktop's team settings. None inherits.
pub(crate) fn role(
    c: &Cleaner,
    catalog: &Catalog,
    stored: Option<&crate::captain_db::RoleModel>,
    base: &ModelChoice,
    model: &str,
    effort: &str,
) -> RpcResult<Option<crate::captain_db::RoleModel>> {
    use crate::captain_db::RoleModel;
    let (model, effort) = (model.trim(), effort.trim());
    if model.is_empty() && effort.is_empty() {
        return Ok(None);
    }
    let was = stored.map(|s| role_shown(c, s));
    let same = was.as_ref().is_some_and(|(m, _)| m == model);
    if let (Some(s), Some((_, e))) = (stored, &was) {
        if same && e == effort {
            return Ok(Some(s.clone()));
        }
    }
    let groups = groups(c, catalog);
    let any = |e: &str| groups.iter().flat_map(|g| &g.models).any(|m| offers(m, e));
    let bad = || RpcError::invalid("That thinking level isn't offered.");
    if model.is_empty() {
        let fits = match find(&groups, current_id(&base.model)) {
            Some((_, m)) => offers(m, effort),
            None => any(effort),
        };
        return if fits { Ok(Some(RoleModel { model: String::new(), effort: effort.into(), context_window: None })) } else { Err(bad()) };
    }
    let kept = stored.filter(|_| same);
    let Some((group, m)) = find(&groups, model) else {
        let Some(s) = kept else { return Err(RpcError::not_found("That model is no longer available.")) };
        if !effort.is_empty() && !any(effort) {
            return Err(bad());
        }
        return Ok(Some(RoleModel { effort: effort.into(), ..s.clone() }));
    };
    if !group.available && kept.is_none() {
        return Err(RpcError::unavailable(&format!("{} isn't connected. Set it up on your desktop.", group.label)));
    }
    Ok(Some(RoleModel {
        model: m.id.clone(),
        effort: effort_for(m, if effort.is_empty() { &base.effort } else { effort }),
        context_window: window_for(m, kept.and_then(|s| s.context_window)),
    }))
}

fn label(id: &str) -> &'static str {
    match id {
        "none" => "None",
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "Extra high",
        "max" => "Max",
        _ => "",
    }
}

fn entry(provider: &str, id: &str, name: &str, efforts: &[&str], window: Option<u64>, windows: &[u64]) -> Entry {
    Entry {
        id: id.into(),
        name: name.into(),
        provider: provider.into(),
        efforts: efforts.iter().map(|e| (e.to_string(), label(e).to_string())).collect(),
        context_window: window,
        context_windows: windows.to_vec(),
    }
}

const ALL: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const BASIC: &[&str] = &["low", "medium", "high"];

/// The levels the desktop picker offers for Claude. A test in the desktop app
/// keeps this list in step with `claude_models`.
const CLAUDE: &[(&str, &[&str])] = &[
    ("claude-fable-5-1", ALL),
    ("claude-opus-5-5", ALL),
    ("claude-sonnet-5-5", ALL),
    ("claude-haiku-5-5", BASIC),
    ("claude-opus-4-8", ALL),
    ("claude-opus-4-7", ALL),
    ("claude-opus-4-6", ALL),
    ("claude-sonnet-4-6", ALL),
    ("claude-sonnet-4-5", ALL),
    ("claude-haiku-4-5", BASIC),
];

/// The desktop picker's bundled models, for hosts without a catalog of their own.
pub fn bundled() -> Vec<Entry> {
    let grok: &[&str] = &["xhigh", "high", "medium", "low"];
    let sizes: &[u64] = &[256_000, 500_000];
    let mut out = vec![
        entry("xai", "grok-4.7", "Grok 4.7", grok, Some(256_000), sizes),
        entry("xai", "grok-4.6", "Grok 4.6", grok, Some(256_000), sizes),
        entry("xai", "grok-4.5", "Grok 4.5", &["high", "medium", "low"], Some(256_000), sizes),
    ];
    for (id, efforts) in CLAUDE {
        if let Some((id, name, window, ..)) = providers::anthropic::claude_model(id) {
            out.push(entry("anthropic", id, name, efforts, Some(*window), &[]));
        }
    }
    out.push(entry("minimax", "MiniMax-M4", "MiniMax M4", ALL, Some(1_000_000), &[]));
    out.push(entry("minimax", "MiniMax-M3.1-Flash", "MiniMax M3.1 Flash", ALL, Some(1_000_000), &[]));
    out.push(entry("minimax", "MiniMax-M3", "MiniMax M3", ALL, Some(1_000_000), &[512_000, 1_000_000]));
    for (id, name, window, _, efforts) in providers::openai::catalog() {
        out.push(entry("openai", id, name, efforts, Some(*window), &[]));
    }
    for (id, name, efforts) in providers::deepseek::catalog() {
        out.push(entry("deepseek", id, name, efforts, Some(providers::deepseek::CONTEXT_WINDOW), &[]));
    }
    out
}

/// A model the desktop chose for a captain here that the bundled list lacks.
fn in_use(id: &str) -> Option<Entry> {
    let provider = registry::find_by_prefix(id);
    let efforts: Vec<&str> = match provider {
        ProviderId::Xai if xai::is_grok_5_beta(id) => xai::GROK_5_BETA_EFFORTS.iter().rev().copied().collect(),
        ProviderId::Xai if id.to_ascii_lowercase().starts_with("grok") => vec!["high", "medium", "low"],
        ProviderId::Xai => return None,
        ProviderId::Anthropic => {
            let family = CLAUDE.iter().find(|(f, _)| id.strip_prefix(f).is_some_and(|r| r.starts_with('-')));
            match family {
                Some((_, e)) => e.to_vec(),
                None if providers::anthropic::supports_adaptive_thinking(id) => ALL.to_vec(),
                None => BASIC.to_vec(),
            }
        }
        ProviderId::Minimax if providers::minimax::family(id) == "M2" => return None,
        ProviderId::Minimax => ALL.to_vec(),
        ProviderId::OpenAi => BASIC.to_vec(),
        ProviderId::DeepSeek => vec!["none", "low", "high", "max"],
    };
    let window = Some(registry::budget_window(0, id)).filter(|w| *w > 0);
    Some(entry(provider_of(id), id, id, &efforts, window, &[]))
}

/// Models a server offers: the bundled ones plus those its captains already run.
pub(crate) fn for_server(keys: &crate::ProviderKeys, used: impl IntoIterator<Item = String>) -> Catalog {
    let mut models = bundled();
    for id in used {
        let id = current_id(&id);
        if !id.is_empty() && !models.iter().any(|m| m.id == id) {
            models.extend(in_use(id));
        }
    }
    let unavailable = [(&keys.xai, "xai"), (&keys.anthropic, "anthropic"), (&keys.minimax, "minimax"), (&keys.openai, "openai"), (&keys.deepseek, "deepseek")]
        .into_iter()
        .filter(|(key, _)| key.trim().is_empty())
        .map(|(_, p)| p.to_string())
        .collect();
    Catalog { models, unavailable, default_effort: "high".into() }
}

#[cfg(any(test, debug_assertions))]
pub(crate) fn demo() -> Catalog {
    Catalog { models: bundled(), unavailable: vec!["deepseek".into()], default_effort: "high".into() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now(model: &str, effort: &str, window: u64) -> ModelChoice {
        ModelChoice { model: model.into(), effort: effort.into(), context_window: Some(window) }
    }

    #[test]
    fn choices_follow_the_desktop_rules() {
        let c = Cleaner::default();
        let mut cat = demo();
        cat.models.extend(in_use("grok-5-beta"));
        let from = now("grok-4.7", "xhigh", 500_000);
        assert_eq!(resolve(&c, &cat, &from, "grok-4.6", None, None).unwrap(), now("grok-4.6", "xhigh", 500_000));
        assert_eq!(resolve(&c, &cat, &from, "grok-4.5", None, None).unwrap(), now("grok-4.5", "high", 500_000));
        assert_eq!(resolve(&c, &cat, &from, "grok-5-beta", None, None).unwrap(), now("grok-5-beta", "max", 576_000));
        assert_eq!(resolve(&c, &cat, &now("grok-4.7", "", 1), "grok-5-beta", None, None).unwrap().effort, "medium");
        assert_eq!(resolve(&c, &cat, &from, "claude-haiku-4-5", Some("low"), None).unwrap(), now("claude-haiku-4-5", "low", 200_000));
        let code = |m: &str, e: Option<&str>, w: Option<u64>| resolve(&c, &cat, &from, m, e, w).unwrap_err().code;
        assert_eq!(code("made-up", None, None), "not_found");
        assert_eq!(code("deepseek-flash", None, None), "unavailable");
        assert_eq!(code("grok-4.5", Some("xhigh"), None), "invalid");
        assert_eq!(code("grok-4.5", None, Some(9_000_000)), "invalid");
    }

    #[test]
    fn groups_keep_picker_order_and_hide_secrets() {
        let c = Cleaner::default().with_secrets(["hunter2-secret".to_string()]);
        let mut cat = demo();
        cat.models.reverse();
        cat.models.push(entry("xai", "hunter2-secret", "x", &[], None, &[]));
        cat.models.push(entry("xai", "grok-x", "Key hunter2-secret", &["low"], None, &[100]));
        let g = groups(&c, &cat);
        assert_eq!(g.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), ["xai", "anthropic", "minimax", "openai", "deepseek"]);
        assert!(!serde_json::to_string(&g).unwrap().contains("hunter2"));
        assert!(g[0].models.last().unwrap().context_windows.is_empty());
        assert_eq!(bundled().iter().filter(|m| m.provider == "anthropic").count(), CLAUDE.len());
    }

    #[test]
    fn servers_offer_what_they_have_keys_for() {
        let keys = crate::ProviderKeys { anthropic: "k".into(), ..Default::default() };
        let cat = for_server(&keys, ["claude-opus-4-8-20260101".to_string(), "mystery".into(), "grok-4.7".into()]);
        assert!(!cat.unavailable.contains(&"anthropic".to_string()) && cat.unavailable.len() == 4);
        assert_eq!(cat.models.len(), bundled().len() + 1);
    }
}
