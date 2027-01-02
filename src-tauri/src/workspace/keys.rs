use tauri::State;

use super::types::KeyStatus;
use crate::error::Result;
use crate::grok_cli;
use crate::secrets;
use crate::state::AppState;

#[tauri::command(rename_all = "snake_case")]
pub fn key_status(state: State<'_, AppState>) -> KeyStatus {
    KeyStatus {
        saved: secrets::get_xai_key(&state.data_dir).is_some(),
        env: std::env::var("XAI_API_KEY")
            .ok()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
    }
}

const RUNTIME_CACHE_KEY: &str = "runtime.snapshot";

/// Last runtime the composer painted. Empty until one probe has finished.
pub fn cached_runtime(data_dir: &std::path::Path) -> Option<grok_cli::DevRuntime> {
    let conn = crate::appdb::open(data_dir).ok()?;
    let raw = crate::appdb::get_setting(&conn, RUNTIME_CACHE_KEY).ok()??;
    serde_json::from_str(&raw).ok()
}

fn store_runtime(data_dir: &std::path::Path, status: &grok_cli::DevRuntime) {
    let Ok(raw) = serde_json::to_string(status) else {
        return;
    };
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let _ = crate::appdb::set_setting(&conn, RUNTIME_CACHE_KEY, &raw);
}

/// The snapshot from the last launch, with no CLI or network. Null until one probe has finished.
#[tauri::command(rename_all = "snake_case")]
pub async fn runtime_cached(
    state: State<'_, AppState>,
) -> crate::error::Result<Option<grok_cli::DevRuntime>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || Ok(cached_runtime(&data_dir))).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn runtime(
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<grok_cli::DevRuntime> {
    let data_dir = state.data_dir.clone();
    // CLI probes and the model list block. Keep them off the thread that answers clicks.
    crate::state::run_blocking(move || Ok(probe_runtime(data_dir, force.unwrap_or(false)))).await
}

/// The runtime the composer last showed, probed only when there is none yet. Blocks.
pub fn current_runtime(data_dir: &std::path::Path) -> grok_cli::DevRuntime {
    cached_runtime(data_dir).unwrap_or_else(|| probe_runtime(data_dir.to_path_buf(), false))
}

fn probe_runtime(data_dir: std::path::PathBuf, force: bool) -> grok_cli::DevRuntime {
        let mut status = grok_cli::runtime(&data_dir);
        // A new key can see models the old one could not. The cached lists are
        // dropped so this probe asks the providers again.
        if force {
            crate::model_providers::catalog::forget_catalog(
                &data_dir,
                crate::anthropic::PROVIDER_ANTHROPIC,
            );
            crate::model_providers::catalog::forget_catalog(
                &data_dir,
                crate::minimax::PROVIDER_MINIMAX,
            );
        }
        // The auth is resolved once and used for both the model list and the
        // sign-in rows. A token near expiry is refreshed once, not twice.
        let claude_auth = tauri::async_runtime::block_on(
            crate::anthropic::resolve_claude_auth_fresh_in(&data_dir),
        );
        let minimax_auth = tauri::async_runtime::block_on(
            crate::minimax::resolve_minimax_auth_fresh_in(&data_dir),
        );
        let models = tauri::async_runtime::block_on(crate::model_providers::registry::list_models(
            &data_dir,
            claude_auth.as_ref(),
            minimax_auth.as_ref(),
        ));
        status.models = models;
        let claude_code = claude_auth.is_none() && crate::anthropic::code::signed_in_bin(true).is_some();
        let claude_ready = claude_auth.is_some() || claude_code;
        let minimax_ready = minimax_auth.is_some();
        let openai_ready = crate::openai::resolve_openai_auth(&data_dir).is_some();
        let deepseek_ready = crate::deepseek::resolve_deepseek_auth(&data_dir).is_some();
        status.providers = vec![
            grok_cli::ProviderStatus {
                id: "xai".into(),
                ready: status.ready,
                hint: status.hint.clone(),
            },
            grok_cli::ProviderStatus {
                id: "anthropic".into(),
                ready: claude_ready,
                hint: if claude_code {
                    "Using your Claude Code login".into()
                } else if claude_ready {
                    "Using Claude".into()
                } else {
                    crate::anthropic::SIGN_IN_ERROR.into()
                },
            },
            grok_cli::ProviderStatus {
                id: "minimax".into(),
                ready: minimax_ready,
                hint: if minimax_ready {
                    "Using MiniMax".into()
                } else {
                    crate::minimax::SIGN_IN_ERROR.into()
                },
            },
            grok_cli::ProviderStatus {
                id: "openai".into(),
                ready: openai_ready,
                hint: if openai_ready {
                    "Using OpenAI".into()
                } else {
                    crate::openai::SIGN_IN_ERROR.into()
                },
            },
            grok_cli::ProviderStatus {
                id: "deepseek".into(),
                ready: deepseek_ready,
                hint: if deepseek_ready {
                    "Using DeepSeek".into()
                } else {
                    crate::deepseek::SIGN_IN_ERROR.into()
                },
            },
        ];
        store_runtime(&data_dir, &status);
        status
}

#[tauri::command(rename_all = "snake_case")]
pub async fn cli_info(state: State<'_, AppState>) -> Result<grok_cli::GrokCliInfo> {
    let data_dir = state.data_dir.clone();
    let mut info = crate::state::run_blocking({
        let data_dir = data_dir.clone();
        move || Ok(grok_cli::cli_info(&data_dir))
    })
    .await?;
    info.update = cli_update_version(crate::model_providers::cli_update::grok_update(
        &data_dir,
        info.version.as_deref(),
    ))
    .await;
    Ok(info)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn claude_cli_info(
    state: State<'_, AppState>,
) -> Result<crate::anthropic::ClaudeCliInfo> {
    let data_dir = state.data_dir.clone();
    // Renew an old Console login first, as a send would, so it is not shown as signed out.
    let _ = crate::anthropic::refresh_claude_cli_login().await;
    let mut info = crate::state::run_blocking(|| Ok(crate::anthropic::claude_cli_info())).await?;
    info.update = cli_update_version(crate::model_providers::cli_update::claude_update(
        &data_dir,
        info.version.as_deref(),
        Some(std::path::Path::new(&info.path)),
    ))
    .await;
    Ok(info)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn minimax_cli_info(
    state: State<'_, AppState>,
) -> Result<crate::minimax::MinimaxCliInfo> {
    let data_dir = state.data_dir.clone();
    let mut info = crate::state::run_blocking(|| Ok(crate::minimax::minimax_cli_info())).await?;
    info.update = cli_update_version(crate::model_providers::cli_update::minimax_update(
        &data_dir,
        info.version.as_deref(),
    ))
    .await;
    Ok(info)
}

/// The newer version, or empty. A check that fails does not fail the CLI row.
async fn cli_update_version(
    check: impl std::future::Future<Output = Option<crate::model_providers::cli_update::CliUpdate>>,
) -> String {
    check.await.map(|row| row.available).unwrap_or_default()
}

/// Install the newer CLI with that CLI's own updater, then read the version that is now on disk.
#[tauri::command(rename_all = "snake_case")]
pub async fn cli_update(
    state: State<'_, AppState>,
    provider: String,
) -> Result<grok_cli::GrokCliInfo> {
    let data_dir = state.data_dir.clone();
    let provider = provider.trim().to_string();
    match provider.as_str() {
        "xai" | "anthropic" | "minimax" => {}
        _ => {
            return Err(crate::error::Error::Other(format!(
                "{provider} has no CLI to update."
            )))
        }
    }
    let id = provider.clone();
    crate::state::run_blocking(move || install_cli_update(&id)).await?;
    cli_info_after_update(&data_dir, &provider).await
}

fn install_cli_update(provider: &str) -> Result<()> {
    let failed = |err: String| crate::error::Error::Other(err);
    match provider {
        "xai" => {
            let bin = crate::grok_cli::grok_bin()
                .ok_or_else(|| failed("Grok CLI is not installed.".into()))?;
            crate::model_providers::cli_update::run_cli_update(&bin, &["update"])
                .map_err(failed)?;
            crate::grok_cli::forget_cli_version();
        }
        "anthropic" => {
            let bin = crate::anthropic::claude_bin()
                .ok_or_else(|| failed("Claude CLI is not installed.".into()))?;
            crate::model_providers::cli_update::run_cli_update(&bin, &["update"])
                .map_err(failed)?;
            crate::anthropic::forget_claude_version();
        }
        "minimax" => {
            let bin = crate::minimax::mmx_bin()
                .ok_or_else(|| failed("MiniMax CLI is not installed.".into()))?;
            crate::model_providers::cli_update::run_cli_update(
                &bin,
                &["update", "--non-interactive"],
            )
            .map_err(failed)?;
            crate::minimax::forget_mmx_version();
        }
        _ => return Err(failed(format!("{provider} has no CLI to update."))),
    }
    Ok(())
}

/// The CLI row after an install. The saved update check is dropped so the badge does not stay stale.
/// Every provider shares the same fields, so the settings page can store whichever one came back.
async fn cli_info_after_update(
    data_dir: &std::path::Path,
    provider: &str,
) -> Result<grok_cli::GrokCliInfo> {
    match provider {
        "xai" => {
            crate::model_providers::cli_update::forget_cache(data_dir, "grok");
            let dir = data_dir.to_path_buf();
            let mut info = crate::state::run_blocking({
                let dir = dir.clone();
                move || Ok(crate::grok_cli::cli_info(&dir))
            })
            .await?;
            info.update = cli_update_version(crate::model_providers::cli_update::grok_update(
                &dir,
                info.version.as_deref(),
            ))
            .await;
            Ok(info)
        }
        "anthropic" => {
            let bin = crate::anthropic::claude_bin();
            crate::model_providers::cli_update::forget_cache(
                data_dir,
                &crate::model_providers::cli_update::claude_cache_id(bin.as_deref()),
            );
            let mut info =
                crate::state::run_blocking(|| Ok(crate::anthropic::claude_cli_info())).await?;
            info.update = cli_update_version(crate::model_providers::cli_update::claude_update(
                data_dir,
                info.version.as_deref(),
                Some(std::path::Path::new(&info.path)),
            ))
            .await;
            Ok(cli_info_fields(
                info.installed,
                info.path,
                info.version,
                info.logged_in,
                info.email,
                info.update,
            ))
        }
        "minimax" => {
            crate::model_providers::cli_update::forget_cache(data_dir, "minimax");
            let mut info =
                crate::state::run_blocking(|| Ok(crate::minimax::minimax_cli_info())).await?;
            info.update = cli_update_version(crate::model_providers::cli_update::minimax_update(
                data_dir,
                info.version.as_deref(),
            ))
            .await;
            Ok(cli_info_fields(
                info.installed,
                info.path,
                info.version,
                info.logged_in,
                info.email,
                info.update,
            ))
        }
        _ => Err(crate::error::Error::Other(format!(
            "{provider} has no CLI to update."
        ))),
    }
}

fn cli_info_fields(
    installed: bool,
    path: String,
    version: Option<String>,
    logged_in: bool,
    email: Option<String>,
    update: String,
) -> grok_cli::GrokCliInfo {
    grok_cli::GrokCliInfo {
        installed,
        path,
        version,
        logged_in,
        email,
        update,
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn set_key(state: State<'_, AppState>, key: String) -> Result<KeyStatus> {
    secrets::set_xai_key(&state.data_dir, &key)?;
    Ok(key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn clear_key(state: State<'_, AppState>) -> Result<KeyStatus> {
    secrets::delete_xai_key(&state.data_dir)?;
    Ok(key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn anthropic_key_status(state: State<'_, AppState>) -> KeyStatus {
    KeyStatus {
        saved: secrets::get_anthropic_key(&state.data_dir).is_some(),
        env: std::env::var("ANTHROPIC_API_KEY")
            .ok()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn set_anthropic_key(state: State<'_, AppState>, key: String) -> Result<KeyStatus> {
    secrets::set_anthropic_key(&state.data_dir, &key)?;
    Ok(anthropic_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn clear_anthropic_key(state: State<'_, AppState>) -> Result<KeyStatus> {
    secrets::delete_anthropic_key(&state.data_dir)?;
    Ok(anthropic_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn claude_accounts(
    state: State<'_, AppState>,
) -> Result<crate::anthropic::accounts::ClaudeAccounts> {
    crate::anthropic::accounts::list_claude_accounts(&state.data_dir)
}

#[tauri::command(rename_all = "snake_case")]
pub fn claude_account_save(
    state: State<'_, AppState>,
    id: Option<String>,
    label: String,
    token: String,
    use_now: Option<bool>,
) -> Result<crate::anthropic::accounts::ClaudeAccounts> {
    crate::anthropic::accounts::save_claude_account(
        &state.data_dir,
        id.as_deref(),
        &label,
        &token,
        use_now.unwrap_or(false),
    )
}

#[tauri::command(rename_all = "snake_case")]
pub fn claude_account_use(
    state: State<'_, AppState>,
    id: String,
) -> Result<crate::anthropic::accounts::ClaudeAccounts> {
    crate::anthropic::accounts::use_claude_account(&state.data_dir, &id)
}

#[tauri::command(rename_all = "snake_case")]
pub fn claude_account_remove(
    state: State<'_, AppState>,
    id: String,
) -> Result<crate::anthropic::accounts::ClaudeAccounts> {
    crate::anthropic::accounts::remove_claude_account(&state.data_dir, &id)
}

#[tauri::command(rename_all = "snake_case")]
pub fn provider_accounts(
    state: State<'_, AppState>,
    provider: String,
) -> Result<crate::model_providers::accounts::ProviderAccountList> {
    crate::model_providers::accounts::list_provider_accounts(&state.data_dir, &provider)
}

#[tauri::command(rename_all = "snake_case")]
pub fn provider_account_save(
    state: State<'_, AppState>,
    provider: String,
    id: Option<String>,
    label: String,
    token: String,
) -> Result<crate::model_providers::accounts::ProviderAccountList> {
    crate::model_providers::accounts::save_provider_account(
        &state.data_dir,
        &provider,
        id.as_deref(),
        &label,
        &token,
    )
}

#[tauri::command(rename_all = "snake_case")]
pub fn provider_account_remove(
    state: State<'_, AppState>,
    provider: String,
    id: String,
) -> Result<crate::model_providers::accounts::ProviderAccountList> {
    crate::model_providers::accounts::remove_provider_account(&state.data_dir, &provider, &id)
}

#[tauri::command(rename_all = "snake_case")]
pub fn minimax_key_status(state: State<'_, AppState>) -> KeyStatus {
    KeyStatus {
        saved: secrets::get_minimax_key(&state.data_dir).is_some(),
        env: std::env::var("MINIMAX_API_KEY")
            .ok()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn set_minimax_key(state: State<'_, AppState>, key: String) -> Result<KeyStatus> {
    secrets::set_minimax_key(&state.data_dir, &key)?;
    Ok(minimax_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn clear_minimax_key(state: State<'_, AppState>) -> Result<KeyStatus> {
    secrets::delete_minimax_key(&state.data_dir)?;
    Ok(minimax_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn openai_key_status(state: State<'_, AppState>) -> KeyStatus {
    KeyStatus {
        saved: secrets::get_openai_key(&state.data_dir).is_some(),
        env: std::env::var("OPENAI_API_KEY")
            .ok()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn set_openai_key(state: State<'_, AppState>, key: String) -> Result<KeyStatus> {
    secrets::set_openai_key(&state.data_dir, &key)?;
    Ok(openai_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn clear_openai_key(state: State<'_, AppState>) -> Result<KeyStatus> {
    secrets::delete_openai_key(&state.data_dir)?;
    Ok(openai_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn deepseek_key_status(state: State<'_, AppState>) -> KeyStatus {
    KeyStatus {
        saved: secrets::get_deepseek_key(&state.data_dir).is_some(),
        env: std::env::var("DEEPSEEK_API_KEY")
            .ok()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn set_deepseek_key(state: State<'_, AppState>, key: String) -> Result<KeyStatus> {
    secrets::set_deepseek_key(&state.data_dir, &key)?;
    Ok(deepseek_key_status(state))
}

#[tauri::command(rename_all = "snake_case")]
pub fn clear_deepseek_key(state: State<'_, AppState>) -> Result<KeyStatus> {
    secrets::delete_deepseek_key(&state.data_dir)?;
    Ok(deepseek_key_status(state))
}
