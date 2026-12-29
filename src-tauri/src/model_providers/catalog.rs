//! The model catalog cache. One list per provider, kept in the app database.
//!
//! A provider list is fetched from the network at most once per [`CATALOG_TTL_MS`].
//! A failed fetch waits for [`CATALOG_RETRY_MS`] before the next attempt, so a
//! provider that is down is not asked on every launch. The last list that worked
//! is kept, so a provider that is down still shows its models.
//!
//! The catalog is the picker. The live list only says which ids exist; the
//! catalog says what each one is. The cache holds the live rows, and the
//! catalog is merged over them on the way out, so a known family never
//! disappears and a live-only row still shows up.

use std::path::Path;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::grok_cli::DevModel;

/// How long a fetched list is good for. Model lineups move slowly, and a
/// longer life means fewer calls to every provider.
pub const CATALOG_TTL_MS: i64 = 6 * 60 * 60 * 1000;

/// How long a failed fetch waits before the next attempt. A provider that is
/// down, or a laptop with no network, must not be asked on every launch.
pub const CATALOG_RETRY_MS: i64 = 15 * 60 * 1000;

/// One provider's model list, kept between launches.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CatalogEntry {
    /// When the models were last fetched from the provider.
    pub fetched_at: i64,
    /// When the last attempt ran. A failed attempt waits before the next one.
    pub checked_at: i64,
    /// The rows the provider answered with. The catalog is merged over these.
    pub models: Vec<DevModel>,
    /// The last attempt failed. These rows are stale.
    #[serde(default)]
    pub failed: bool,
}

/// What the provider answered.
pub enum Fetched {
    /// The provider answered with these rows.
    Rows(Vec<DevModel>),
    /// The provider did not answer. The last list is kept and the next attempt waits.
    Failed,
}

/// The settings key for one provider's list.
pub fn catalog_key(provider: &str) -> String {
    format!("model-catalog.{}", provider.trim())
}

/// Milliseconds since the epoch. The clock can move backwards; that only makes
/// a list look older, never younger.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|span| span.as_millis() as i64)
        .unwrap_or(0)
}

/// The stored rows for one provider. Null when that provider was never fetched.
pub fn read_catalog(data_dir: &Path, provider: &str) -> Option<CatalogEntry> {
    let conn = crate::appdb::open(data_dir).ok()?;
    let raw = crate::appdb::get_setting(&conn, &catalog_key(provider)).ok()??;
    serde_json::from_str(&raw).ok()
}

/// Keep one provider's rows for the next launch. A write that fails is not
/// fatal: the rows are fetched again next time.
pub fn write_catalog(data_dir: &Path, provider: &str, entry: &CatalogEntry) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let Ok(raw) = serde_json::to_string(entry) else {
        return;
    };
    let _ = crate::appdb::set_setting(&conn, &catalog_key(provider), &raw);
}

/// Forget one provider's rows. The next read fetches them again.
pub fn forget_catalog(data_dir: &Path, provider: &str) {
    let Ok(conn) = crate::appdb::open(data_dir) else {
        return;
    };
    let _ = crate::appdb::set_setting(&conn, &catalog_key(provider), "");
}

/// Whether the stored rows are still good. A failed fetch is never fresh.
pub fn is_fresh(entry: &CatalogEntry, now: i64) -> bool {
    if entry.failed {
        return false;
    }
    now.saturating_sub(entry.fetched_at) < CATALOG_TTL_MS
}

/// Whether the provider should be asked again.
///
/// A list that was never fetched is fetched. A list that is still good is kept.
/// A failed attempt waits for the backoff, so a provider that is down is not
/// asked on every launch.
pub fn needs_fetch(entry: Option<&CatalogEntry>, now: i64) -> bool {
    let Some(entry) = entry else {
        return true;
    };
    if entry.failed {
        return now.saturating_sub(entry.checked_at) >= CATALOG_RETRY_MS;
    }
    !is_fresh(entry, now)
}

/// The entry to store after a fetch that worked.
pub fn fetched(models: Vec<DevModel>, now: i64) -> CatalogEntry {
    CatalogEntry {
        fetched_at: now,
        checked_at: now,
        models,
        failed: false,
    }
}

/// The entry to store after a fetch that failed. The last rows that worked are
/// kept, so the picker still shows something.
pub fn failed(previous: Vec<DevModel>, now: i64) -> CatalogEntry {
    CatalogEntry {
        fetched_at: 0,
        checked_at: now,
        models: previous,
        failed: true,
    }
}

/// The provider's models, fetched when the stored ones are stale.
///
/// The lock is taken before the cache is read, so two callers at the same time
/// make one request: the second one reads the rows the first one just stored.
/// The catalog is merged over the rows on the way out, so a signed-out provider
/// still shows its models.
pub async fn provider_models<F, Fut>(
    data_dir: &Path,
    provider: &str,
    catalog: Vec<DevModel>,
    fetch: F,
) -> Vec<DevModel>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Fetched>,
{
    let lock = provider_lock(provider);
    let _guard = lock.lock().await;
    let now = now_ms();
    let entry = read_catalog(data_dir, provider);
    if !needs_fetch(entry.as_ref(), now) {
        if let Some(entry) = entry {
            return merge_over_catalog(catalog, entry.models);
        }
    }
    match fetch().await {
        Fetched::Rows(live) if !live.is_empty() => {
            write_catalog(data_dir, provider, &fetched(live.clone(), now));
            merge_over_catalog(catalog, live)
        }
        // Nothing came back, or the provider did not answer. The last rows that
        // worked stay, and the next attempt waits.
        _ => {
            let previous = entry.map(|entry| entry.models).unwrap_or_default();
            write_catalog(data_dir, provider, &failed(previous.clone(), now));
            merge_over_catalog(catalog, previous)
        }
    }
}

/// Keep every catalog row, in catalog order. A live row overlays the same id
/// and dated snapshots (`claude-sonnet-4-5-20250929`) follow their family. A
/// live row with no catalog row follows the list.
pub fn merge_over_catalog(catalog: Vec<DevModel>, live: Vec<DevModel>) -> Vec<DevModel> {
    let mut used = vec![false; live.len()];
    let mut out = Vec::with_capacity(catalog.len() + live.len());
    for row in catalog {
        let id = row.id.clone();
        let mut merged = row;
        if let Some(index) = live.iter().position(|item| item.id == id) {
            merged = overlay(merged, &live[index]);
            used[index] = true;
        }
        out.push(merged);
        let prefix = format!("{id}-");
        for (index, item) in live.iter().enumerate() {
            if used[index] || !item.id.starts_with(&prefix) {
                continue;
            }
            used[index] = true;
            out.push(item.clone());
        }
    }
    for (index, item) in live.into_iter().enumerate() {
        if !used[index] {
            out.push(item);
        }
    }
    out
}

/// The live row fills in what it knows. The catalog keeps what it does not.
/// A context window is the larger of the two, so a short list value cannot shrink a known window.
fn wider_window(live: Option<u64>, catalog: Option<u64>) -> Option<u64> {
    match (live.filter(|value| *value > 0), catalog.filter(|value| *value > 0)) {
        (Some(live), Some(catalog)) => Some(live.max(catalog)),
        (Some(live), None) => Some(live),
        (None, catalog) => catalog,
    }
}

fn overlay(catalog: DevModel, live: &DevModel) -> DevModel {
    DevModel {
        id: catalog.id,
        name: if live.name.trim().is_empty() {
            catalog.name
        } else {
            live.name.clone()
        },
        efforts: if live.efforts.is_empty() {
            catalog.efforts
        } else {
            live.efforts.clone()
        },
        context_window: wider_window(live.context_window, catalog.context_window),
        context_windows: if live.context_windows.is_empty() {
            catalog.context_windows
        } else {
            live.context_windows.clone()
        },
        provider: catalog.provider,
        capabilities: if live.capabilities.is_empty() {
            catalog.capabilities
        } else {
            live.capabilities.clone()
        },
    }
}

/// One lock per provider. Two callers that ask at the same time wait here, so
/// the second one reads the rows the first one just fetched.
fn provider_lock(provider: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    > = OnceLock::new();
    let locks = LOCKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = match locks.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard
        .entry(provider.trim().to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grok_cli::DevEffort;

    fn model(id: &str, name: &str, window: Option<u64>) -> DevModel {
        DevModel {
            id: id.into(),
            name: name.into(),
            efforts: vec![DevEffort {
                id: "high".into(),
                label: "High".into(),
            }],
            context_window: window,
            context_windows: Vec::new(),
            provider: "minimax".into(),
            capabilities: vec!["thinking".into()],
        }
    }

    #[test]
    fn a_list_that_was_never_fetched_is_fetched() {
        assert!(needs_fetch(None, 1_000));
    }

    #[test]
    fn a_fresh_list_is_kept() {
        let entry = fetched(vec![model("a", "A", Some(10))], 1_000);
        assert!(is_fresh(&entry, 1_000));
        assert!(!needs_fetch(Some(&entry), 1_000));
        assert!(!needs_fetch(Some(&entry), 1_000 + CATALOG_TTL_MS - 1));
    }

    #[test]
    fn an_old_list_is_fetched_again() {
        let entry = fetched(vec![model("a", "A", Some(10))], 1_000);
        assert!(!is_fresh(&entry, 1_000 + CATALOG_TTL_MS));
        assert!(needs_fetch(Some(&entry), 1_000 + CATALOG_TTL_MS));
    }

    #[test]
    fn a_failed_fetch_waits_before_the_next_attempt() {
        let entry = failed(vec![model("a", "A", Some(10))], 1_000);
        assert!(!is_fresh(&entry, 1_000));
        assert!(!needs_fetch(Some(&entry), 1_000));
        assert!(!needs_fetch(Some(&entry), 1_000 + CATALOG_RETRY_MS - 1));
        assert!(needs_fetch(Some(&entry), 1_000 + CATALOG_RETRY_MS));
    }

    #[test]
    fn a_failed_fetch_keeps_the_last_rows_that_worked() {
        let entry = failed(vec![model("a", "A", Some(10))], 1_000);
        assert_eq!(entry.models.len(), 1);
        assert_eq!(entry.models[0].id, "a");
        assert!(entry.failed);
    }

    #[test]
    fn the_clock_moving_backwards_keeps_a_list() {
        let entry = fetched(vec![model("a", "A", Some(10))], 10_000);
        assert!(!needs_fetch(Some(&entry), 1_000));
        assert!(is_fresh(&entry, 1_000));
    }

    #[test]
    fn a_live_row_overlays_the_catalog_row() {
        let catalog = vec![model("MiniMax-M3", "MiniMax M3", Some(1_000_000))];
        let mut live = model("MiniMax-M3", "MiniMax-M3", None);
        live.efforts.clear();
        live.capabilities.clear();
        let merged = merge_over_catalog(catalog, vec![live]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].name, "MiniMax-M3");
        // The catalog keeps what the live row did not know.
        assert_eq!(merged[0].context_window, Some(1_000_000));
        assert_eq!(merged[0].efforts.len(), 1);
        assert_eq!(merged[0].capabilities, vec!["thinking".to_string()]);
    }

    #[test]
    fn a_short_live_window_does_not_shrink_the_catalog() {
        let catalog = vec![model("claude-opus-4-8", "Claude Opus 4.8", Some(1_000_000))];
        let live = vec![model("claude-opus-4-8", "Claude Opus 4.8", Some(200_000))];
        let merged = merge_over_catalog(catalog, live);
        assert_eq!(merged[0].context_window, Some(1_000_000));
        let raised = merge_over_catalog(
            vec![model("claude-opus-4-8", "Claude Opus 4.8", Some(1_000_000))],
            vec![model("claude-opus-4-8", "Claude Opus 4.8", Some(2_000_000))],
        );
        assert_eq!(raised[0].context_window, Some(2_000_000));
    }

    #[test]
    fn a_live_only_row_follows_the_catalog() {
        let catalog = vec![model("MiniMax-M3", "MiniMax M3", Some(1_000_000))];
        let live = vec![model("MiniMax-M4", "MiniMax M4", None)];
        let merged = merge_over_catalog(catalog, live);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].id, "MiniMax-M3");
        assert_eq!(merged[1].id, "MiniMax-M4");
    }

    #[test]
    fn a_dated_snapshot_follows_its_family() {
        let catalog = vec![model(
            "claude-sonnet-4-5",
            "Claude Sonnet 4.5",
            Some(200_000),
        )];
        let live = vec![model(
            "claude-sonnet-4-5-20250929",
            "Claude Sonnet 4.5",
            None,
        )];
        let merged = merge_over_catalog(catalog, live);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].id, "claude-sonnet-4-5");
        assert_eq!(merged[1].id, "claude-sonnet-4-5-20250929");
    }

    #[test]
    fn a_live_row_is_not_repeated() {
        let catalog = vec![model("a", "A", Some(1))];
        let live = vec![model("a", "A live", None), model("a-1", "A 1", None)];
        let merged = merge_over_catalog(catalog, live);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].id, "a");
        assert_eq!(merged[0].name, "A live");
        assert_eq!(merged[1].id, "a-1");
    }

    #[test]
    fn the_provider_key_is_namespaced() {
        assert_eq!(catalog_key("minimax"), "model-catalog.minimax");
        assert_eq!(catalog_key(" anthropic "), "model-catalog.anthropic");
    }

    fn counter() -> std::sync::Arc<std::sync::atomic::AtomicUsize> {
        std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0))
    }

    fn calls(counter: &std::sync::Arc<std::sync::atomic::AtomicUsize>) -> usize {
        counter.load(std::sync::atomic::Ordering::SeqCst)
    }

    #[tokio::test]
    async fn a_fetched_list_is_kept_for_the_next_call() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let counter = counter();
        let fetch = || {
            let counter = counter.clone();
            async move {
                calls(&counter);
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(vec![model("a", "A live", None)])
            }
        };
        let first = provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
        assert_eq!(first[0].name, "A live");
        // The second call reads the stored rows and does not ask the provider.
        let counter2 = counter.clone();
        let fetch = move || {
            let counter = counter2.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(vec![model("a", "A again", None)])
            }
        };
        let second = provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
        assert_eq!(second[0].name, "A live");
    }

    #[tokio::test]
    async fn a_failed_fetch_keeps_the_last_rows_and_waits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let counter = counter();
        let counter2 = counter.clone();
        let fetch = move || {
            let counter = counter2.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Failed
            }
        };
        let rows = provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
        // The catalog is all there is, and the failure is recorded.
        assert_eq!(rows[0].id, "a");
        let entry = read_catalog(&path, "test-provider").expect("the failure is stored");
        assert!(entry.failed);
        assert_eq!(entry.models.len(), 0);
        // The next call waits for the backoff instead of asking again.
        let counter3 = counter.clone();
        let fetch = move || {
            let counter = counter3.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(vec![model("a", "A", None)])
            }
        };
        let rows = provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
        assert_eq!(rows[0].id, "a");
    }

    #[tokio::test]
    async fn two_callers_at_the_same_time_make_one_request() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let counter = counter();
        let make = |counter: std::sync::Arc<std::sync::atomic::AtomicUsize>,
                    path: std::path::PathBuf| async move {
            provider_models(
                &path,
                "test-provider",
                vec![model("a", "A", Some(10))],
                move || {
                    let counter = counter.clone();
                    async move {
                        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        Fetched::Rows(vec![model("a", "A live", None)])
                    }
                },
            )
            .await
        };
        let (first, second) = tokio::join!(
            make(counter.clone(), path.clone()),
            make(counter.clone(), path.clone())
        );
        assert_eq!(calls(&counter), 1);
        assert_eq!(first[0].name, "A live");
        assert_eq!(second[0].name, "A live");
    }

    #[tokio::test]
    async fn an_empty_list_waits_before_the_next_attempt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let counter = counter();
        let counter2 = counter.clone();
        let fetch = move || {
            let counter = counter2.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(Vec::new())
            }
        };
        let rows = provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
        assert_eq!(rows[0].id, "a");
        // An empty list is not an answer, so the next attempt waits.
        let entry = read_catalog(&path, "test-provider").expect("the empty list is stored");
        assert!(entry.failed);
        let counter3 = counter.clone();
        let fetch = move || {
            let counter = counter3.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(vec![model("a", "A", None)])
            }
        };
        provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
    }

    #[tokio::test]
    async fn a_forgotten_list_is_fetched_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let counter = counter();
        let counter2 = counter.clone();
        let fetch = move || {
            let counter = counter2.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(vec![model("a", "A live", None)])
            }
        };
        provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 1);
        forget_catalog(&path, "test-provider");
        assert!(read_catalog(&path, "test-provider").is_none());
        let counter3 = counter.clone();
        let fetch = move || {
            let counter = counter3.clone();
            async move {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Fetched::Rows(vec![model("a", "A again", None)])
            }
        };
        let rows = provider_models(
            &path,
            "test-provider",
            vec![model("a", "A", Some(10))],
            fetch,
        )
        .await;
        assert_eq!(calls(&counter), 2);
        assert_eq!(rows[0].name, "A again");
    }
}
