use std::path::Path;

use serde::{Deserialize, Serialize};

use super::auth::{
    claude_cli_user_agent, cli_access_token, cli_account_email, read_claude_access_token,
    read_claude_account, read_cli_access_token_fresh,
};
use super::cli::home_dir;
use super::PROVIDER_ANTHROPIC;

pub(super) mod live;

fn account_usage_cache_key() -> &'static str {
    PROVIDER_ANTHROPIC
}

/// How long a stored allowance is reused before the provider is asked again.
const USAGE_CACHE_MINUTES: i64 = 15;

fn claude_account_cache_key(account_id: &str) -> String {
    format!("anthropic:{account_id}")
}

fn usage_cached_recently(usage: &AccountUsage) -> bool {
    let Some(stamp) = usage.fetched_at.as_deref() else {
        return false;
    };
    let Ok(at) = chrono::DateTime::parse_from_rfc3339(stamp) else {
        return false;
    };
    let age = chrono::Utc::now().signed_duration_since(at);
    (0..USAGE_CACHE_MINUTES).contains(&age.num_minutes())
}

fn read_claude_account_usage(data_dir: &Path, account_id: &str) -> Option<AccountUsage> {
    let conn = crate::appdb::open(data_dir).ok()?;
    let raw =
        crate::appdb::get_account_usage(&conn, &claude_account_cache_key(account_id)).ok()??;
    serde_json::from_str(&raw).ok()
}

/// A failed read does not replace a login that was connected a moment ago.
fn store_claude_account_usage(data_dir: &Path, account_id: &str, usage: &AccountUsage) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let key = claude_account_cache_key(account_id);
    if !usage.connected {
        let previous = crate::appdb::get_account_usage(&conn, &key)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<AccountUsage>(&raw).ok());
        if previous.as_ref().is_some_and(|row| row.connected) {
            return;
        }
    }
    let Ok(raw) = serde_json::to_string(usage) else {
        return;
    };
    let _ = crate::appdb::set_account_usage(&conn, &key, &raw);
}

/// The last snapshot written to the app database. Empty when this provider has never loaded.
pub fn cached_account_usage(data_dir: &std::path::Path) -> Option<AccountUsage> {
    let conn = crate::appdb::open(data_dir).ok()?;
    let raw = crate::appdb::get_account_usage(&conn, account_usage_cache_key()).ok()??;
    serde_json::from_str(&raw).ok()
}

/// A confirmed sign-out replaces the snapshot. A failed read does not, so one bad
/// poll cannot hide an account that was connected a moment ago.
fn store_account_usage(data_dir: &std::path::Path, usage: &AccountUsage) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    if !usage.connected {
        let previous = crate::appdb::get_account_usage(&conn, account_usage_cache_key())
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<AccountUsage>(&raw).ok());
        if previous.as_ref().is_some_and(|row| row.connected) {
            return;
        }
    }
    let Ok(raw) = serde_json::to_string(usage) else {
        return;
    };
    let _ = crate::appdb::set_account_usage(&conn, account_usage_cache_key(), &raw);
}

#[tauri::command(rename_all = "snake_case")]
pub async fn account_usage_cached(
    state: tauri::State<'_, crate::state::AppState>,
) -> crate::error::Result<Option<AccountUsage>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || Ok(cached_account_usage(&data_dir))).await
}

#[tauri::command(rename = "account_usage", rename_all = "snake_case")]
pub async fn refresh_account_usage(
    state: tauri::State<'_, crate::state::AppState>,
) -> Result<AccountUsage, String> {
    let data_dir = state.data_dir.clone();
    let usage = if live::shared_is_cli(&data_dir) {
        live::fetch(&data_dir).await
    } else {
        account_usage().await
    };
    store_account_usage(&data_dir, &usage);
    Ok(usage)
}

/// Session usage for the signed-in Claude account.
/// An API key is accepted and answered with “not applicable” instead of windows.
pub const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
pub const CLAUDE_ACCOUNT_URL: &str = "https://api.anthropic.com/api/oauth/account";

/// One allowance window on the connected Claude account, such as the 5-hour session.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AccountUsageWindow {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

/// Usage of the Claude account this app is signed into. Absent when Claude is not connected.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AccountUsage {
    pub provider: String,
    pub connected: bool,
    pub label: String,
    pub windows: Vec<AccountUsageWindow>,
    /// Remaining prepaid balance in cents, when this login can read it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance_cents: Option<i64>,
    /// Currency for `balance_cents`. Empty when the balance is absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance_currency: Option<String>,
    /// `available` or `exhausted` for a prepaid org with no dollar balance.
    /// `api` when this login is an API organization and has no session windows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credit_status: Option<String>,
    /// When this snapshot was fetched. The sidebar ignores a cache older than a few minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<String>,
    /// `default` for the CLI login, or the id of a saved Claude account.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

fn usage_percent(value: &serde_json::Value) -> Option<f64> {
    let raw = value
        .get("utilization")
        .or_else(|| value.get("used_percentage"))
        .or_else(|| value.get("percent"))
        .or_else(|| value.get("utilization_percent"))?;
    let number = raw.as_f64().or_else(|| raw.as_i64().map(|n| n as f64))?;
    if !number.is_finite() || number < 0.0 {
        return None;
    }
    // The usage endpoint reports 0–100. A 0–1 header fraction is not used here.
    Some(number.min(100.0))
}

/// An ISO timestamp, or unix seconds written so `Date.parse` can read them.
/// A small number is a percent, not a reset, so it is ignored.
fn reset_stamp(value: &serde_json::Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        let text = text.trim();
        if text.is_empty() || text.parse::<f64>().is_ok() {
            return None;
        }
        return Some(text.to_string());
    }
    let secs = value.as_i64().filter(|secs| *secs > 1_000_000_000)?;
    Some(format!("{secs}000"))
}

fn usage_window(id: &str, label: &str, value: &serde_json::Value) -> Option<AccountUsageWindow> {
    let used_percent = usage_percent(value)?;
    let resets_at = value
        .get("resets_at")
        .or_else(|| value.get("resetsAt"))
        .and_then(reset_stamp);
    Some(AccountUsageWindow {
        id: id.into(),
        label: label.into(),
        used_percent,
        resets_at,
    })
}

/// Read the session and weekly allowance from a Claude OAuth usage payload.
/// Unknown shapes return no windows instead of inventing a number.
///
/// The CLI reads `five_hour` / `seven_day` with `used_percentage`. Newer replies
/// also carry a `limits` list (`kind`, `percent`, `resets_at`). A prepaid API
/// org often has neither, and then this stays empty.
pub fn parse_account_usage(body: &str) -> Vec<AccountUsageWindow> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let root = json
        .get("rate_limits")
        .filter(|value| value.is_object())
        .unwrap_or(&json);
    let mut windows = Vec::new();
    for (id, label) in [
        ("five_hour", "5h"),
        ("seven_day", "7d"),
        ("seven_day_opus", "Opus"),
        ("seven_day_sonnet", "Sonnet"),
    ] {
        if let Some(window) = root
            .get(id)
            .and_then(|value| usage_window(id, label, value))
        {
            windows.push(window);
        }
    }
    if let Some(extra) = json
        .get("extra_usage")
        .or_else(|| root.get("extra_usage"))
        .filter(|value| {
            value
                .get("is_enabled")
                .and_then(|item| item.as_bool())
                .unwrap_or(false)
        })
        .and_then(|value| usage_window("extra", "Extra", value))
    {
        windows.push(extra);
    }
    if windows.is_empty() {
        if let Some(rows) = root.get("limits").and_then(|value| value.as_array()) {
            for row in rows {
                let kind = row
                    .get("kind")
                    .and_then(|item| item.as_str())
                    .unwrap_or("session");
                let label = limit_label(kind, row);
                if let Some(window) = usage_window(kind, &label, row) {
                    windows.push(window);
                }
            }
        }
    }
    windows
}

fn empty_usage(connected: bool, label: impl Into<String>) -> AccountUsage {
    AccountUsage {
        provider: PROVIDER_ANTHROPIC.into(),
        connected,
        label: label.into(),
        windows: Vec::new(),
        balance_cents: None,
        balance_currency: None,
        credit_status: None,
        fetched_at: Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        account_id: None,
    }
}

/// `amount` is cents. A missing amount is not a balance of zero.
pub fn parse_prepaid_balance(body: &str) -> Option<(i64, String)> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let amount = json.get("amount")?.as_i64()?;
    if amount < 0 {
        return None;
    }
    let currency = json
        .get("currency")
        .and_then(|item| item.as_str())
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .unwrap_or("USD")
        .to_string();
    Some((amount, currency))
}

/// The prepaid API organization on this login. Chat-only orgs are ignored.
pub fn parse_api_org(body: &str) -> Option<(String, Option<String>)> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let rows = json.get("memberships")?.as_array()?;
    for row in rows {
        let org = row.get("organization")?;
        let caps = org.get("capabilities").and_then(|value| value.as_array());
        let api = caps
            .map(|items| items.iter().any(|item| item.as_str() == Some("api")))
            .unwrap_or(false);
        if !api && org.get("billing_type").and_then(|item| item.as_str()) != Some("prepaid") {
            continue;
        }
        let uuid = org
            .get("uuid")
            .and_then(|item| item.as_str())
            .map(str::trim)?;
        if uuid.is_empty() {
            continue;
        }
        let status = org
            .get("free_credits_status")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .map(str::to_string);
        return Some((uuid.to_string(), status));
    }
    None
}

fn limit_label(kind: &str, row: &serde_json::Value) -> String {
    match kind {
        "session" | "five_hour" => "5h".into(),
        "weekly_all" | "seven_day" => "7d".into(),
        "weekly_scoped" => row
            .pointer("/scope/model/display_name")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|item| !item.is_empty())
            .unwrap_or("Week")
            .to_string(),
        other => other.to_string(),
    }
}

fn oauth_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

enum OauthGet {
    Ok(String),
    /// The token was rejected. The caller should refresh and try once more.
    Unauthorized,
    /// The token is an API-organization key. Session limits do not apply.
    ApiOrg,
    /// The network failed or the server answered with something other than 401.
    Failed,
}

/// Anthropic's usage route says this when the key belongs to an API organization.
fn api_org_usage(body: &str) -> bool {
    body.contains("not applicable to API")
}

async fn oauth_get(client: &reqwest::Client, url: &str, token: &str) -> OauthGet {
    let response = match client
        .get(url)
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("accept", "application/json")
        .header("user-agent", claude_cli_user_agent())
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => return OauthGet::Failed,
    };
    let status = response.status();
    // 403 on the credits endpoint means this plan cannot read a dollar balance.
    // The caller still has the account, so that is not a failed login.
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return OauthGet::Unauthorized;
    }
    let body = match response.text().await {
        Ok(body) => body,
        Err(_) => return OauthGet::Failed,
    };
    if status.as_u16() == 400 && api_org_usage(&body) {
        return OauthGet::ApiOrg;
    }
    if !status.is_success() {
        return OauthGet::Failed;
    }
    OauthGet::Ok(body)
}

/// Tokens that can identify this Claude login, newest first.
/// The CLI file is listed even when it is inside the refresh window, so a 401 can renew it.
/// The `/login` API key is last: it has no session window, but it is still this login.
pub(super) fn claude_usage_tokens(home: &Path) -> Vec<String> {
    let mut tokens = Vec::new();
    let push = |tokens: &mut Vec<String>, token: Option<String>| {
        let Some(token) = token else {
            return;
        };
        if !tokens.iter().any(|row| row == &token) {
            tokens.push(token);
        }
    };
    // Claude Code keeps the Pro session in the keychain and deletes the file.
    push(&mut tokens, super::auth::keychain_oauth_usage_token());
    push(&mut tokens, read_claude_access_token(home));
    push(
        &mut tokens,
        cli_access_token(home, true).map(|(token, _)| token),
    );
    // `/login` stores an API key in the keychain and deletes the OAuth file.
    // That key cannot draw a session window, but it does identify the login.
    push(&mut tokens, super::auth::managed_cli_usage_token());
    tokens
}

async fn usage_from_token(
    client: &reqwest::Client,
    token: &str,
    label: String,
) -> (AccountUsage, OauthGet) {
    let usage_body = oauth_get(client, CLAUDE_USAGE_URL, token).await;
    let mut usage = AccountUsage {
        provider: PROVIDER_ANTHROPIC.into(),
        connected: true,
        label,
        windows: match &usage_body {
            OauthGet::Ok(body) => parse_account_usage(body),
            _ => Vec::new(),
        },
        balance_cents: None,
        balance_currency: None,
        credit_status: None,
        fetched_at: Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        account_id: None,
    };
    if !usage.windows.is_empty() {
        return (usage, OauthGet::Ok(String::new()));
    }
    // An API organization has no 5-hour or weekly window. The login is still connected.
    if matches!(usage_body, OauthGet::ApiOrg) {
        usage.credit_status = Some("api".into());
        return (usage, OauthGet::Ok(String::new()));
    }
    // A 401 on usage is the token. Don't spend another request before refreshing.
    if matches!(usage_body, OauthGet::Unauthorized) {
        return (usage, OauthGet::Unauthorized);
    }
    let account = match oauth_get(client, CLAUDE_ACCOUNT_URL, token).await {
        OauthGet::Ok(body) => body,
        OauthGet::ApiOrg => {
            usage.credit_status = Some("api".into());
            return (usage, OauthGet::Ok(String::new()));
        }
        other => return (usage, other),
    };
    let Some((org, status)) = parse_api_org(&account) else {
        // The usage endpoint answered. An account with no session windows and no
        // API org is still signed in. Session limits simply do not apply.
        return (usage, OauthGet::Ok(account));
    };
    usage.credit_status = status.filter(|item| item == "available" || item == "exhausted");
    let credits_url =
        format!("https://api.anthropic.com/api/oauth/organizations/{org}/prepaid/credits");
    match oauth_get(client, &credits_url, token).await {
        OauthGet::Ok(body) => {
            if let Some((cents, currency)) = parse_prepaid_balance(&body) {
                usage.balance_cents = Some(cents);
                usage.balance_currency = Some(currency);
                // A dollar balance replaces the free-credit flag.
                usage.credit_status = None;
            }
            (usage, OauthGet::Ok(body))
        }
        // Pro and Max only. The account payload already said whether credits remain.
        OauthGet::Unauthorized => (usage, OauthGet::Ok(account)),
        OauthGet::Failed | OauthGet::ApiOrg => (usage, OauthGet::Ok(account)),
    }
}

/// The connected Claude account's own allowance. An API-key-only login has no session usage.
/// A prepaid API org with no session windows reports its credit balance instead.
/// The CLI token is refreshed before the call when it is near expiry, and once more on 401.
pub async fn account_usage() -> AccountUsage {
    read_account_usage(true).await
}

/// The CLI login, then every saved Pro account. A snapshot under 15 minutes old is reused.
/// Chats through Claude Code keep the CLI login's snapshot current.
pub async fn all_claude_account_usage() -> Vec<AccountUsage> {
    let data_dir = crate::state::app_data_dir();
    let saved = super::accounts::stored_oauth_accounts(&data_dir);
    let home_tokens = home_dir()
        .map(|home| claude_usage_tokens(&home))
        .unwrap_or_default();
    let mut rows = vec![cli_usage_row(&data_dir).await];
    let mut client = None;
    for account in saved {
        if home_tokens.iter().any(|token| token == &account.token) {
            continue;
        }
        if client.is_none() {
            client = Some(oauth_client());
        }
        let Some(http) = client.as_ref() else {
            continue;
        };
        rows.push(
            claude_account_usage_row(
                &data_dir,
                &account.id,
                (http, account.token, account.label),
                false,
            )
            .await,
        );
    }
    rows
}

/// One login of `all_claude_account_usage`, to be read on its own.
pub struct ClaudeLogin {
    /// `default` for the CLI login.
    pub id: String,
    pub label: String,
    token: Option<String>,
}

/// The same logins `all_claude_account_usage` reads, without a CLI login that isn't there.
pub fn claude_logins(data_dir: &Path) -> Vec<ClaudeLogin> {
    let home = home_dir();
    let home_tokens = home.as_deref().map(claude_usage_tokens).unwrap_or_default();
    let mut out = Vec::new();
    let (login, email) = super::code::recent_login();
    if !home_tokens.is_empty() || login != super::auth::ClaudeCliLogin::None {
        let label = email.or_else(|| home.as_deref().and_then(cli_account_email)).unwrap_or_else(|| "Claude".into());
        out.push(ClaudeLogin { id: "default".into(), label, token: None });
    }
    for account in super::accounts::stored_oauth_accounts(data_dir) {
        if !home_tokens.iter().any(|token| token == &account.token) {
            out.push(ClaudeLogin { id: account.id, label: account.label, token: Some(account.token) });
        }
    }
    out
}

impl ClaudeLogin {
    pub fn cached(&self, data_dir: &Path) -> Option<AccountUsage> {
        read_claude_account_usage(data_dir, &self.id)
    }

    /// `force` skips the stored snapshot.
    pub async fn read(&self, data_dir: &Path, force: bool) -> AccountUsage {
        match &self.token {
            Some(token) => claude_account_usage_row(data_dir, &self.id, (&oauth_client(), token.clone(), self.label.clone()), force).await,
            None if force => {
                let mut usage = live::fetch(data_dir).await;
                if live::shared_is_cli(data_dir) {
                    store_account_usage(data_dir, &usage);
                }
                usage.account_id = Some("default".into());
                usage
            }
            None => cli_usage_row(data_dir).await,
        }
    }
}

/// Stored allowances for the provider list. This does not call Anthropic.
pub fn cached_claude_accounts_usage(data_dir: &Path) -> Vec<AccountUsage> {
    let mut rows = Vec::new();
    if let Some(row) = read_claude_account_usage(data_dir, "default") {
        rows.push(row);
    }
    for account in super::accounts::stored_oauth_accounts(data_dir) {
        if let Some(row) = read_claude_account_usage(data_dir, &account.id) {
            rows.push(row);
        }
    }
    rows
}

async fn cli_usage_row(data_dir: &Path) -> AccountUsage {
    if let Some(cached) = live::cached(data_dir) {
        return cached;
    }
    let mut usage = live::fetch(data_dir).await;
    if !usage.connected {
        if let Some(previous) = read_claude_account_usage(data_dir, "default").filter(|row| row.connected) {
            return previous;
        }
    }
    usage.account_id = Some("default".into());
    usage
}

/// `fetch` is the token to read when the stored snapshot is missing or old.
async fn claude_account_usage_row(
    data_dir: &Path,
    account_id: &str,
    (client, token, label): (&reqwest::Client, String, String),
    force: bool,
) -> AccountUsage {
    // A disconnected snapshot is not kept. The next poll should notice a login
    // that was missing a moment ago, instead of hiding it for the cache window.
    if let Some(cached) = read_claude_account_usage(data_dir, account_id)
        .filter(|row| !force && row.connected && usage_cached_recently(row))
    {
        return cached;
    }
    let (mut usage, status) = usage_from_token(client, &token, label).await;
    if matches!(status, OauthGet::Unauthorized) {
        usage.connected = false;
    }
    if !usage.connected {
        if let Some(previous) = read_claude_account_usage(data_dir, account_id) {
            if previous.connected {
                return previous;
            }
        }
    }
    usage.account_id = Some(account_id.to_string());
    store_claude_account_usage(data_dir, account_id, &usage);
    usage
}

#[tauri::command(rename = "claude_accounts_usage", rename_all = "snake_case")]
pub async fn claude_accounts_usage() -> Result<Vec<AccountUsage>, String> {
    Ok(all_claude_account_usage().await)
}

#[tauri::command(rename = "claude_accounts_usage_cached", rename_all = "snake_case")]
pub async fn claude_accounts_usage_cached(
    state: tauri::State<'_, crate::state::AppState>,
) -> crate::error::Result<Vec<AccountUsage>> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || Ok(cached_claude_accounts_usage(&data_dir))).await
}

/// `include_active` tries the OAuth account marked in use before the CLI login.
/// The usage page asks for the CLI on its own, then each saved account.
async fn read_account_usage(include_active: bool) -> AccountUsage {
    let Some(home) = home_dir() else {
        return empty_usage(false, "Claude");
    };
    let _ = read_cli_access_token_fresh(&home).await;
    let email = read_claude_account(&home).and_then(|(_, email)| email);
    let label = email
        .or_else(|| cli_account_email(&home))
        .unwrap_or_else(|| "Claude".into());
    // The account marked in use is tried first, including an API key.
    // An API key has no session window; the call reports that instead of a sign-out.
    let active = if include_active {
        super::accounts::active_claude_account(&crate::state::app_data_dir())
    } else {
        None
    };
    let mut tokens = claude_usage_tokens(&home);
    if let Some(account) = &active {
        if !tokens.iter().any(|token| token == &account.token) {
            tokens.insert(0, account.token.clone());
        }
    }
    if tokens.is_empty() {
        return empty_usage(false, label);
    }
    let client = oauth_client();
    let mut saw_auth_failure = false;
    let mut last_connected: Option<AccountUsage> = None;
    let mut api_login: Option<AccountUsage> = None;
    for token in tokens.iter() {
        let row_label = active
            .as_ref()
            .filter(|account| account.token == *token)
            .map(|account| account.label.clone())
            .unwrap_or_else(|| label.clone());
        let (usage, status) = usage_from_token(&client, token, row_label).await;
        match status {
            OauthGet::Unauthorized => saw_auth_failure = true,
            OauthGet::Failed => last_connected = Some(usage),
            OauthGet::ApiOrg => {
                let mut usage = usage;
                usage.credit_status.get_or_insert_with(|| "api".into());
                api_login.get_or_insert(usage);
            }
            // An API key answers as connected with no session window. Keep
            // looking: the CLI Pro login may be the next token.
            OauthGet::Ok(_)
                if usage.windows.is_empty() && usage.credit_status.as_deref() == Some("api") =>
            {
                api_login.get_or_insert(usage);
            }
            OauthGet::Ok(_) => return usage,
        }
    }
    if saw_auth_failure {
        if let Some(fresh) = read_cli_access_token_fresh(&home).await {
            if !tokens.iter().any(|token| token == &fresh) {
                tokens.push(fresh.clone());
                let (usage, status) = usage_from_token(&client, &fresh, label.clone()).await;
                if !matches!(status, OauthGet::Unauthorized) {
                    return usage;
                }
            }
        }
    }
    if let Some(usage) = last_connected {
        return usage;
    }
    if let Some(usage) = api_login {
        return usage;
    }
    // Every candidate token was rejected. That is a real sign-out, not a blip.
    if saw_auth_failure {
        return empty_usage(false, label);
    }
    empty_usage(false, label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_api_organization_is_not_a_failed_login() {
        assert!(api_org_usage(
            r#"{"type":"error","error":{"message":"Usage limits are not applicable to API organizations"}}"#
        ));
        assert!(!api_org_usage(r#"{"five_hour":{"utilization":1}}"#));
    }

    #[test]
    fn a_recent_snapshot_is_reused_and_an_old_one_is_not() {
        let mut usage = empty_usage(true, "Claude");
        usage.fetched_at =
            Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
        assert!(usage_cached_recently(&usage));
        usage.fetched_at = Some(
            (chrono::Utc::now() - chrono::Duration::minutes(USAGE_CACHE_MINUTES + 1))
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        );
        assert!(!usage_cached_recently(&usage));
        usage.fetched_at = None;
        assert!(!usage_cached_recently(&usage));
    }

    #[test]
    fn account_usage_reads_session_windows() {
        let body = r#"{
            "five_hour": {"utilization": 42.5, "resets_at": "2026-07-20T18:00:00Z"},
            "seven_day": {"utilization": 11, "resets_at": "2026-07-26T00:00:00Z"}
        }"#;
        let windows = parse_account_usage(body);
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].id, "five_hour");
        assert_eq!(windows[0].label, "5h");
        assert!((windows[0].used_percent - 42.5).abs() < 0.01);
        assert_eq!(
            windows[0].resets_at.as_deref(),
            Some("2026-07-20T18:00:00Z")
        );
        assert_eq!(windows[1].label, "7d");
        assert!((windows[1].used_percent - 11.0).abs() < 0.01);
        assert!(parse_account_usage("nope").is_empty());
        assert!(parse_account_usage(r#"{"five_hour":{"utilization":-1}}"#).is_empty());
        let nested = r#"{"rate_limits":{"five_hour":{"used_percentage":18,"resets_at":1780000000},"seven_day":null},"extra_usage":{"is_enabled":true,"utilization":64,"currency":"USD"}}"#;
        let windows = parse_account_usage(nested);
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].label, "5h");
        assert!((windows[0].used_percent - 18.0).abs() < 0.01);
        assert_eq!(windows[0].resets_at.as_deref(), Some("1780000000000"));
        assert_eq!(windows.iter().filter(|row| row.id == "extra").count(), 1);
        assert!(
            (windows
                .iter()
                .find(|row| row.id == "extra")
                .unwrap()
                .used_percent
                - 64.0)
                .abs()
                < 0.01
        );
        let limits = r#"{"limits":[{"kind":"session","percent":7,"resets_at":"2026-07-20T18:00:00Z"},{"kind":"weekly_scoped","percent":3,"resets_at":"2026-07-26T00:00:00Z","scope":{"model":{"display_name":"Opus"}}}]}"#;
        let rows = parse_account_usage(limits);
        assert_eq!(
            rows.iter()
                .map(|row| row.label.as_str())
                .collect::<Vec<_>>(),
            ["5h", "Opus"]
        );
        assert_eq!(
            parse_prepaid_balance(r#"{"amount":1250,"currency":"USD"}"#),
            Some((1250, "USD".into()))
        );
        assert_eq!(parse_prepaid_balance(r#"{"currency":"USD"}"#), None);
        let account = r#"{"memberships":[{"organization":{"uuid":"chat-org","capabilities":["chat"],"free_credits_status":null}},{"organization":{"uuid":"api-org","billing_type":"prepaid","capabilities":["api"],"free_credits_status":"available"}}]}"#;
        assert_eq!(
            parse_api_org(account),
            Some(("api-org".into(), Some("available".into())))
        );
        assert_eq!(parse_api_org(r#"{"memberships":[]}"#), None);
    }
}
