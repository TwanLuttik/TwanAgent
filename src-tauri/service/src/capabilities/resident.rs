//! MCP sessions kept between prompts.
//!
//! A turn used to handshake every enabled server before the model was called, then
//! drop those processes when the turn ended. The next prompt paid that cost again.
//! A resident session stays up while the server list and credentials are unchanged.
//! A server that just failed is not dialed again until the backoff passes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::{
    attach_servers, configured, install_prepared, slots, Capabilities, Guard, ServerSpec,
    TurnCatalog,
};

const FAIL_BACKOFF: Duration = Duration::from_secs(60);
const RESIDENT_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_RESIDENTS: usize = 3;

struct Resident {
    key: String,
    slot: Arc<Mutex<Capabilities>>,
    failed_at: Mutex<HashMap<String, u64>>,
    used: Mutex<Instant>,
    holders: AtomicUsize,
}

fn residents() -> &'static Mutex<HashMap<String, Resident>> {
    static RESIDENTS: OnceLock<Mutex<HashMap<String, Resident>>> = OnceLock::new();
    RESIDENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clock() -> &'static Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now)
}

fn mono_ms() -> u64 {
    u64::try_from(clock().elapsed().as_millis()).unwrap_or(u64::MAX)
}

pub(super) fn install(
    id: &str,
    workspaces: &[PathBuf],
    home: &Path,
    catalog: Option<&TurnCatalog>,
) -> Guard {
    install_from(id, configured(workspaces, home, catalog))
}

pub(super) fn share(from: &str, to: &str) -> Option<Guard> {
    let map = residents().lock().ok()?;
    let row = map.get(from)?;
    row.holders.fetch_add(1, Ordering::Relaxed);
    let slot = row.slot.clone();
    drop(map);
    if let Ok(mut map) = slots().lock() {
        map.insert(to.to_string(), slot.clone());
    }
    super::bind_current(to);
    Some(Guard {
        id: to.to_string(),
        slot,
    })
}

pub(super) fn install_from(id: &str, prepared: super::Prepared) -> Guard {
    let id = id.trim();
    let creds = credential_stamp(&prepared.grok.join("mcp_credentials.json"));
    let key = server_key(&prepared.servers, &creds);
    evict_idle();
    if let Some(guard) = reuse(id, &key, &prepared) {
        return guard;
    }
    forget(id);
    let attempted: Vec<String> = prepared
        .servers
        .iter()
        .map(|server| server.name.clone())
        .collect();
    let super::Prepared {
        mut caps,
        servers,
        workspace,
        grok,
    } = prepared;
    attach_servers(&mut caps, &workspace, &grok, servers);
    let failed_at = note_attempts(&caps, &attempted, &HashMap::new());
    let guard = install_prepared(id, caps);
    remember(id, key, &guard, failed_at);
    guard
}

fn reuse(id: &str, key: &str, prepared: &super::Prepared) -> Option<Guard> {
    let (slot, due, failed_at) = {
        let map = residents().lock().ok()?;
        let row = map.get(id)?;
        if row.key != key {
            return None;
        }
        if let Ok(mut used) = row.used.lock() {
            *used = Instant::now();
        }
        let caps = row.slot.lock().unwrap_or_else(|err| err.into_inner());
        let failed_at = row.failed_at.lock().ok()?.clone();
        let due = due_servers(&prepared.servers, &caps, &failed_at, mono_ms());
        drop(caps);
        (row.slot.clone(), due, failed_at)
    };
    if !due.is_empty() {
        let attempted: Vec<String> = due.iter().map(|server| server.name.clone()).collect();
        let mut caps = slot.lock().unwrap_or_else(|err| err.into_inner());
        let names: std::collections::HashSet<String> = attempted.iter().cloned().collect();
        caps.failed.retain(|(name, _)| !names.contains(name));
        attach_servers(&mut caps, &prepared.workspace, &prepared.grok, due);
        let updated = note_attempts(&caps, &attempted, &failed_at);
        drop(caps);
        if let Ok(map) = residents().lock() {
            if let Some(row) = map.get(id) {
                if let Ok(mut times) = row.failed_at.lock() {
                    *times = updated;
                }
            }
        }
    }
    if let Ok(mut caps) = slot.lock() {
        caps.skills = prepared.caps.skills.clone();
        caps.disabled_skills = prepared.caps.disabled_skills;
        caps.disabled_mcp = prepared.caps.disabled_mcp.clone();
    }
    Some(adopt(id, slot))
}

fn adopt(id: &str, slot: Arc<Mutex<Capabilities>>) -> Guard {
    if let Ok(map) = residents().lock() {
        if let Some(row) = map.get(id) {
            if Arc::ptr_eq(&row.slot, &slot) {
                row.holders.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    if let Ok(mut map) = slots().lock() {
        map.insert(id.to_string(), slot.clone());
    }
    super::bind_current(id);
    Guard {
        id: id.to_string(),
        slot,
    }
}

fn remember(id: &str, key: String, guard: &Guard, failed_at: HashMap<String, u64>) {
    if id.is_empty() {
        return;
    }
    let resident = Resident {
        key,
        slot: guard.slot.clone(),
        failed_at: Mutex::new(failed_at),
        used: Mutex::new(Instant::now()),
        holders: AtomicUsize::new(1),
    };
    if let Ok(mut map) = residents().lock() {
        map.insert(id.to_string(), resident);
    }
}

fn forget(id: &str) {
    let removed = residents().lock().ok().and_then(|mut map| map.remove(id));
    let Some(row) = removed else {
        return;
    };
    if let Ok(mut map) = slots().lock() {
        if map.get(id).is_some_and(|slot| Arc::ptr_eq(slot, &row.slot)) {
            map.remove(id);
        }
    }
}

pub(super) fn release(id: &str, slot: &Arc<Mutex<Capabilities>>) {
    let Ok(map) = residents().lock() else {
        return;
    };
    // A member may share the session opened for its captain.
    let row = map
        .get(id)
        .filter(|row| Arc::ptr_eq(&row.slot, slot))
        .or_else(|| map.values().find(|row| Arc::ptr_eq(&row.slot, slot)));
    if let Some(row) = row {
        row.holders.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(super) fn owns(id: &str, slot: &Arc<Mutex<Capabilities>>) -> bool {
    residents()
        .lock()
        .ok()
        .and_then(|map| map.get(id).map(|row| Arc::ptr_eq(&row.slot, slot)))
        .unwrap_or(false)
}

fn evict_idle() {
    let Some(mut map) = residents().lock().ok() else {
        return;
    };
    let now = Instant::now();
    let stale: Vec<String> = map
        .iter()
        .filter(|(_, row)| {
            row.holders.load(Ordering::Relaxed) == 0
                && row
                    .used
                    .lock()
                    .ok()
                    .is_some_and(|used| now.duration_since(*used) > RESIDENT_TTL)
        })
        .map(|(id, _)| id.clone())
        .collect();
    for id in stale {
        drop_one(&mut map, &id);
    }
    while map.len() > MAX_RESIDENTS {
        let oldest = map
            .iter()
            .filter(|(_, row)| row.holders.load(Ordering::Relaxed) == 0)
            .min_by_key(|(_, row)| row.used.lock().ok().map(|used| *used))
            .map(|(id, _)| id.clone());
        let Some(id) = oldest else {
            break;
        };
        drop_one(&mut map, &id);
    }
}

fn drop_one(map: &mut HashMap<String, Resident>, id: &str) {
    let Some(row) = map.remove(id) else {
        return;
    };
    if let Ok(mut slots) = slots().lock() {
        if slots
            .get(id)
            .is_some_and(|slot| Arc::ptr_eq(slot, &row.slot))
        {
            slots.remove(id);
        }
    }
}

fn due_servers(
    servers: &[ServerSpec],
    caps: &Capabilities,
    failed_at: &HashMap<String, u64>,
    now: u64,
) -> Vec<ServerSpec> {
    servers
        .iter()
        .filter(|server| {
            let failed = caps.failed.iter().any(|(name, _)| name == &server.name);
            if !failed {
                return false;
            }
            match failed_at.get(&server.name) {
                Some(ready_at) => now >= *ready_at,
                None => true,
            }
        })
        .cloned()
        .collect()
}

fn note_attempts(
    caps: &Capabilities,
    attempted: &[String],
    previous: &HashMap<String, u64>,
) -> HashMap<String, u64> {
    let mut times = previous.clone();
    let now = mono_ms();
    for name in attempted {
        if caps.failed.iter().any(|(failed, _)| failed == name) {
            times.insert(
                name.clone(),
                now.saturating_add(FAIL_BACKOFF.as_millis() as u64),
            );
        } else {
            times.remove(name);
        }
    }
    times
}

fn credential_stamp(path: &Path) -> String {
    let Ok(meta) = std::fs::metadata(path) else {
        return "0".into();
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    format!("{}:{modified}", meta.len())
}

fn server_key(servers: &[ServerSpec], creds: &str) -> String {
    let mut parts: Vec<String> = servers
        .iter()
        .map(|server| {
            let args = server.args.join("\u{1}");
            let env = server
                .env
                .iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join("\u{1}");
            let headers = server
                .headers
                .iter()
                .map(|(key, value)| format!("{key}:{value}"))
                .collect::<Vec<_>>()
                .join("\u{1}");
            format!(
                "{}\n{}\n{args}\n{env}\n{}\n{headers}\n{}",
                server.name, server.command, server.url, server.enabled
            )
        })
        .collect();
    parts.sort();
    parts.push(creds.to_string());
    parts.join("\n--\n")
}

#[cfg(test)]
pub(super) fn expire_failures(id: &str) {
    let Ok(map) = residents().lock() else {
        return;
    };
    let Some(row) = map.get(id) else {
        return;
    };
    let Ok(mut times) = row.failed_at.lock() else {
        return;
    };
    for value in times.values_mut() {
        *value = 0;
    }
}

#[cfg(test)]
pub(super) fn drop_resident(id: &str) {
    if let Ok(mut map) = residents().lock() {
        drop_one(&mut map, id);
    }
}
