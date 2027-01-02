//! Read-only usage for phones: plan limits and token history.
//! The history follows `buildUsageReport` in src/lib/usage-report.ts and `usageMix`
//! in src/lib/usage.ts. Prices and model names come from src/lib/model-rates.json.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::clean::{base_name, Cleaner};
use super::crypto;
use super::proto::RpcResult;

pub const HOUR: i64 = 3_600_000;
pub const DAY: i64 = 24 * HOUR;
const MAX_PROJECTS: usize = 30;
const MAX_MODELS: usize = 60;

/// The desktop's usage. Calls block, and run beside a connection's other requests.
pub trait Usage: Send + Sync + 'static {
    fn accounts(&self, refresh: bool) -> RpcResult<Accounts>;
    /// `offset` is minutes east of UTC.
    fn history(&self, refresh: bool, offset: i32) -> RpcResult<History>;
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Accounts {
    pub fetched_at: i64,
    pub accounts: Vec<Account>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub provider: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub connected: bool,
    pub windows: Vec<Window>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance_cents: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance_currency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Window {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct History {
    pub generated_at: i64,
    pub reports: Vec<Report>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub range: String,
    pub tokens: u64,
    pub usd: f64,
    pub buckets: Vec<Bucket>,
    pub providers: Vec<ProviderGroup>,
    pub projects: Vec<Group>,
    pub mix: Mix,
    pub unpriced_tokens: u64,
    pub chats: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_turn_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Amount {
    pub tokens: u64,
    pub usd: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Bucket {
    pub at: i64,
    pub tokens: u64,
    pub usd: f64,
    pub by_provider: BTreeMap<String, Amount>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub tokens: u64,
    pub usd: f64,
    pub server_tokens: u64,
    pub priced: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ProviderGroup {
    #[serde(flatten)]
    pub group: Group,
    pub models: Vec<Group>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Mix {
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    pub saved_usd: f64,
}

/// One recorded model request. Stays on the host.
#[derive(Debug, Clone, Default)]
pub struct Row {
    pub id: i64,
    pub at: i64,
    pub path: String,
    pub project: String,
    pub chat: String,
    pub model: String,
    pub prompt: u64,
    pub completion: u64,
    pub total: u64,
    pub cached: u64,
    pub duration_ms: Option<i64>,
    pub server: bool,
}

/// A model the user added to a provider.
#[derive(Debug, Clone, Default)]
pub struct Custom {
    pub id: String,
    pub provider: String,
    pub name: String,
}

/// How names and ids are prepared for the phone.
#[derive(Clone, Default)]
pub struct Scope {
    pub custom: Vec<Custom>,
    /// Mixed into opaque ids.
    pub salt: Vec<u8>,
    pub cleaner: Cleaner,
}

impl Scope {
    /// A stable id that doesn't reveal `key`.
    pub fn opaque(&self, kind: &str, key: &str) -> String {
        let hash = crypto::sha256(&[b"twanagent-usage:", &self.salt, kind.as_bytes(), b":", key.as_bytes()]);
        format!("{kind}_{}", crypto::hex(&hash[..8]))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rate {
    input: f64,
    output: f64,
    cached_input: Option<f64>,
    long_context_from: Option<u64>,
    long_input: Option<f64>,
    long_output: Option<f64>,
    long_cached_input: Option<f64>,
}

#[derive(Deserialize)]
struct Table {
    rates: HashMap<String, Rate>,
    names: HashMap<String, String>,
}

fn table() -> &'static Table {
    static TABLE: OnceLock<Table> = OnceLock::new();
    TABLE.get_or_init(|| serde_json::from_str(include_str!("../../../../src/lib/model-rates.json")).expect("model rates"))
}

struct Price {
    input: f64,
    cached: f64,
    output: f64,
}

impl Rate {
    fn at(&self, prompt: u64) -> Price {
        if self.long_context_from.is_some_and(|from| prompt >= from) {
            Price {
                input: self.long_input.unwrap_or(self.input),
                cached: self.long_cached_input.or(self.cached_input).or(self.long_input).unwrap_or(self.input),
                output: self.long_output.unwrap_or(self.output),
            }
        } else {
            Price { input: self.input, cached: self.cached_input.unwrap_or(self.input), output: self.output }
        }
    }
}

fn rate(model: &str) -> Option<&'static Rate> {
    let rates = &table().rates;
    let id = model.trim().to_lowercase();
    if id.is_empty() {
        return None;
    }
    if let Some(r) = rates.get(&id) {
        return Some(r);
    }
    let mut family = id.strip_suffix("-latest").unwrap_or(&id);
    if let Some((head, tail)) = family.rsplit_once('-') {
        if (4..=8).contains(&tail.len()) && tail.bytes().all(|b| b.is_ascii_digit()) {
            family = head;
        }
    }
    if family != id {
        if let Some(r) = rates.get(family) {
            return Some(r);
        }
    }
    rates
        .iter()
        .filter(|(k, _)| family.strip_prefix(k.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('-')))
        .max_by_key(|(k, _)| k.len())
        .map(|(_, r)| r)
}

const PROVIDERS: [(&str, &str); 6] = [("xai", "Grok"), ("anthropic", "Claude"), ("minimax", "MiniMax"), ("openai", "OpenAI"), ("deepseek", "DeepSeek"), ("other", "Other")];

/// The name the desktop shows for a provider.
pub fn provider_name(provider: &str) -> &'static str {
    PROVIDERS.iter().find(|p| p.0 == provider).map_or("Other", |p| p.1)
}

fn by_prefix(id: &str) -> Option<&'static str> {
    let owns = |prefix: &str, underscore: bool| {
        id.strip_prefix(prefix).is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || (underscore && b == b'_')))
    };
    [("MiniMax-", "minimax", false), ("claude-", "anthropic", false), ("gpt-", "openai", true), ("deepseek-", "deepseek", true)].into_iter().find(|(p, _, u)| owns(p, *u)).map(|(_, name, _)| name)
}

fn provider_for(id: &str, custom: Option<&Custom>) -> &'static str {
    if id.is_empty() {
        return "other";
    }
    if let Some(p) = by_prefix(id) {
        return p;
    }
    match custom {
        Some(c) => PROVIDERS[..5].iter().find(|p| p.0 == c.provider).map_or("xai", |p| p.0),
        None if id.to_lowercase().starts_with("grok") => "xai",
        None => "other",
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Delta {
    prompt: u64,
    completion: u64,
    total: u64,
    cached: u64,
}

fn delta(now: &Row, before: Option<&Row>) -> Delta {
    let cached = now.cached.min(now.prompt);
    if let Some(b) = before {
        if (now.prompt, now.completion, now.total) == (b.prompt, b.completion, b.total) {
            return Delta::default();
        }
        if now.prompt > b.prompt {
            let prompt = (now.prompt - b.prompt).saturating_sub(b.completion);
            return Delta { prompt, completion: now.completion, total: prompt + now.completion, cached: cached.saturating_sub(b.cached.min(b.prompt)).min(prompt) };
        }
        if now.prompt == b.prompt {
            return Delta { prompt: 0, completion: now.completion, total: now.completion, cached: 0 };
        }
    }
    Delta { prompt: now.prompt, completion: now.completion, total: now.total, cached }
}

/// Unix ms of an RFC 3339 stamp.
pub fn parse_time(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text.trim()).ok().map(|t| t.timestamp_millis())
}

/// This computer's offset, in minutes east of UTC.
pub fn host_offset() -> i32 {
    (chrono::Local::now().offset().local_minus_utc() / 60).clamp(-840, 840)
}

fn day_start(at: i64, offset: i32) -> i64 {
    let shift = i64::from(offset) * 60_000;
    (at + shift).div_euclid(DAY) * DAY - shift
}

/// Where the 90 days the desktop loads begin.
pub fn since(now: i64, offset: i32) -> i64 {
    day_start(now, offset) - 89 * DAY
}

/// `since` as the stamp the usage table is queried with.
pub fn since_stamp(now: i64, offset: i32) -> String {
    chrono::DateTime::from_timestamp_millis(since(now, offset)).unwrap_or_default().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn project_key(path: &str) -> String {
    let key = path.replace('\\', "/").trim_end_matches('/').to_lowercase();
    if key.is_empty() { path.to_string() } else { key }
}

/// A display name, never a path.
fn project_name(name: &str, path: &str, c: &Cleaner) -> String {
    let shown = name.trim();
    let rooted = shown.starts_with(['/', '\\', '~']) || shown.starts_with("file:") || matches!(shown.get(1..3), Some(":\\" | ":/")) || shown == path;
    let picked = if shown.is_empty() {
        base_name(path)
    } else if rooted {
        base_name(shown)
    } else {
        shown.to_string()
    };
    let picked = c.line(&picked, 80);
    if picked.trim().is_empty() { "No project".into() } else { picked }
}

struct Model {
    id: String,
    name: String,
    provider: &'static str,
    rate: Option<&'static Rate>,
}

fn model(id: &str, scope: &Scope) -> Model {
    let custom = scope.custom.iter().find(|c| c.id.trim() == id);
    let known = table().names.get(&id.to_lowercase());
    let name = if id.is_empty() {
        "Unknown model".to_string()
    } else if let Some(c) = custom.filter(|c| !c.name.is_empty()) {
        scope.cleaner.line(&c.name, 80)
    } else if let Some(n) = known {
        n.clone()
    } else {
        scope.cleaner.line(id, 80)
    };
    let plain = !id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) && scope.cleaner.text(id) == id;
    Model { id: if plain { id.to_string() } else { scope.opaque("model", id) }, name, provider: provider_for(id, custom), rate: rate(id) }
}

struct Counted<'a> {
    row: &'a Row,
    delta: Delta,
    usd: f64,
    saved: f64,
    model: usize,
    project: usize,
    chat: usize,
}

fn index<'a>(map: &mut HashMap<String, usize>, order: &mut Vec<&'a str>, key: String, first: &'a str) -> usize {
    *map.entry(key).or_insert_with(|| {
        order.push(first);
        order.len() - 1
    })
}

impl Group {
    fn add(&mut self, c: &Counted, priced: bool) {
        self.tokens += c.delta.total;
        self.usd += c.usd;
        if c.row.server {
            self.server_tokens += c.delta.total;
        }
        self.priced |= priced;
    }
}

fn order(a: &Group, b: &Group) -> std::cmp::Ordering {
    b.tokens.cmp(&a.tokens).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())).then_with(|| b.name.cmp(&a.name))
}

/// The four reports a phone shows, over the rows since `since(now, offset)`.
pub fn history(rows: &[Row], now: i64, offset: i32, scope: &Scope) -> History {
    let from = since(now, offset);
    let mut sorted: Vec<&Row> = rows.iter().filter(|r| r.at >= from).collect();
    sorted.sort_by_key(|r| (r.at, r.id));

    let (mut model_ix, mut model_ids) = (HashMap::new(), Vec::new());
    let (mut project_ix, mut project_keys) = (HashMap::<String, usize>::new(), Vec::<String>::new());
    let mut chat_ix = HashMap::<(usize, String), usize>::new();
    let mut models: Vec<Model> = Vec::new();
    let mut last = HashMap::<(String, usize), &Row>::new();
    let mut counted = Vec::with_capacity(sorted.len());
    for row in sorted {
        let id = row.model.trim();
        let m = index(&mut model_ix, &mut model_ids, id.to_string(), id);
        if m == models.len() {
            models.push(model(id, scope));
        }
        let chat = if row.chat.is_empty() { format!("event:{}", row.id) } else { row.chat.clone() };
        let d = delta(row, last.insert((chat.clone(), m), row));
        if row.at > now {
            continue;
        }
        let cached = d.cached.min(d.prompt);
        let (mut usd, mut saved) = (0.0, 0.0);
        if let Some(r) = models[m].rate {
            let p = r.at(row.prompt);
            usd = ((d.prompt - cached) as f64 * p.input + cached as f64 * p.cached + d.completion as f64 * p.output) / 1e6;
            if cached > 0 {
                saved = ((cached as f64 * p.input) / 1e6 - (cached as f64 * p.cached) / 1e6).max(0.0);
            }
        }
        let key = project_key(&row.path);
        let next = project_keys.len();
        let project = *project_ix.entry(key.clone()).or_insert(next);
        if project == next {
            project_keys.push(key);
        }
        let next = chat_ix.len();
        let chat = *chat_ix.entry((project, chat)).or_insert(next);
        counted.push(Counted { row, delta: d, usd, saved, model: m, project, chat });
    }

    let report = |range: &str, days: i64| {
        let (start, step, count) = if days == 0 { (now - DAY, HOUR, 24) } else { (day_start(now, offset) - (days - 1) * DAY, DAY, days) };
        let mut out = Report { range: range.into(), buckets: (0..count).map(|i| Bucket { at: start + i * step, ..Default::default() }).collect(), ..Default::default() };
        let mut per_model: Vec<Option<Group>> = vec![None; models.len()];
        let mut per_project: Vec<Option<Group>> = vec![None; project_keys.len()];
        let mut providers: Vec<(&'static str, Group, Vec<usize>)> = Vec::new();
        let mut chats = HashSet::new();
        let (mut spent, mut timed) = (0f64, 0u64);
        for c in counted.iter().filter(|c| c.row.at >= start) {
            if let Some(ms) = c.row.duration_ms.filter(|ms| *ms >= 0) {
                spent += ms as f64;
                timed += 1;
            }
            let cached = c.delta.cached.min(c.delta.prompt);
            out.mix.input += c.delta.prompt - cached;
            out.mix.cached += cached;
            out.mix.output += c.delta.completion;
            out.mix.saved_usd += c.saved;
            if c.delta.total == 0 && c.usd <= 0.0 {
                continue;
            }
            let m = &models[c.model];
            let priced = m.rate.is_some();
            out.tokens += c.delta.total;
            out.usd += c.usd;
            if !priced {
                out.unpriced_tokens += c.delta.total;
            }
            let at = providers.iter().position(|p| p.0 == m.provider).unwrap_or_else(|| {
                providers.push((m.provider, Group { id: m.provider.into(), name: provider_name(m.provider).into(), provider: m.provider.into(), ..Default::default() }, Vec::new()));
                providers.len() - 1
            });
            let (_, group, members) = &mut providers[at];
            group.add(c, priced);
            per_model[c.model]
                .get_or_insert_with(|| {
                    members.push(c.model);
                    Group { id: m.id.clone(), name: m.name.clone(), provider: m.provider.into(), ..Default::default() }
                })
                .add(c, priced);
            per_project[c.project]
                .get_or_insert_with(|| Group { id: scope.opaque("project", &project_keys[c.project]), name: project_name(&c.row.project, &c.row.path, &scope.cleaner), provider: "other".into(), ..Default::default() })
                .add(c, priced);
            chats.insert(c.chat);
            let b = &mut out.buckets[((c.row.at - start) / step).clamp(0, count - 1) as usize];
            b.tokens += c.delta.total;
            b.usd += c.usd;
            let part = b.by_provider.entry(m.provider.into()).or_default();
            part.tokens += c.delta.total;
            part.usd += c.usd;
        }
        out.chats = chats.len() as u64;
        out.avg_turn_ms = (timed > 0).then(|| (spent / timed as f64).round() as u64);
        out.providers = providers
            .into_iter()
            .map(|(_, group, members)| {
                let mut models: Vec<Group> = members.into_iter().filter_map(|i| per_model[i].take()).collect();
                models.sort_by(order);
                models.truncate(MAX_MODELS);
                ProviderGroup { group, models }
            })
            .collect();
        out.providers.sort_by(|a, b| order(&a.group, &b.group));
        out.projects = per_project.into_iter().flatten().collect();
        out.projects.sort_by(order);
        out.projects.truncate(MAX_PROJECTS);
        out
    };
    History { generated_at: now, reports: vec![report("24h", 0), report("7d", 7), report("30d", 30), report("90d", 90)] }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Event {
        id: i64,
        recorded_at: String,
        workspace_path: String,
        workspace_name: String,
        conversation_id: String,
        model: String,
        prompt_tokens: u64,
        completion_tokens: u64,
        total_tokens: u64,
        #[serde(default)]
        cache_read_tokens: u64,
        duration_ms: Option<i64>,
        #[serde(default)]
        source: String,
    }

    #[derive(Deserialize)]
    struct Fixture {
        now: i64,
        utc_offset_minutes: i32,
        custom: Vec<(String, String, String)>,
        events: Vec<Event>,
        reports: Vec<serde_json::Value>,
    }

    fn same(a: &serde_json::Value, b: &serde_json::Value, at: &str) {
        use serde_json::Value::*;
        match (a, b) {
            (Number(x), Number(y)) => assert!((x.as_f64().unwrap() - y.as_f64().unwrap()).abs() < 1e-9, "{at}: {x} != {y}"),
            (Array(x), Array(y)) => {
                assert_eq!(x.len(), y.len(), "{at}");
                x.iter().zip(y).enumerate().for_each(|(i, (x, y))| same(x, y, &format!("{at}[{i}]")));
            }
            (Object(x), Object(y)) => {
                assert_eq!(x.keys().collect::<Vec<_>>(), y.keys().collect::<Vec<_>>(), "{at}");
                x.iter().for_each(|(k, v)| same(v, &y[k], &format!("{at}.{k}")));
            }
            _ => assert_eq!(a, b, "{at}"),
        }
    }

    /// src/lib/tests/usage-parity.test.ts checks the same file against the desktop.
    #[test]
    fn history_matches_the_desktop() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/lib/tests/fixtures/usage-parity.json");
        let f: Fixture = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let rows: Vec<Row> = f
            .events
            .into_iter()
            .map(|e| Row {
                id: e.id,
                at: parse_time(&e.recorded_at).unwrap(),
                path: e.workspace_path,
                project: e.workspace_name,
                chat: e.conversation_id,
                model: e.model,
                prompt: e.prompt_tokens,
                completion: e.completion_tokens,
                total: e.total_tokens,
                cached: e.cache_read_tokens,
                duration_ms: e.duration_ms,
                server: e.source.trim().starts_with("server:"),
            })
            .collect();
        let scope = Scope { custom: f.custom.into_iter().map(|(id, provider, name)| Custom { id, provider, name }).collect(), ..Default::default() };
        let mut got = serde_json::to_value(history(&rows, f.now, f.utc_offset_minutes, &scope).reports).unwrap();
        for r in got.as_array_mut().unwrap() {
            for p in r["projects"].as_array_mut().unwrap() {
                p["id"] = "".into();
            }
            for p in r["providers"].as_array_mut().unwrap() {
                for m in p["models"].as_array_mut().unwrap() {
                    m["id"] = "".into();
                }
            }
        }
        same(&got, &serde_json::Value::Array(f.reports), "reports");
    }

    fn row(id: i64, path: &str, project: &str) -> Row {
        Row { id, at: 1_800_000_000_000 - id * 1000, path: path.into(), project: project.into(), chat: format!("chat-{id}"), model: "grok-4.7".into(), prompt: 1000 + id as u64, completion: 10, total: 1010 + id as u64, ..Default::default() }
    }

    #[test]
    fn paths_and_chats_stay_home() {
        let mut rows: Vec<Row> = (0..40).map(|i| row(i, &format!("/Users/someone/code/p{i}"), "")).collect();
        rows.push(Row { total: 90_000, ..row(50, "/Users/someone/code/named", "/Users/someone/code/named") });
        rows.push(Row { total: 80_000, ..row(51, "/", "") });
        rows.push(Row { model: "/Users/someone/model.gguf".into(), ..row(52, "/srv/x", "X") });
        let h = history(&rows, 1_800_000_000_000, 0, &Scope::default());
        let r = &h.reports[3];
        assert_eq!(r.projects.len(), 30);
        assert_eq!((r.projects[0].name.as_str(), r.projects[1].name.as_str()), ("named", "No project"));
        assert_eq!(r.chats, 43);
        assert!(r.avg_turn_ms.is_none());
        let text = serde_json::to_string(&h).unwrap();
        for hidden in ["/Users", "/srv", "chat-", "null"] {
            assert!(!text.contains(hidden), "{hidden}");
        }
    }

    #[test]
    fn days_follow_the_offset() {
        let now = parse_time("2026-03-10T23:30:00Z").unwrap();
        assert_eq!(since_stamp(now, 0), "2025-12-11T00:00:00.000Z");
        let h = history(&[], now, 60, &Scope::default());
        assert_eq!(h.reports.iter().map(|r| (r.range.as_str(), r.buckets.len())).collect::<Vec<_>>(), [("24h", 24), ("7d", 7), ("30d", 30), ("90d", 90)]);
        assert_eq!(h.reports[1].buckets[6].at, parse_time("2026-03-10T23:00:00Z").unwrap());
        assert_eq!(h.reports[0].buckets[0].at, now - DAY);
    }
}
