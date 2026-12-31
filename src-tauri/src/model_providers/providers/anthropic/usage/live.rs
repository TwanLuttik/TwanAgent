//! Plan limits that Claude Code reports while it runs a chat.

use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use super::{
    cached_account_usage, empty_usage, read_account_usage, read_claude_account_usage,
    store_account_usage, store_claude_account_usage, usage_cached_recently, AccountUsage,
    AccountUsageWindow,
};

/// Tells the window that the stored limits changed.
const CHANGED: &str = "claude-limits-changed";
const CLI: &str = "default";
/// Both polls ask at the same moment. One answer serves them.
const SHARE: Duration = Duration::from_secs(10);
/// How soon stored limits may be asked for again. Just under the window's poll.
const AGAIN_SECS: i64 = 50;
/// The endpoint and the response headers can disagree on a reset by a moment.
const SAME_RESET_SECS: i64 = 120;

const WINDOWS: [(&str, &str); 4] = [
    ("five_hour", "5h"),
    ("seven_day", "7d"),
    ("seven_day_opus", "Opus"),
    ("seven_day_sonnet", "Sonnet"),
];

#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    windows: Vec<AccountUsageWindow>,
    /// Every window of the plan, not only the one closest to its limit.
    whole: bool,
}

fn window(id: &str, label: &str, value: &Value) -> Option<AccountUsageWindow> {
    let rejected = value["status"] == "rejected";
    // A fraction here, unlike the percent of the usage endpoint. It can pass 1.
    let used = match value["utilization"].as_f64() {
        Some(part) if part.is_finite() && part >= 0.0 => (part.min(1.0) * 1000.0).round() / 10.0,
        _ if rejected => 100.0,
        _ => return None,
    };
    let resets_at = value["resetsAt"]
        .as_f64()
        .filter(|secs| *secs > 1e9)
        .and_then(|secs| DateTime::from_timestamp(secs as i64, 0))
        .map(|at| at.to_rfc3339());
    Some(AccountUsageWindow { id: id.into(), label: label.into(), used_percent: used, resets_at })
}

/// The limits in one line of Claude Code's output.
pub fn read(line: &Value) -> Option<Reading> {
    if line["type"] != "rate_limit_event" {
        return None;
    }
    let info = &line["rate_limit_info"];
    let windows: Vec<_> = WINDOWS
        .iter()
        .filter_map(|(id, label)| window(id, label, &info["unifiedWindows"][*id]))
        .collect();
    if !windows.is_empty() {
        return Some(Reading { windows, whole: true });
    }
    // Older versions only describe the window closest to its limit.
    let (id, label) = WINDOWS.iter().find(|(id, _)| info["rateLimitType"] == *id)?;
    Some(Reading { windows: vec![window(id, label, info)?], whole: false })
}

impl Reading {
    pub fn whole(&self) -> bool {
        self.whole
    }
}

fn stamp(text: Option<&str>) -> Option<DateTime<Utc>> {
    let text = text?.trim();
    if let Ok(number) = text.parse::<i64>() {
        return DateTime::from_timestamp_millis(if number < 10_000_000_000 { number * 1000 } else { number });
    }
    DateTime::parse_from_rfc3339(text).ok().map(|at| at.with_timezone(&Utc))
}

fn reset_of(window: &AccountUsageWindow) -> Option<DateTime<Utc>> {
    stamp(window.resets_at.as_deref())
}

fn now_stamp() -> Option<String> {
    Some(Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true))
}

/// The `limits` list names the same two windows differently.
fn same_window(a: &AccountUsageWindow, b: &AccountUsageWindow) -> bool {
    a.id == b.id || a.label == b.label
}

fn merge(previous: Option<AccountUsage>, reading: &Reading, label: impl FnOnce() -> String) -> AccountUsage {
    let mut usage = match previous {
        Some(row) if row.connected && !row.windows.is_empty() => row,
        Some(row) if row.connected && !row.label.is_empty() && row.label != "Claude" => empty_usage(true, row.label),
        _ => empty_usage(true, label()),
    };
    for fresh in &reading.windows {
        match usage.windows.iter_mut().find(|row| same_window(row, fresh)) {
            Some(row) => {
                row.used_percent = fresh.used_percent;
                let same = matches!((reset_of(row), reset_of(fresh)), (Some(a), Some(b)) if (a - b).num_seconds().abs() <= SAME_RESET_SECS);
                if !same {
                    row.resets_at = fresh.resets_at.clone();
                }
            }
            None => {
                let rank = |row: &AccountUsageWindow| {
                    WINDOWS.iter().position(|(id, label)| row.id == *id || row.label == *label).unwrap_or(WINDOWS.len())
                };
                let at = usage.windows.iter().position(|row| rank(row) > rank(fresh)).unwrap_or(usage.windows.len());
                usage.windows.insert(at, fresh.clone());
            }
        }
    }
    if reading.whole {
        usage.fetched_at = now_stamp();
    }
    usage
}

/// True when a window has reset since this snapshot was taken.
fn reset_since(usage: &AccountUsage) -> bool {
    let Some(taken) = stamp(usage.fetched_at.as_deref()) else { return false };
    let now = Utc::now();
    usage.windows.iter().filter_map(reset_of).any(|reset| reset > taken && reset <= now)
}

#[derive(Default)]
struct State {
    /// The latest reading and when it came.
    reading: Option<(Instant, Reading)>,
    /// When a chat last used the plan without reporting all its limits.
    unreported: Option<DateTime<Utc>>,
}

static STATE: Mutex<State> = Mutex::new(State { reading: None, unreported: None });
static APP: OnceLock<AppHandle> = OnceLock::new();
static FETCH: tokio::sync::Mutex<Option<(Instant, AccountUsage)>> = tokio::sync::Mutex::const_new(None);

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|err| err.into_inner())
}

/// Where to announce changes. Without it, as in tests, nothing is recorded.
pub fn watch(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

/// The provider-wide snapshot describes the CLI login unless a saved account is in use.
pub(super) fn shared_is_cli(data_dir: &Path) -> bool {
    super::super::accounts::active_claude_account_id(data_dir).is_none()
}

fn store(data_dir: &Path, reading: &Reading, label: impl FnOnce() -> String) {
    let previous = read_claude_account_usage(data_dir, CLI);
    let mut usage = merge(previous, reading, label);
    usage.account_id = Some(CLI.into());
    store_claude_account_usage(data_dir, CLI, &usage);
    if shared_is_cli(data_dir) {
        let label = usage.label.clone();
        let taken = usage.fetched_at.clone();
        let mut shared = merge(cached_account_usage(data_dir).or(Some(usage)), reading, || label);
        // One reading, one time. A second stamp can land in the next second.
        if reading.whole {
            shared.fetched_at = taken;
        }
        store_account_usage(data_dir, &AccountUsage { account_id: None, ..shared });
    }
}

/// Save what Claude Code reported and tell the window.
pub fn record(reading: Reading, email: impl FnOnce() -> Option<String>) {
    let Some(app) = APP.get() else { return };
    let data_dir = crate::state::app_data_dir();
    if data_dir.as_os_str().is_empty() {
        return;
    }
    let mut state = state();
    store(&data_dir, &reading, || email().unwrap_or_else(|| "Claude".into()));
    if reading.whole {
        state.unreported = None;
    }
    state.reading = Some((Instant::now(), reading));
    drop(state);
    let _ = app.emit(CHANGED, ());
}

/// A chat used the plan and Claude Code did not say how much is left.
pub fn spent() {
    if APP.get().is_some() {
        state().unreported = Some(Utc::now());
    }
}

/// `polled` means the provider-wide poll asks for this same login every minute anyway.
fn reusable(usage: &AccountUsage, unreported: Option<DateTime<Utc>>, polled: bool) -> bool {
    if !usage.connected || !usage_cached_recently(usage) || reset_since(usage) {
        return false;
    }
    let Some(taken) = stamp(usage.fetched_at.as_deref()) else { return false };
    let behind = polled || unreported.is_some_and(|at| at > taken);
    !behind || (Utc::now() - taken).num_seconds() < AGAIN_SECS
}

pub(super) fn cached(data_dir: &Path) -> Option<AccountUsage> {
    let unreported = state().unreported;
    let polled = shared_is_cli(data_dir);
    read_claude_account_usage(data_dir, CLI).filter(|row| reusable(row, unreported, polled))
}

/// What to show after asking the endpoint. A failed or throttled answer keeps the
/// limits already known, and a reading that came in meanwhile wins.
fn settle(
    fetched: AccountUsage,
    previous: Option<AccountUsage>,
    newer: Option<&Reading>,
    live: Option<&Reading>,
) -> AccountUsage {
    let previous = previous.filter(|row| row.connected && !row.windows.is_empty());
    let label = fetched.label.clone();
    let mut usage = if !fetched.windows.is_empty() {
        fetched
    } else if let Some(previous) = previous.filter(|row| {
        let credits = fetched.balance_cents.is_some() || fetched.credit_status.is_some();
        // Another login on this computer starts over.
        let other = row.label.contains('@') && label.contains('@') && row.label != label;
        !credits && !other && (fetched.connected || live.is_some())
    }) {
        previous
    } else if let Some(live) = live.filter(|_| fetched.balance_cents.is_none() && fetched.credit_status.is_none()) {
        merge(None, live, || label.clone())
    } else {
        return fetched;
    };
    if let Some(newer) = newer {
        usage = merge(Some(usage), newer, || label);
    }
    usage.account_id = None;
    usage
}

/// The CLI login's limits, shared by every poll and stored for the limits view.
pub(super) async fn fetch(data_dir: &Path) -> AccountUsage {
    let mut last = FETCH.lock().await;
    if let Some((at, usage)) = last.as_ref() {
        if at.elapsed() < SHARE {
            let newer = state().reading.clone().filter(|(seen, _)| seen >= at).map(|(_, reading)| reading);
            return match newer {
                Some(reading) => merge(Some(usage.clone()), &reading, || usage.label.clone()),
                None => usage.clone(),
            };
        }
    }
    let started = Instant::now();
    let fetched = read_account_usage(false).await;
    let state = state();
    let live = state.reading.as_ref().map(|(_, reading)| reading);
    let newer = state.reading.as_ref().filter(|(at, _)| *at >= started).map(|(_, reading)| reading);
    let usage = settle(fetched, read_claude_account_usage(data_dir, CLI), newer, live);
    store_claude_account_usage(data_dir, CLI, &AccountUsage { account_id: Some(CLI.into()), ..usage.clone() });
    drop(state);
    *last = Some((Instant::now(), usage.clone()));
    usage
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn secs(hours: i64) -> i64 {
        (Utc::now() + chrono::Duration::hours(hours)).timestamp()
    }

    fn event(info: Value) -> Value {
        json!({ "type": "rate_limit_event", "rate_limit_info": info })
    }

    fn full(session: f64, week: f64) -> Reading {
        read(&event(json!({
            "status": "allowed", "resetsAt": secs(3), "rateLimitType": "five_hour",
            "unifiedWindows": {
                "five_hour": { "utilization": session, "resetsAt": secs(3), "status": "allowed" },
                "seven_day": { "utilization": week, "resetsAt": secs(50), "status": "allowed" },
                "seven_day_overage_included": { "utilization": 0.5, "resetsAt": secs(50) },
            },
        })))
        .unwrap()
    }

    fn row(id: &str, label: &str, used: f64, hours: i64) -> AccountUsageWindow {
        AccountUsageWindow {
            id: id.into(),
            label: label.into(),
            used_percent: used,
            resets_at: Some((Utc::now() + chrono::Duration::hours(hours)).to_rfc3339()),
        }
    }

    fn known(windows: Vec<AccountUsageWindow>) -> AccountUsage {
        AccountUsage { windows, ..empty_usage(true, "ada@example.com") }
    }

    fn used(usage: &AccountUsage) -> Vec<f64> {
        usage.windows.iter().map(|row| row.used_percent).collect()
    }

    #[test]
    fn fractions_become_percents() {
        let reading = full(0.29, 1.2);
        assert!(reading.whole());
        assert_eq!(reading.windows.len(), 2);
        assert_eq!(reading.windows[0].used_percent, 29.0);
        assert_eq!(reading.windows[1].used_percent, 100.0);
        assert!(reset_of(&reading.windows[0]).unwrap() > Utc::now());
    }

    #[test]
    fn older_events_describe_one_window() {
        let reading = read(&event(json!({ "status": "allowed_warning", "rateLimitType": "seven_day", "utilization": 0.8, "resetsAt": secs(9) }))).unwrap();
        assert!(!reading.whole());
        assert_eq!(reading.windows[0].label, "7d");
        let hit = read(&event(json!({ "status": "rejected", "rateLimitType": "five_hour", "resetsAt": secs(1) }))).unwrap();
        assert_eq!(hit.windows[0].used_percent, 100.0);
        assert_eq!(read(&event(json!({ "status": "allowed", "rateLimitType": "five_hour" }))), None);
        assert_eq!(read(&event(json!({ "status": "rejected", "rateLimitType": "overage" }))), None);
        assert_eq!(read(&json!({ "type": "result" })), None);
    }

    #[test]
    fn a_reading_updates_known_windows_and_keeps_the_rest() {
        let before = known(vec![row("session", "5h", 10.0, 3), row("extra", "Extra", 5.0, 400)]);
        let after = merge(Some(before.clone()), &full(0.4, 0.2), || "Claude".into());
        assert_eq!(after.label, "ada@example.com");
        assert_eq!(after.windows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["session", "seven_day", "extra"]);
        assert_eq!(used(&after), [40.0, 20.0, 5.0]);
        assert_eq!(after.windows[0].resets_at, before.windows[0].resets_at);

        let moved = merge(Some(known(vec![row("five_hour", "5h", 90.0, -1)])), &full(0.1, 0.2), String::new);
        assert!(reset_of(&moved.windows[0]).unwrap() > Utc::now());
    }

    #[test]
    fn a_reading_is_stored_for_both_views() {
        let dir = tempfile::tempdir().unwrap();
        store(dir.path(), &full(0.5, 0.25), || "ada@example.com".into());
        let own = read_claude_account_usage(dir.path(), CLI).unwrap();
        assert_eq!(own.account_id.as_deref(), Some(CLI));
        assert_eq!(used(&own), [50.0, 25.0]);
        let shared = cached_account_usage(dir.path()).unwrap();
        assert_eq!(shared, AccountUsage { account_id: None, ..own });

        // An older shared copy takes the time of the new reading too.
        let stale = Some("2020-01-01T00:00:00Z".to_string());
        store_account_usage(dir.path(), &AccountUsage { fetched_at: stale.clone(), ..shared });
        store(dir.path(), &full(0.6, 0.3), String::new);
        let own = read_claude_account_usage(dir.path(), CLI).unwrap();
        let shared = cached_account_usage(dir.path()).unwrap();
        assert_ne!(shared.fetched_at, stale);
        assert_eq!(shared.fetched_at, own.fetched_at);
    }

    #[test]
    fn a_failed_answer_keeps_known_limits() {
        let before = known(vec![row("five_hour", "5h", 30.0, 3)]);
        let throttled = settle(empty_usage(true, "ada@example.com"), Some(before.clone()), None, None);
        assert_eq!(throttled, before);
        let unread = settle(empty_usage(false, "Claude"), None, None, Some(&full(0.3, 0.1)));
        assert!(unread.connected);
        assert_eq!(used(&unread), [30.0, 10.0]);

        let other = settle(empty_usage(true, "bob@example.com"), Some(before.clone()), None, None);
        assert!(other.windows.is_empty());
        let api = AccountUsage { credit_status: Some("api".into()), ..empty_usage(true, "Claude") };
        assert_eq!(settle(api.clone(), Some(before.clone()), None, None), api);
        assert!(!settle(empty_usage(false, "Claude"), Some(before), None, None).connected);
    }

    #[test]
    fn a_reading_during_a_fetch_wins() {
        let fetched = known(vec![row("five_hour", "5h", 30.0, 3), row("seven_day", "7d", 10.0, 50)]);
        assert_eq!(used(&settle(fetched, None, Some(&full(0.35, 0.11)), None)), [35.0, 11.0]);
    }

    #[test]
    fn stored_limits_age_after_a_reset_or_a_silent_chat() {
        let ago = |s: i64| Some((Utc::now() - chrono::Duration::seconds(s)).to_rfc3339());
        let mut usage = known(vec![row("five_hour", "5h", 30.0, 3)]);
        usage.fetched_at = ago(120);
        assert!(reusable(&usage, None, false));
        assert!(!reusable(&usage, Some(Utc::now()), false));
        assert!(!reusable(&usage, None, true));
        usage.fetched_at = ago(20);
        assert!(reusable(&usage, Some(Utc::now()), true));
        usage.fetched_at = ago(120);
        usage.windows[0].resets_at = ago(60);
        assert!(!reusable(&usage, None, false));
    }
}
