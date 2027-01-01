//! Models the user added to a provider in Settings.
//!
//! A removed model keeps its row. Chats and usage that still name it then stay on the
//! provider it was added to, and an id without a known prefix does not fall to xAI.

use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::State;
use twanagent_service::registry as routes;

use crate::appdb;
use crate::error::{Error, Result};
use crate::grok_cli::{self, DevEffort, DevModel};
use crate::state::AppState;

const SETTING_KEY: &str = "custom-models";
const ID_MAX: usize = 200;
const NAME_MAX: usize = 80;
const WINDOW_MIN: u64 = 8_000;
const WINDOW_MAX: u64 = 100_000_000;

static WRITE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomModel {
    pub id: String,
    pub provider: String,
    /// Display name. Empty shows the id.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub context_window: Option<u64>,
    /// Hidden from the picker and Settings. The route is kept.
    #[serde(default)]
    pub removed: bool,
}

const PROVIDERS: &[(&str, &str, routes::ProviderId)] = &[
    ("xai", "xAI", routes::ProviderId::Xai),
    ("anthropic", "Anthropic", routes::ProviderId::Anthropic),
    ("minimax", "MiniMax", routes::ProviderId::Minimax),
    ("openai", "OpenAI", routes::ProviderId::OpenAi),
    ("deepseek", "DeepSeek", routes::ProviderId::DeepSeek),
];

fn provider_row(
    provider: &str,
) -> Option<&'static (&'static str, &'static str, routes::ProviderId)> {
    PROVIDERS.iter().find(|row| row.0 == provider.trim())
}

/// The prefix already sends this id to a specific provider other than `provider`.
fn prefix_conflicts(id: &str, provider: routes::ProviderId) -> bool {
    let claimed = routes::find_by_prefix(id);
    claimed != routes::ProviderId::Xai && claimed != provider
}

fn read(conn: &rusqlite::Connection) -> Result<Vec<CustomModel>> {
    let Some(raw) = appdb::get_setting(conn, SETTING_KEY)? else {
        return Ok(Vec::new());
    };
    serde_json::from_str(&raw)
        .map_err(|err| Error::Other(format!("Could not read custom models: {err}")))
}

/// Every custom model, including removed ones so the app can still route them.
pub fn list(data_dir: &Path) -> Result<Vec<CustomModel>> {
    let conn = appdb::open(data_dir)?;
    read(&conn)
}

/// Teach model routing about the saved ids. Runs at startup.
pub fn load(data_dir: &Path) {
    install(&list(data_dir).unwrap_or_default());
}

fn install(rows: &[CustomModel]) {
    routes::install_custom(rows.iter().filter_map(|row| {
        let provider = provider_row(&row.provider)?.2;
        if prefix_conflicts(&row.id, provider) {
            return None;
        }
        let context_window = row.context_window.unwrap_or(0);
        Some((
            row.id.clone(),
            routes::CustomRoute {
                provider,
                context_window,
            },
        ))
    }));
}

/// Models the picker has without the network.
fn known_ids(data_dir: &Path) -> Vec<String> {
    let mut rows = grok_cli::load_models_public(grok_cli::grok_home().as_deref());
    rows.extend(super::anthropic::claude_models());
    rows.extend(super::minimax::minimax_models());
    rows.extend(super::openai::openai_models());
    rows.extend(super::deepseek::deepseek_models());
    for (provider, ..) in PROVIDERS {
        if let Some(entry) = super::catalog::read_catalog(data_dir, provider) {
            rows.extend(entry.models);
        }
    }
    rows.into_iter().map(|row| row.id).collect()
}

fn fail<T>(message: impl Into<String>) -> Result<T> {
    Err(Error::Other(message.into()))
}

fn checked_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.chars().count() > NAME_MAX {
        return fail("That display name is too long.");
    }
    Ok(name)
}

fn checked(
    provider: &str,
    id: &str,
    name: &str,
    context_window: Option<u64>,
) -> Result<(CustomModel, routes::ProviderId)> {
    let Some((key, title, target)) = provider_row(provider) else {
        return fail("Unknown provider.");
    };
    let id = id.trim();
    if id.is_empty() {
        return fail("Enter a model ID.");
    }
    if id.chars().count() > ID_MAX {
        return fail("That model ID is too long.");
    }
    if id.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return fail("A model ID can't contain spaces.");
    }
    let name = checked_name(name)?;
    if context_window.is_some_and(|window| !(WINDOW_MIN..=WINDOW_MAX).contains(&window)) {
        return fail("Enter a context window between 8,000 and 100,000,000 tokens.");
    }
    if prefix_conflicts(id, *target) {
        let owner = routes::find_by_prefix(id);
        let owner = PROVIDERS
            .iter()
            .find(|row| row.2 == owner)
            .map_or("", |row| row.1);
        return fail(format!(
            "{owner} owns model IDs that start like {id}, so it can't be added to {title}."
        ));
    }
    let row = CustomModel {
        id: id.into(),
        provider: (*key).into(),
        name: name.into(),
        context_window,
        removed: false,
    };
    Ok((row, *target))
}

fn update(
    data_dir: &Path,
    change: impl FnOnce(&mut Vec<CustomModel>) -> Result<()>,
) -> Result<Vec<CustomModel>> {
    let _guard = WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let conn = appdb::open(data_dir)?;
    let mut rows = read(&conn)?;
    change(&mut rows)?;
    let raw = serde_json::to_string(&rows).map_err(|err| Error::Other(err.to_string()))?;
    appdb::set_setting(&conn, SETTING_KEY, &raw)?;
    install(&rows);
    Ok(rows)
}

pub fn add(
    data_dir: &Path,
    provider: &str,
    id: &str,
    name: &str,
    context_window: Option<u64>,
) -> Result<Vec<CustomModel>> {
    let (row, _) = checked(provider, id, name, context_window)?;
    if known_ids(data_dir).contains(&row.id) {
        return fail(format!("{} is already in the model list.", row.id));
    }
    update(data_dir, |rows| {
        if let Some(at) = rows.iter().position(|item| item.id == row.id) {
            if !rows[at].removed {
                let owner = provider_row(&rows[at].provider).map_or("", |item| item.1);
                return fail(format!("{} is already added to {owner}.", row.id));
            }
            rows.remove(at);
        }
        rows.push(row);
        Ok(())
    })
}

fn saved<'a>(rows: &'a mut [CustomModel], id: &str) -> Result<&'a mut CustomModel> {
    match rows
        .iter_mut()
        .find(|row| row.id == id.trim() && !row.removed)
    {
        Some(row) => Ok(row),
        None => fail("That model is not saved."),
    }
}

/// Change only the display name. An empty name shows the id again.
pub fn rename(data_dir: &Path, id: &str, name: &str) -> Result<Vec<CustomModel>> {
    let name = checked_name(name)?;
    update(data_dir, |rows| {
        saved(rows, id)?.name = name.into();
        Ok(())
    })
}

pub fn remove(data_dir: &Path, id: &str) -> Result<Vec<CustomModel>> {
    update(data_dir, |rows| {
        saved(rows, id)?.removed = true;
        Ok(())
    })
}

fn picker_row(row: &CustomModel, provider: routes::ProviderId) -> DevModel {
    use routes::ProviderId::*;
    let (efforts, caps): (&[&str], Vec<&str>) = match provider {
        Xai if twanagent_service::xai::is_grok_5_beta(&row.id) => {
            (twanagent_service::xai::GROK_5_BETA_EFFORTS, vec![])
        }
        Xai => (&["low", "medium", "high"], vec![]),
        Anthropic => (
            &["low", "medium", "high"],
            vec!["vision", "thinking", "pdf", "effort"],
        ),
        OpenAi => (
            &["low", "medium", "high"],
            vec!["vision", "thinking", "effort"],
        ),
        // MiniMax requests carry no effort.
        Minimax => (
            &[],
            thinking_caps(twanagent_service::minimax::accepts_images(&row.id)),
        ),
        // DeepSeek has no medium level.
        DeepSeek => {
            let mut caps = thinking_caps(twanagent_service::deepseek::accepts_images(&row.id));
            caps.push("effort");
            (&["low", "high"], caps)
        }
    };
    let window = row
        .context_window
        .or_else(|| Some(routes::budget_window(0, &row.id)).filter(|window| *window > 0));
    DevModel {
        id: row.id.clone(),
        name: if row.name.is_empty() {
            row.id.clone()
        } else {
            row.name.clone()
        },
        efforts: efforts
            .iter()
            .map(|id| DevEffort {
                id: (*id).into(),
                label: grok_cli::effort_label(id),
            })
            .collect(),
        context_window: window,
        context_windows: Vec::new(),
        provider: row.provider.clone(),
        capabilities: caps.into_iter().map(String::from).collect(),
    }
}

fn thinking_caps(vision: bool) -> Vec<&'static str> {
    if vision {
        vec!["vision", "thinking"]
    } else {
        vec!["thinking"]
    }
}

/// Put each custom model after its provider's rows.
pub fn merge(data_dir: &Path, mut models: Vec<DevModel>) -> Vec<DevModel> {
    for row in list(data_dir).unwrap_or_default() {
        if row.removed {
            continue;
        }
        let Some((_, _, provider)) = provider_row(&row.provider) else {
            continue;
        };
        if prefix_conflicts(&row.id, *provider) {
            continue;
        }
        // The provider started listing this id after the user added it.
        if let Some(listed) = models.iter_mut().find(|item| item.id == row.id) {
            if listed.provider == row.provider {
                if !row.name.is_empty() {
                    listed.name = row.name.clone();
                }
                if row.context_window.is_some() {
                    listed.context_window = row.context_window;
                    listed.context_windows.clear();
                }
                continue;
            }
            models.retain(|item| item.id != row.id);
        }
        let at = models
            .iter()
            .rposition(|item| item.provider == row.provider)
            .map_or(models.len(), |at| at + 1);
        models.insert(at, picker_row(&row, *provider));
    }
    models
}

/// Servers know only prefixes. Refuse an id one of them would send elsewhere.
pub fn check_server_route(id: &str) -> Result<()> {
    if routes::find(id) == routes::find_by_prefix(id) {
        return Ok(());
    }
    fail(format!(
        "The custom model {} only works in local chats. Pick another model to send this.",
        id.trim()
    ))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn custom_models(state: State<'_, AppState>) -> Result<Vec<CustomModel>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || list(&data_dir)).await
}

#[tauri::command(rename_all = "snake_case")]
pub fn custom_model_add(
    state: State<'_, AppState>,
    provider: String,
    id: String,
    name: String,
    context_window: Option<u64>,
) -> Result<Vec<CustomModel>> {
    add(&state.data_dir, &provider, &id, &name, context_window)
}

#[tauri::command(rename_all = "snake_case")]
pub fn custom_model_rename(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<Vec<CustomModel>> {
    rename(&state.data_dir, &id, &name)
}

#[tauri::command(rename_all = "snake_case")]
pub fn custom_model_remove(state: State<'_, AppState>, id: String) -> Result<Vec<CustomModel>> {
    remove(&state.data_dir, &id)
}

// Routes are shared by the whole test process, so each test uses its own ids.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_added_model_routes_and_joins_its_provider() {
        let dir = tempfile::tempdir().unwrap();
        let rows = add(dir.path(), "openai", " desk-codex ", "Codex", Some(200_000)).unwrap();
        assert_eq!(rows, list(dir.path()).unwrap());
        assert_eq!(routes::find("desk-codex"), routes::ProviderId::OpenAi);
        let mut models = super::super::openai::openai_models();
        let openai = models.len();
        models.extend(super::super::deepseek::deepseek_models());
        let merged = merge(dir.path(), models);
        let row = &merged[openai];
        assert_eq!(
            (row.id.as_str(), row.name.as_str()),
            ("desk-codex", "Codex")
        );
        assert_eq!(row.context_window, Some(200_000));
        assert_eq!(row.efforts.len(), 3);
    }

    #[test]
    fn grok_5_beta_gets_its_own_efforts() {
        let row = |id: &str| CustomModel {
            id: id.into(),
            provider: "xai".into(),
            name: String::new(),
            context_window: None,
            removed: false,
        };
        let efforts = |model: &DevModel| -> Vec<String> {
            model.efforts.iter().map(|e| e.id.clone()).collect()
        };
        let beta = picker_row(&row("grok-5-beta"), routes::ProviderId::Xai);
        assert_eq!(efforts(&beta), ["low", "medium", "high", "max"]);
        assert_eq!(beta.efforts[3].label, "Max");
        assert_eq!(beta.context_window, Some(576_000));
        let other = picker_row(&row("grok-desk-other"), routes::ProviderId::Xai);
        assert_eq!(efforts(&other), ["low", "medium", "high"]);
    }

    #[test]
    fn renaming_changes_only_the_display_name() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), "openai", "desk-rename", "Before", Some(200_000)).unwrap();
        let before = add(dir.path(), "openai", "desk-rename-other", "Other", None).unwrap();
        let rows = rename(dir.path(), " desk-rename ", " After ").unwrap();
        let mut expected = before;
        expected[0].name = "After".into();
        assert_eq!(rows, expected);
        assert_eq!(list(dir.path()).unwrap(), expected);
        assert_eq!(merge(dir.path(), Vec::new())[0].name, "After");
        assert_eq!(routes::find("desk-rename"), routes::ProviderId::OpenAi);

        assert!(rename(dir.path(), "desk-rename", &"x".repeat(NAME_MAX + 1)).is_err());
        assert!(rename(dir.path(), "desk-rename-missing", "Nope").is_err());
        assert_eq!(list(dir.path()).unwrap(), expected);

        rename(dir.path(), "desk-rename", "  ").unwrap();
        assert_eq!(merge(dir.path(), Vec::new())[0].name, "desk-rename");

        remove(dir.path(), "desk-rename").unwrap();
        assert!(rename(dir.path(), "desk-rename", "Gone").is_err());
    }

    #[test]
    fn a_removed_model_keeps_its_route_until_added_again() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), "anthropic", "desk-removed", "", None).unwrap();
        let listed = merge(dir.path(), Vec::new());
        assert_eq!(listed[0].name, "desk-removed");
        assert_eq!(listed[0].context_window, Some(200_000));
        remove(dir.path(), "desk-removed").unwrap();
        assert!(merge(dir.path(), Vec::new()).is_empty());
        assert_eq!(routes::find("desk-removed"), routes::ProviderId::Anthropic);
        assert!(remove(dir.path(), "desk-removed").is_err());
        let rows = add(dir.path(), "deepseek", "desk-removed", "", None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(routes::find("desk-removed"), routes::ProviderId::DeepSeek);
    }

    #[test]
    fn bad_and_taken_ids_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let known = &super::super::openai::openai_models()[0].id;
        for (provider, id, window) in [
            ("nope", "desk-bad", None),
            ("openai", "  ", None),
            ("openai", "desk bad", None),
            ("openai", known.as_str(), None),
            ("openai", "claude-desk-future", None),
            ("xai", "gpt-desk-future", None),
            ("openai", "desk-bad", Some(10)),
        ] {
            assert!(add(dir.path(), provider, id, "", window).is_err(), "{id}");
        }
        assert!(list(dir.path()).unwrap().is_empty());
        add(dir.path(), "openai", "desk-taken", "", None).unwrap();
        assert!(add(dir.path(), "anthropic", "desk-taken", "", None).is_err());
    }

    #[test]
    fn servers_only_get_ids_they_route_the_same_way() {
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), "openai", "desk-remote", "", None).unwrap();
        add(dir.path(), "openai", "gpt-desk-remote", "", None).unwrap();
        add(dir.path(), "xai", "desk-remote-xai", "", None).unwrap();
        assert!(check_server_route("desk-remote").is_err());
        for id in ["gpt-desk-remote", "desk-remote-xai", "grok-4.7", ""] {
            assert!(check_server_route(id).is_ok(), "{id}");
        }
    }

    #[test]
    fn requests_treat_a_custom_id_like_its_providers_models() {
        use twanagent_service::{anthropic, compact, openai};
        let dir = tempfile::tempdir().unwrap();
        add(dir.path(), "anthropic", "desk-sonnet", "", Some(100_000)).unwrap();
        add(dir.path(), "openai", "desk-small", "", Some(100_000)).unwrap();
        add(dir.path(), "minimax", "desk-mm", "", None).unwrap();
        assert!(anthropic::supports_adaptive_thinking("desk-sonnet"));
        assert!(compact::history_is_append_only("desk-sonnet"));
        assert_eq!(routes::output_reserve("desk-sonnet"), 25_000);
        assert_eq!(routes::output_reserve("desk-small"), 25_000);
        assert_eq!(routes::output_reserve("desk-mm"), 128_000);
        assert_eq!(routes::budget_window(0, "desk-small"), 100_000);
        let empty = serde_json::json!([]);
        let body = openai::to_responses_body(&empty, "desk-small", None, &empty);
        assert_eq!(body["max_output_tokens"], 25_000);
        assert_eq!(routes::output_reserve("gpt-6.1-sol"), 128_000);
    }
}
