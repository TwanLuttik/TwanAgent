//! The desktop's usage for paired phones. Readings are shared by every connection,
//! fetched beside the request, and waited for only briefly.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use twanagent_service::mobile::clean::Cleaner;
use twanagent_service::mobile::gateway::now_ms;
use twanagent_service::mobile::proto::{RpcError, RpcResult};
use twanagent_service::mobile::usage::{self, Accounts, Custom, History, Row, Scope, Usage, DAY};

use super::lock;
use super::usage_accounts::{account, Reading};
use crate::model_providers as p;
use crate::state::AppState;

const PROVIDERS: [&str; 4] = ["xai", "anthropic", "minimax", "openai"];
/// How long a good reading stands in for failed ones.
const KEEP_MS: i64 = DAY;

struct Pace {
    wait: Duration,
    fresh: Duration,
    forced: Duration,
    sync: Duration,
    sync_forced: Duration,
    sync_wait: Duration,
    report: Duration,
    report_forced: Duration,
}

const PACE: Pace = Pace {
    wait: Duration::from_secs(8),
    fresh: Duration::from_secs(120),
    forced: Duration::from_secs(30),
    sync: Duration::from_secs(300),
    sync_forced: Duration::from_secs(60),
    sync_wait: Duration::from_secs(2),
    report: Duration::from_secs(30),
    report_forced: Duration::from_secs(5),
};

/// One login and what is known about it.
#[derive(Debug, Clone, Default, PartialEq)]
struct Login {
    id: String,
    reading: Reading,
}

trait Source: Send + Sync + 'static {
    /// Stored readings, without asking anyone.
    fn cached(&self, provider: &str) -> Vec<Login>;
    /// Read every login of a provider. `listed` names them all, `read` reports each.
    fn fetch(&self, provider: &str, force: bool, listed: &(dyn Fn(Vec<Login>) + Sync), read: &(dyn Fn(Login) + Sync));
    fn rows(&self, since: &str) -> Result<Vec<Row>, String>;
    fn custom(&self) -> Vec<Custom>;
    /// Copy new server usage. Returns how many rows arrived.
    fn sync(&self) -> usize;
}

#[derive(Default)]
struct Slot {
    logins: Vec<Login>,
    seeded: bool,
    running: Option<Instant>,
    done: Option<Instant>,
}

#[derive(Default)]
struct State {
    slots: HashMap<&'static str, Slot>,
    syncing: Option<Instant>,
    synced: Option<Instant>,
    /// Bumped when a sync brought rows.
    generation: u64,
}

struct Inner {
    source: Box<dyn Source>,
    scope: Scope,
    pace: Pace,
    state: Mutex<State>,
    changed: Condvar,
    /// Held while computing, so concurrent calls share one pass.
    reports: Mutex<HashMap<i32, (Instant, u64, History)>>,
}

pub(super) struct DesktopUsage(Arc<Inner>);

/// What to show after `next` arrived.
fn settle(before: Option<&Reading>, next: Reading, now: i64) -> Reading {
    let Some(before) = before.filter(|b| b.connected && b.taken().is_some_and(|t| now - t < KEEP_MS)) else { return next };
    let other = before.label.contains('@') && next.label.contains('@') && before.label != next.label;
    if !other && (!next.connected || (next.empty() && !before.empty())) {
        return before.clone();
    }
    next
}

impl Inner {
    fn start(self: &Arc<Self>, provider: &'static str, force: bool) {
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("twanagent-usage-fetch".into()).spawn(move || {
            let listed = |logins: Vec<Login>| {
                let mut st = lock(&me.state);
                let slot = st.slots.entry(provider).or_default();
                let held = std::mem::take(&mut slot.logins);
                slot.logins = logins
                    .into_iter()
                    .map(|mut l| {
                        if let Some(h) = held.iter().find(|h| h.id == l.id && h.reading.connected) {
                            if !l.reading.connected || h.reading.taken() > l.reading.taken() {
                                l.reading = h.reading.clone();
                            }
                        }
                        l
                    })
                    .collect();
            };
            let read = |l: Login| {
                let mut st = lock(&me.state);
                let slot = st.slots.entry(provider).or_default();
                if let Some(h) = slot.logins.iter_mut().find(|h| h.id == l.id) {
                    let mut next = settle(Some(&h.reading), l.reading, now_ms());
                    if next.label.trim().is_empty() {
                        next.label = std::mem::take(&mut h.reading.label);
                    }
                    h.reading = next;
                }
            };
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| me.source.fetch(provider, force, &listed, &read)));
            let mut st = lock(&me.state);
            let slot = st.slots.entry(provider).or_default();
            slot.running = None;
            slot.done = Some(Instant::now());
            me.changed.notify_all();
        });
        if spawned.is_err() {
            lock(&self.state).slots.entry(provider).or_default().running = None;
            self.changed.notify_all();
        }
    }

    fn accounts(self: &Arc<Self>, refresh: bool) -> Accounts {
        for provider in PROVIDERS {
            if !lock(&self.state).slots.entry(provider).or_default().seeded {
                let logins = self.source.cached(provider);
                let mut st = lock(&self.state);
                let slot = st.slots.entry(provider).or_default();
                if !slot.seeded {
                    slot.seeded = true;
                    slot.logins = logins;
                }
            }
        }
        let age = if refresh { self.pace.forced } else { self.pace.fresh };
        let mut due = Vec::new();
        {
            let mut st = lock(&self.state);
            for provider in PROVIDERS {
                let slot = st.slots.entry(provider).or_default();
                if slot.running.is_none() && slot.done.is_none_or(|t| t.elapsed() >= age) {
                    slot.running = Some(Instant::now());
                    due.push(provider);
                }
            }
        }
        for provider in due {
            self.start(provider, refresh);
        }
        let mut st = lock(&self.state);
        loop {
            // Counted from each fetch's start, so a stuck provider delays only the first callers.
            let left = st.slots.values().filter_map(|s| s.running).map(|t| self.pace.wait.saturating_sub(t.elapsed())).max().unwrap_or_default();
            if left.is_zero() {
                break;
            }
            st = self.changed.wait_timeout(st, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        let now = now_ms();
        let accounts: Vec<_> = PROVIDERS
            .iter()
            .flat_map(|p| st.slots.get(p).into_iter().flat_map(move |s| s.logins.iter().map(move |l| (*p, l))))
            .map(|(p, l)| account(p, &l.id, &l.reading, now, &self.scope))
            .collect();
        Accounts { fetched_at: accounts.iter().filter_map(|a| a.fetched_at).max().unwrap_or(now), accounts }
    }

    fn sync(self: &Arc<Self>, refresh: bool) {
        let age = if refresh { self.pace.sync_forced } else { self.pace.sync };
        let mut st = lock(&self.state);
        if st.syncing.is_none() && st.synced.is_none_or(|t| t.elapsed() >= age) {
            st.syncing = Some(Instant::now());
            let me = self.clone();
            let spawned = std::thread::Builder::new().name("twanagent-usage-sync".into()).spawn(move || {
                let added = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| me.source.sync())).unwrap_or(0);
                let mut st = lock(&me.state);
                st.syncing = None;
                st.synced = Some(Instant::now());
                st.generation += u64::from(added > 0);
                me.changed.notify_all();
            });
            if spawned.is_err() {
                st.syncing = None;
            }
        }
        // Only someone who asked for fresh numbers waits, and not for long.
        while let Some(t) = st.syncing.filter(|_| refresh) {
            let left = self.pace.sync_wait.saturating_sub(t.elapsed());
            if left.is_zero() {
                break;
            }
            st = self.changed.wait_timeout(st, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    }

    fn history(self: &Arc<Self>, refresh: bool, offset: i32) -> RpcResult<History> {
        self.sync(refresh);
        let mut reports = lock(&self.reports);
        let generation = lock(&self.state).generation;
        let age = if refresh { self.pace.report_forced } else { self.pace.report };
        if let Some((at, g, h)) = reports.get(&offset) {
            if *g == generation && at.elapsed() < age {
                return Ok(h.clone());
            }
        }
        let now = now_ms();
        let rows = match self.source.rows(&usage::since_stamp(now, offset)) {
            Ok(rows) => rows,
            Err(e) => {
                eprintln!("mobile usage: {e}");
                return reports.get(&offset).map(|r| r.2.clone()).ok_or_else(|| RpcError::unavailable("Usage history can't be read right now."));
            }
        };
        let scope = Scope { custom: self.source.custom(), ..self.scope.clone() };
        let h = usage::history(&rows, now, offset, &scope);
        if reports.len() >= 8 {
            reports.clear();
        }
        reports.insert(offset, (Instant::now(), generation, h.clone()));
        Ok(h)
    }
}

impl DesktopUsage {
    fn with(source: Box<dyn Source>, scope: Scope, pace: Pace) -> Self {
        Self(Arc::new(Inner { source, scope, pace, state: Mutex::default(), changed: Condvar::new(), reports: Mutex::default() }))
    }

    pub fn new(app: AppHandle, dir: PathBuf, salt: Vec<u8>) -> Self {
        let scope = Scope { custom: Vec::new(), salt, cleaner: Cleaner::new("").with_extra(crate::credentials::redact_seen) };
        Self::with(Box::new(Real { app, dir }), scope, PACE)
    }
}

impl Usage for DesktopUsage {
    fn accounts(&self, refresh: bool) -> RpcResult<Accounts> {
        Ok(self.0.accounts(refresh))
    }
    fn history(&self, refresh: bool, offset: i32) -> RpcResult<History> {
        self.0.history(refresh, offset)
    }
}

struct Real {
    app: AppHandle,
    dir: PathBuf,
}

fn stored(conn: &rusqlite::Connection, key: &str) -> Option<Reading> {
    serde_json::from_str(&crate::appdb::get_account_usage(conn, key).ok()??).ok()
}

fn one(reading: Option<Reading>) -> Vec<Login> {
    reading.filter(|r| r.connected).map(|reading| Login { id: String::new(), reading }).into_iter().collect()
}

impl Real {
    fn single(&self, provider: &str, listed: &(dyn Fn(Vec<Login>) + Sync), read: &(dyn Fn(Login) + Sync)) {
        let present = match provider {
            "xai" => p::grok_cli::has_usage_login(),
            "minimax" => p::minimax::has_usage_login(&self.dir),
            _ => p::openai::resolve_openai_auth(&self.dir).is_some_and(|k| !k.trim().is_empty()),
        };
        if !present {
            return listed(Vec::new());
        }
        let cached = crate::appdb::open(&self.dir).ok().and_then(|c| stored(&c, provider)).unwrap_or_default();
        listed(vec![Login { id: String::new(), reading: cached }]);
        let state = || self.app.state::<AppState>();
        let got = tauri::async_runtime::block_on(async {
            match provider {
                "xai" => p::grok_cli::xai_account_usage(state()).await.ok().and_then(|u| Reading::of(&u)),
                "minimax" => p::minimax::minimax_account_usage(state()).await.ok().and_then(|u| Reading::of(&u)),
                _ => p::openai::openai_account_usage(state()).await.ok().and_then(|u| Reading::of(&u)),
            }
        });
        read(Login { id: String::new(), reading: got.unwrap_or_default() });
    }

    fn claude(&self, force: bool, listed: &(dyn Fn(Vec<Login>) + Sync), read: &(dyn Fn(Login) + Sync)) {
        let logins = p::anthropic::claude_logins(&self.dir);
        listed(
            logins
                .iter()
                .map(|l| Login { id: l.id.clone(), reading: l.cached(&self.dir).and_then(|u| Reading::of(&u)).unwrap_or_else(|| Reading { label: l.label.clone(), ..Default::default() }) })
                .collect(),
        );
        std::thread::scope(|s| {
            for l in &logins {
                s.spawn(move || {
                    let got = tauri::async_runtime::block_on(l.read(&self.dir, force));
                    read(Login { id: l.id.clone(), reading: Reading::of(&got).unwrap_or_default() });
                });
            }
        });
    }
}

impl Source for Real {
    fn cached(&self, provider: &str) -> Vec<Login> {
        let Ok(conn) = crate::appdb::open(&self.dir) else { return Vec::new() };
        if provider != "anthropic" {
            return one(stored(&conn, provider));
        }
        let mut out: Vec<Login> = stored(&conn, "anthropic:default").filter(|r| r.connected).map(|reading| Login { id: "default".into(), reading }).into_iter().collect();
        for a in p::anthropic::accounts::stored_oauth_accounts(&self.dir) {
            let reading = stored(&conn, &format!("anthropic:{}", a.id)).unwrap_or(Reading { label: a.label, ..Default::default() });
            out.push(Login { id: a.id, reading });
        }
        out
    }

    fn fetch(&self, provider: &str, force: bool, listed: &(dyn Fn(Vec<Login>) + Sync), read: &(dyn Fn(Login) + Sync)) {
        if provider == "anthropic" {
            self.claude(force, listed, read);
        } else {
            self.single(provider, listed, read);
        }
    }

    fn rows(&self, since: &str) -> Result<Vec<Row>, String> {
        Ok(crate::usage::list_since(&self.dir, Some(since)).map_err(|e| e.to_string())?.into_iter().filter_map(row).collect())
    }

    fn custom(&self) -> Vec<Custom> {
        p::custom::list(&self.dir).unwrap_or_default().into_iter().map(|c| Custom { id: c.id, provider: c.provider, name: c.name }).collect()
    }

    fn sync(&self) -> usize {
        crate::remote::hosted::usage_sync_quietly(&self.dir).unwrap_or_else(|e| {
            eprintln!("usage sync skipped: {e}");
            0
        })
    }
}

fn row(e: crate::usage::UsageEvent) -> Option<Row> {
    // A corrupt count must not overflow a sum.
    let n = |v: u64| v.min(1 << 40);
    Some(Row {
        id: e.id,
        at: usage::parse_time(&e.recorded_at)?,
        path: e.workspace_path,
        project: e.workspace_name,
        chat: e.conversation_id,
        model: e.model,
        prompt: n(e.prompt_tokens),
        completion: n(e.completion_tokens),
        total: n(e.total_tokens),
        cached: n(e.cache_read_tokens),
        duration_ms: e.duration_ms,
        server: e.source.trim().starts_with("server:"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;

    fn good(cents: i64, ago: i64) -> Reading {
        let at = chrono::DateTime::from_timestamp_millis(now_ms() - ago).unwrap().to_rfc3339();
        Reading { connected: true, label: "Plan".into(), balance_cents: Some(cents), fetched_at: Some(at), ..Default::default() }
    }

    #[derive(Default)]
    struct Fake {
        fetches: AtomicUsize,
        loads: AtomicUsize,
        syncs: AtomicUsize,
        gate: Mutex<Option<mpsc::Receiver<()>>>,
        fail: std::sync::atomic::AtomicBool,
    }

    impl Source for Arc<Fake> {
        fn cached(&self, provider: &str) -> Vec<Login> {
            if provider == "minimax" { one(Some(good(100, 60_000))) } else { Vec::new() }
        }
        fn fetch(&self, provider: &str, _: bool, listed: &(dyn Fn(Vec<Login>) + Sync), read: &(dyn Fn(Login) + Sync)) {
            self.fetches.fetch_add(1, Ordering::SeqCst);
            let login = |id: &str, reading| Login { id: id.into(), reading };
            match provider {
                "xai" => {
                    listed(vec![login("", Reading::default())]);
                    read(login("", if self.fail.load(Ordering::SeqCst) { Reading::default() } else { good(700, 0) }));
                }
                "anthropic" => {
                    listed(vec![login("default", Reading::default()), login("b", Reading { label: "Side".into(), ..Default::default() })]);
                    read(login("default", good(300, 0)));
                    read(login("b", Reading::default()));
                }
                "minimax" => {
                    if let Some(g) = lock(&self.gate).as_ref() {
                        let _ = g.recv_timeout(Duration::from_secs(10));
                    }
                    listed(vec![login("", Reading::default())]);
                    read(login("", good(200, 0)));
                }
                _ => listed(Vec::new()),
            }
        }
        fn rows(&self, _: &str) -> Result<Vec<Row>, String> {
            self.loads.fetch_add(1, Ordering::SeqCst);
            if self.fail.load(Ordering::SeqCst) {
                return Err("/secret/path".into());
            }
            Ok(vec![Row { id: 1, at: now_ms() - 1000, path: "/w/a".into(), model: "grok-4.7".into(), prompt: 10, total: 10, ..Default::default() }])
        }
        fn custom(&self) -> Vec<Custom> {
            Vec::new()
        }
        fn sync(&self) -> usize {
            self.syncs.fetch_add(1, Ordering::SeqCst);
            0
        }
    }

    fn pace(wait: u64, forced: u64) -> Pace {
        let ms = Duration::from_millis;
        Pace { wait: ms(wait), fresh: ms(60_000), forced: ms(forced), sync: ms(60_000), sync_forced: ms(60_000), sync_wait: ms(2000), report: ms(60_000), report_forced: ms(0) }
    }

    #[test]
    fn readings_are_shared_and_throttled() {
        let fake = Arc::new(Fake::default());
        let u = DesktopUsage::with(Box::new(fake.clone()), Scope::default(), pace(5000, 60_000));
        let all: Vec<Accounts> = std::thread::scope(|s| (0..4).map(|_| s.spawn(|| u.accounts(false).unwrap())).collect::<Vec<_>>().into_iter().map(|h| h.join().unwrap()).collect());
        u.accounts(true).unwrap();
        assert_eq!(fake.fetches.load(Ordering::SeqCst), 4);
        let a = &all[0].accounts;
        assert_eq!(a.iter().map(|a| (a.name.as_str(), a.connected)).collect::<Vec<_>>(), [("Grok", true), ("Claude", true), ("Claude", false), ("MiniMax", true)]);
        assert_eq!(a[2].detail.as_deref(), Some("Side"));
        assert_ne!(a[1].id, a[2].id);
    }

    #[test]
    fn slow_and_failed_providers_fall_back() {
        let (open, gate) = mpsc::channel();
        let fake = Arc::new(Fake { gate: Mutex::new(Some(gate)), ..Default::default() });
        let u = DesktopUsage::with(Box::new(fake.clone()), Scope::default(), pace(600, 0));
        let cents = |a: &Accounts| a.accounts.iter().filter_map(|a| a.balance_cents).collect::<Vec<_>>();
        assert_eq!(cents(&u.accounts(false).unwrap()), [700, 300, 100]);
        fake.fail.store(true, Ordering::SeqCst);
        assert_eq!(cents(&u.accounts(true).unwrap()), [700, 300, 100]);
        assert_eq!(fake.fetches.load(Ordering::SeqCst), 7);
        drop(open);
        for _ in 0..200 {
            if lock(&u.0.state).slots["minimax"].running.is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(cents(&u.accounts(false).unwrap()), [700, 300, 200]);
    }

    #[test]
    fn old_readings_stop_standing_in() {
        let (recent, old) = (good(1, 1000), good(1, KEEP_MS + 1000));
        let blank = Reading { balance_cents: None, ..good(0, 0) };
        assert_eq!(settle(Some(&recent), blank.clone(), now_ms()), recent);
        assert_eq!(settle(Some(&recent), good(2, 0), now_ms()).balance_cents, Some(2));
        assert!(!settle(Some(&old), Reading::default(), now_ms()).connected);
        assert_eq!(settle(None, blank.clone(), now_ms()), blank);
    }

    #[test]
    fn reports_are_cached_briefly() {
        let fake = Arc::new(Fake::default());
        let u = DesktopUsage::with(Box::new(fake.clone()), Scope::default(), pace(100, 0));
        let first = u.history(true, 0).unwrap();
        assert_eq!(first.reports[0].tokens, 10);
        assert_eq!(u.history(false, 0).unwrap(), first);
        assert_eq!(fake.loads.load(Ordering::SeqCst), 1);
        u.history(true, 0).unwrap();
        assert_eq!((fake.loads.load(Ordering::SeqCst), fake.syncs.load(Ordering::SeqCst)), (2, 1));
        fake.fail.store(true, Ordering::SeqCst);
        assert!(u.history(true, 0).is_ok());
        let err = u.history(false, 60).unwrap_err();
        assert!(err.code == "unavailable" && !err.message.contains("secret"));
    }

    #[test]
    fn stored_rows_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let rec = serde_json::from_value(serde_json::json!({"workspace_path":"/w/a","workspace_name":"a","model":"grok-4.7","prompt_tokens":5,"completion_tokens":2,"total_tokens":7})).unwrap();
        crate::usage::record(dir.path(), rec).unwrap();
        let rows = crate::usage::list_since(dir.path(), Some(&usage::since_stamp(now_ms(), 0))).unwrap();
        assert_eq!(rows.into_iter().filter_map(row).map(|r| r.total).collect::<Vec<_>>(), [7]);
        assert_eq!(crate::remote::hosted::usage_sync_quietly(dir.path()).unwrap(), 0);
    }
}
