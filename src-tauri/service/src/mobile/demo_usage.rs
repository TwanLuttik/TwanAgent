//! Seeded usage for the demo gateway.

use super::gateway::now_ms;
use super::proto::RpcResult;
use super::usage::{self, Account, Accounts, History, Row, Scope, Usage, Window, DAY, HOUR};

pub(crate) struct DemoUsage {
    born: i64,
    rows: Vec<Row>,
}

const MIN: i64 = 60_000;

fn window(id: &str, label: &str, used: f64, span: i64, resets: Option<i64>) -> Window {
    Window { id: id.into(), label: label.into(), used_percent: used, resets_at: resets, window_ms: Some(span) }
}

fn account(id: &str, provider: &str, detail: Option<&str>, at: i64, windows: Vec<Window>) -> Account {
    Account { id: id.into(), provider: provider.into(), name: usage::provider_name(provider).into(), detail: detail.map(Into::into), connected: true, windows, fetched_at: Some(at), ..Default::default() }
}

/// Ninety days of chats, busier on weekdays and in working hours.
fn rows(now: i64) -> Vec<Row> {
    let mut seed = 20_260_615u64;
    let mut roll = move |n: u64| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % n
    };
    let models = ["grok-4.7", "grok-4.7", "grok-4.7", "grok-4.5", "claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "MiniMax-M3", "gpt-6.1-sol"];
    let projects = ["storefront", "storefront", "storefront", "website", "website", "api", "release", "docs-site"];
    let mut out = Vec::new();
    for day in 0..90i64 {
        let weekday = (now / DAY - day + 4).rem_euclid(7);
        let chats = if weekday == 0 || weekday == 6 { roll(3) } else { 3 + roll(6) };
        let chats = if day == 0 { chats.max(7) } else { chats };
        for chat in 0..chats {
            let model = models[roll(models.len() as u64) as usize];
            let project = projects[roll(projects.len() as u64) as usize];
            let mut at = now - day * DAY - (10 + roll(if day == 0 { 1300 } else { 1400 }) as i64) * MIN - 40 * MIN;
            let mut prompt = 18_000 + roll(30_000);
            let mut completion = 400 + roll(2500);
            for round in 0..4 + roll(10) {
                out.push(Row {
                    id: out.len() as i64 + 1,
                    at,
                    path: format!("demo/{project}"),
                    project: project.into(),
                    chat: format!("{day}-{chat}"),
                    model: model.into(),
                    prompt,
                    completion,
                    total: prompt + completion,
                    cached: prompt * if round == 0 { 30 } else { 85 } / 100,
                    duration_ms: Some(4_000 + roll(40_000) as i64),
                    server: project == "release",
                });
                at += 30_000 + roll(120_000) as i64;
                prompt += completion + 1500 + roll(9000);
                completion = 300 + roll(3000);
            }
        }
    }
    out
}

impl DemoUsage {
    pub fn new() -> Self {
        let born = now_ms();
        Self { born, rows: rows(born) }
    }
}

impl Usage for DemoUsage {
    fn accounts(&self, refresh: bool) -> RpcResult<Accounts> {
        let at = if refresh { now_ms() } else { self.born };
        let t = self.born;
        let week = 7 * DAY;
        Ok(Accounts {
            fetched_at: at,
            accounts: vec![
                account("acct_demo_grok", "xai", Some("SuperGrok"), at, vec![window("credits", "Week", 46.0, week, Some(t + 3 * DAY + 5 * HOUR))]),
                account(
                    "acct_demo_claude",
                    "anthropic",
                    Some("dev@example.com"),
                    at,
                    vec![
                        window("five_hour", "5h", 72.0, 5 * HOUR, Some(t + 2 * HOUR + 40 * MIN)),
                        window("seven_day", "Week", 58.0, week, Some(t + 2 * DAY + 9 * HOUR)),
                        window("seven_day_opus", "Opus week", 81.0, week, Some(t + 2 * DAY + 9 * HOUR)),
                        Window { id: "extra".into(), label: "Extra usage".into(), used_percent: 12.0, ..Default::default() },
                    ],
                ),
                Account { connected: false, fetched_at: None, ..account("acct_demo_side", "anthropic", Some("Side project"), at, vec![]) },
                account("acct_demo_minimax", "minimax", None, at, vec![window("general:current", "5h", 18.0, 5 * HOUR, Some(t + 95 * MIN)), window("general:week", "Week", 27.0, week, Some(t + 4 * DAY))]),
                Account { balance_cents: Some(1842), balance_currency: Some("USD".into()), ..account("acct_demo_openai", "openai", None, at, vec![]) },
            ],
        })
    }

    fn history(&self, _refresh: bool, offset: i32) -> RpcResult<History> {
        Ok(usage::history(&self.rows, now_ms(), offset, &Scope::default()))
    }
}
