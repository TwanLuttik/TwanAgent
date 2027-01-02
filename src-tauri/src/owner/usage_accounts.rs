//! Plan limits as the desktop's usage view shows them. Follows `parseAccountUsage`
//! in src/lib/account-usage.ts and `accountFromUsage`, `forecastWindows` and
//! `windowLabel` in src/lib/account-forecast.ts.

use serde::Deserialize;
use twanagent_service::mobile::usage::{parse_time, provider_name, Account, Scope, Window, DAY, HOUR};

const SESSION: i64 = 36 * HOUR;
const WEEK: i64 = 7 * DAY;

/// The snapshot every provider stores.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Reading {
    pub connected: bool,
    pub label: String,
    pub windows: Vec<RawWindow>,
    pub balance_cents: Option<i64>,
    pub balance_currency: Option<String>,
    pub credit_status: Option<String>,
    pub fetched_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct RawWindow {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
}

impl Reading {
    pub fn of(value: &impl serde::Serialize) -> Option<Self> {
        serde_json::from_value(serde_json::to_value(value).ok()?).ok()
    }

    pub fn taken(&self) -> Option<i64> {
        self.fetched_at.as_deref().and_then(parse_time)
    }

    /// Providers answer a failed call with a connected reading that holds nothing.
    pub fn empty(&self) -> bool {
        self.windows.is_empty() && self.balance_cents.is_none() && self.credit_status.is_none()
    }
}

/// An ISO stamp, or unix seconds or milliseconds.
fn reset_ms(text: &str) -> Option<i64> {
    let t = text.trim();
    if (10..=13).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit()) {
        let n: i64 = t.parse().ok()?;
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    parse_time(t)
}

fn scoped(id: &str) -> bool {
    id.starts_with("seven_day_") || id.starts_with("weekly_scoped")
}

/// `<number>h`, with optional space before the h.
fn hours(text: &str) -> Option<f64> {
    let n = text.strip_suffix('h')?.trim_end();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let ok = match n.split_once('.') {
        Some((a, b)) => digits(a) && digits(b),
        None => digits(n),
    };
    ok.then(|| n.parse().ok()).flatten()
}

fn span(label: &str, resets: Option<i64>, now: i64) -> Option<i64> {
    let text = label.trim().to_lowercase();
    if let Some(h) = hours(&text) {
        return Some((h * HOUR as f64).round() as i64);
    }
    if text == "week" || text == "7d" || text.ends_with(" week") {
        return Some(WEEK);
    }
    if text == "day" || text == "24h" || text.ends_with(" day") {
        return Some(DAY);
    }
    resets.filter(|r| *r > now).map(|r| r - now)
}

fn short(w: &Window) -> String {
    let text = w.label.trim();
    let low = text.to_lowercase();
    if low.contains("5h") {
        "5h".into()
    } else if low.contains("week") || low == "7d" {
        "Week".into()
    } else if w.id == "extra" {
        "Extra usage".into()
    } else if scoped(&w.id) {
        format!("{text} week")
    } else {
        text.into()
    }
}

fn shown(provider: &str, mut rows: Vec<Window>, now: i64) -> Vec<Window> {
    let rank = |w: &Window| w.window_ms.unwrap_or(i64::MAX);
    if provider == "anthropic" {
        for w in &mut rows {
            // A window that has reset since the last reading starts over empty.
            if w.resets_at.is_some_and(|r| r <= now) {
                w.used_percent = 0.0;
                w.resets_at = None;
            }
        }
        rows.sort_by_key(|w| if w.id == "extra" { i64::MAX } else { rank(w) });
        return rows;
    }
    let live: Vec<Window> = rows.iter().filter(|w| w.resets_at.is_none_or(|r| r > now)).cloned().collect();
    let pool = if live.is_empty() { rows } else { live };
    let session = |w: &Window| w.window_ms.is_some_and(|s| s <= SESSION);
    if provider != "minimax" {
        let first = pool.iter().find(|w| session(w)).or_else(|| pool.iter().min_by_key(|w| w.resets_at.unwrap_or(i64::MAX)));
        return first.cloned().into_iter().collect();
    }
    let mut picked: Vec<Window> = pool.iter().filter(|w| w.window_ms.is_some()).cloned().collect();
    if picked.is_empty() {
        picked = pool;
    }
    picked.sort_by_key(rank);
    picked
}

fn windows(provider: &str, raw: &[RawWindow], now: i64, scope: &Scope) -> Vec<Window> {
    let rows = raw
        .iter()
        .filter(|w| w.used_percent.is_finite() && w.used_percent >= 0.0 && !w.id.trim().is_empty() && !w.label.trim().is_empty())
        .map(|w| {
            let (id, label) = (w.id.trim().to_string(), w.label.trim().to_string());
            let used = w.used_percent.min(100.0);
            let resets_at = w.resets_at.as_deref().and_then(reset_ms);
            Window {
                // MiniMax reports what is left.
                used_percent: if provider == "minimax" { 100.0 - used } else { used },
                window_ms: if scoped(&id) { Some(WEEK) } else { span(&label, resets_at, now) },
                id,
                label,
                resets_at,
            }
        })
        .collect();
    let mut rows = shown(provider, rows, now);
    let labels: Vec<String> = rows.iter().map(short).collect();
    let mut seen: Vec<String> = Vec::new();
    for (w, label) in rows.iter_mut().zip(&labels) {
        // Several models' windows would otherwise all read "5h".
        let clash = labels.iter().filter(|l| *l == label).count() > 1;
        w.label = scope.cleaner.line(if clash { &w.label } else { label }, 60);
        let base = scope.cleaner.line(&w.id, 80);
        let mut id = base.clone();
        let mut n = 1;
        while seen.contains(&id) {
            n += 1;
            id = format!("{base}-{n}");
        }
        seen.push(id.clone());
        w.id = id;
    }
    rows
}

/// `login` is empty for a provider's only account.
pub fn account(provider: &str, login: &str, r: &Reading, now: i64, scope: &Scope) -> Account {
    let name = provider_name(provider);
    let label = scope.cleaner.line(&r.label, 80);
    // The desktop hides these too.
    let generic = label.is_empty() || ["GPT", "Grok", "Claude", "MiniMax", "OpenAI", "DeepSeek"].contains(&label.as_str());
    let mut out = Account {
        id: scope.opaque("acct", &format!("{provider}:{login}")),
        provider: provider.into(),
        name: name.into(),
        detail: (!generic).then_some(label),
        connected: r.connected,
        ..Default::default()
    };
    if r.connected {
        out.windows = windows(provider, &r.windows, now, scope);
        out.balance_cents = r.balance_cents.filter(|c| *c >= 0);
        out.balance_currency = r.balance_currency.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(|c| scope.cleaner.line(c, 8));
        out.credit_status = r.credit_status.clone().filter(|c| matches!(c.as_str(), "available" | "exhausted" | "api"));
        out.fetched_at = r.taken();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    fn w(id: &str, label: &str, used: f64, in_hours: Option<i64>) -> RawWindow {
        RawWindow { id: id.into(), label: label.into(), used_percent: used, resets_at: in_hours.map(|h| (NOW + h * HOUR).to_string()) }
    }

    fn view(provider: &str, windows: Vec<RawWindow>) -> Vec<(String, f64, Option<i64>, Option<i64>)> {
        let r = Reading { connected: true, windows, ..Default::default() };
        account(provider, "", &r, NOW, &Scope::default()).windows.into_iter().map(|w| (w.label, w.used_percent, w.resets_at, w.window_ms)).collect()
    }

    #[test]
    fn claude_windows_are_ordered_and_reset() {
        let got = view("anthropic", vec![w("extra", "Extra", 5.0, Some(2)), w("seven_day", "7d", 40.0, Some(50)), w("seven_day_opus", "Opus", 60.0, Some(50)), w("five_hour", "5h", 90.0, Some(-1)), w("bad", "x", -1.0, None)]);
        assert_eq!(
            got,
            [
                ("5h".into(), 0.0, None, Some(5 * HOUR)),
                ("Week".into(), 40.0, Some(NOW + 50 * HOUR), Some(WEEK)),
                ("Opus week".into(), 60.0, Some(NOW + 50 * HOUR), Some(WEEK)),
                ("Extra usage".into(), 5.0, Some(NOW + 2 * HOUR), Some(2 * HOUR)),
            ]
        );
        let r = Reading { connected: true, windows: vec![w("weekly_scoped", "Opus", 1.0, None), w("weekly_scoped", "Sonnet", 1.0, None)], ..Default::default() };
        assert_eq!(account("anthropic", "", &r, NOW, &Scope::default()).windows[1].id, "weekly_scoped-2");
    }

    #[test]
    fn minimax_is_flipped_and_others_show_one_window() {
        let got = view("minimax", vec![w("g:week", "Week", 80.0, Some(50)), w("g:current", "5h", 75.0, Some(3))]);
        assert_eq!(got.iter().map(|g| (g.0.as_str(), g.1)).collect::<Vec<_>>(), [("5h", 25.0), ("Week", 20.0)]);
        let got = view("minimax", vec![w("a:current", "A 5h", 80.0, Some(2)), w("b:current", "B 5h", 75.0, Some(3))]);
        assert_eq!(got[0].0, "A 5h");
        let got = view("openai", vec![w("month", "Month", 10.0, Some(200)), w("tokens", "Tokens", 30.0, Some(1))]);
        assert_eq!(got, [("Tokens".into(), 30.0, Some(NOW + HOUR), Some(HOUR))]);
        let got = view("xai", vec![w("credits", "Week", 140.0, Some(-5))]);
        assert_eq!(got, [("Week".into(), 100.0, Some(NOW - 5 * HOUR), Some(WEEK))]);
        assert_eq!(reset_ms("1800000000"), Some(NOW));
        assert_eq!(span("1.5 h", None, NOW), Some(90 * 60_000));
    }

    #[test]
    fn accounts_hide_internal_ids() {
        let r = Reading { connected: true, label: "dev@example.com".into(), balance_cents: Some(500), balance_currency: Some("USD".into()), credit_status: Some("odd".into()), fetched_at: Some("2027-01-15T08:00:00Z".into()), ..Default::default() };
        let a = account("anthropic", "internal-id", &r, NOW, &Scope::default());
        assert_eq!((a.name.as_str(), a.detail.as_deref(), a.balance_cents, a.fetched_at), ("Claude", Some("dev@example.com"), Some(500), Some(NOW)));
        assert!(a.credit_status.is_none() && !a.id.contains("internal"));
        assert_eq!(a.id, account("anthropic", "internal-id", &Reading::default(), NOW, &Scope::default()).id);
        let off = account("openai", "", &Reading { connected: false, label: "GPT".into(), ..r }, NOW, &Scope::default());
        assert_eq!(serde_json::to_value(&off).unwrap(), serde_json::json!({"id": off.id, "provider": "openai", "name": "OpenAI", "connected": false, "windows": []}));
    }
}
