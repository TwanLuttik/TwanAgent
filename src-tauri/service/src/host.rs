//! CPU, memory, and disk samples for the machine this server runs on.
//!
//! The resident process samples every few seconds and pushes each reading
//! on the live socket. A row is stored every half minute, and a week is kept,
//! so a client that just connected can draw the day before the next push.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sysinfo::{Disks, System};

use crate::codec::ServerFrame;
use crate::error::Result;

/// How long a stored row is kept. Older rows are deleted on the next write.
const KEEP_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// How much history one pull returns. The card draws this, not the whole week.
const WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
/// Points in one reply. A day of half-minute rows would be too many to draw.
const THIN_CAP: usize = 48;
/// How often a reading is pushed to desktops that already have the socket open.
const LIVE_EVERY: Duration = Duration::from_secs(2);
/// How often a pushed reading is also written down. The chart does not need every tick.
const STORE_EVERY: Duration = Duration::from_secs(30);
/// Stored rows this recent are also sent unthinned.
const HOUR_MS: i64 = 60 * 60 * 1000;
/// Pushed readings kept in memory, so a client opens on a filled live chart.
const LIVE_CAP: usize = 150;

/// One stored reading. `cpu_pct` is 0–100.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HostSample {
    pub at: i64,
    pub cpu_pct: u8,
    pub mem_used: u64,
    pub mem_total: u64,
    pub disk_used: u64,
    pub disk_total: u64,
}

/// What the machine is, and readings that are not stored.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct HostDetails {
    pub os: String,
    pub kernel: String,
    pub arch: String,
    pub cpu_brand: String,
    /// Logical cores.
    pub cores: u32,
    /// Unix milliseconds. Zero when unknown.
    pub booted_at: i64,
    /// Load over 1, 5, and 15 minutes. Empty on Windows, which has none.
    pub load: Vec<f64>,
    pub swap_used: u64,
    pub swap_total: u64,
}

/// Sent beside the stored day. Older clients ignore it, and older servers leave it out.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct HostExtra {
    pub details: Option<HostDetails>,
    /// Every stored row of the last hour.
    pub hour: Vec<HostSample>,
    /// The last few minutes of pushed readings.
    pub live: Vec<HostSample>,
}

#[derive(Default)]
struct Recent {
    live: VecDeque<HostSample>,
    details: Option<HostDetails>,
}

fn recent_state() -> std::sync::MutexGuard<'static, Recent> {
    static RECENT: OnceLock<Mutex<Recent>> = OnceLock::new();
    RECENT
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

/// Facts that do not change while the process runs.
fn fixed_details() -> HostDetails {
    let mut sys = System::new();
    sys.refresh_cpu_list(sysinfo::CpuRefreshKind::nothing());
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or_else(|_| sys.cpus().len());
    HostDetails {
        os: System::long_os_version()
            .or_else(System::name)
            .unwrap_or_default(),
        kernel: System::kernel_version().unwrap_or_default(),
        arch: System::cpu_arch(),
        cpu_brand: sys
            .cpus()
            .first()
            .map(|cpu| cpu.brand().trim().to_string())
            .unwrap_or_default(),
        cores: cores as u32,
        booted_at: as_i64(System::boot_time()).saturating_mul(1000),
        ..HostDetails::default()
    }
}

/// `sys` must have refreshed its memory.
fn read_details(fixed: &HostDetails, sys: &System) -> HostDetails {
    let load = if cfg!(windows) {
        Vec::new()
    } else {
        let avg = System::load_average();
        [avg.one, avg.five, avg.fifteen]
            .into_iter()
            .map(|value| {
                if value.is_finite() {
                    (value * 100.0).round() / 100.0
                } else {
                    0.0
                }
            })
            .collect()
    };
    HostDetails {
        load,
        swap_used: sys.used_swap(),
        swap_total: sys.total_swap(),
        ..fixed.clone()
    }
}

/// Sample on a background thread for as long as this process runs.
/// A second call does nothing. Each reading is pushed on the live socket.
/// The table is updated less often, and a pull that arrives before the first
/// push still takes its own reading.
pub fn start(data_dir: &Path) {
    let data_dir = data_dir.to_path_buf();
    static ONCE: OnceLock<()> = OnceLock::new();
    if ONCE.set(()).is_err() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("twanagent-host".into())
        .spawn(move || {
            let mut sys = System::new();
            let fixed = fixed_details();
            sys.refresh_cpu_usage();
            std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
            let mut stored = std::time::Instant::now()
                .checked_sub(STORE_EVERY)
                .unwrap_or_else(std::time::Instant::now);
            loop {
                let sample = read_host(&mut sys, &data_dir);
                let details = read_details(&fixed, &sys);
                {
                    let mut state = recent_state();
                    if state.live.len() >= LIVE_CAP {
                        state.live.pop_front();
                    }
                    state.live.push_back(sample.clone());
                    state.details = Some(details.clone());
                }
                crate::realtime::publish_host(&sample, &details);
                if stored.elapsed() >= STORE_EVERY {
                    let _ = save(&data_dir, &sample);
                    stored = std::time::Instant::now();
                }
                std::thread::sleep(LIVE_EVERY);
            }
        });
}

/// The stored day, plus the newest row. An empty table takes one reading now.
pub fn reply(data_dir: &Path) -> ServerFrame {
    let now = chrono::Utc::now().timestamp_millis();
    let mut rows = recent(data_dir, now.saturating_sub(WINDOW_MS)).unwrap_or_default();
    if rows.is_empty() {
        let sample = capture(data_dir);
        let _ = save(data_dir, &sample);
        rows.push(sample);
    }
    let (live, details) = {
        let state = recent_state();
        (
            state.live.iter().cloned().collect::<Vec<_>>(),
            state.details.clone(),
        )
    };
    let details = details.unwrap_or_else(|| {
        let mut sys = System::new();
        sys.refresh_memory();
        read_details(&fixed_details(), &sys)
    });
    let stored = rows.last().cloned();
    let latest = match (stored, live.last()) {
        (Some(stored), Some(pushed)) if pushed.at > stored.at => Some(pushed.clone()),
        (stored, _) => stored,
    };
    let hour_from = now.saturating_sub(HOUR_MS);
    ServerFrame::HostStats {
        latest,
        history: thin(&rows, THIN_CAP),
        extra: Some(Box::new(HostExtra {
            details: Some(details),
            hour: rows.into_iter().filter(|row| row.at >= hour_from).collect(),
            live,
        })),
    }
}

pub(crate) fn save(data_dir: &Path, sample: &HostSample) -> Result<()> {
    let conn = open(data_dir)?;
    conn.execute(
        "INSERT OR REPLACE INTO host_samples (
            at, cpu_pct, mem_used, mem_total, disk_used, disk_total
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            sample.at,
            sample.cpu_pct,
            as_i64(sample.mem_used),
            as_i64(sample.mem_total),
            as_i64(sample.disk_used),
            as_i64(sample.disk_total),
        ],
    )?;
    conn.execute(
        "DELETE FROM host_samples WHERE at < ?1",
        [sample.at.saturating_sub(KEEP_MS)],
    )?;
    Ok(())
}

fn recent(data_dir: &Path, since: i64) -> Result<Vec<HostSample>> {
    let conn = open(data_dir)?;
    let mut stmt = conn.prepare(
        "SELECT at, cpu_pct, mem_used, mem_total, disk_used, disk_total
         FROM host_samples
         WHERE at >= ?1
         ORDER BY at ASC",
    )?;
    let rows = stmt.query_map([since], |row| {
        Ok(HostSample {
            at: row.get(0)?,
            cpu_pct: row.get::<_, i64>(1)?.clamp(0, 100) as u8,
            mem_used: as_u64(row.get(2)?),
            mem_total: as_u64(row.get(3)?),
            disk_used: as_u64(row.get(4)?),
            disk_total: as_u64(row.get(5)?),
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn open(data_dir: &Path) -> Result<Connection> {
    std::fs::create_dir_all(data_dir)?;
    let path = data_dir.join("host.db");
    let conn = Connection::open(&path)?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    conn.busy_timeout(Duration::from_secs(2))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS host_samples (
            at INTEGER PRIMARY KEY,
            cpu_pct INTEGER NOT NULL,
            mem_used INTEGER NOT NULL,
            mem_total INTEGER NOT NULL,
            disk_used INTEGER NOT NULL,
            disk_total INTEGER NOT NULL
        );",
    )?;
    private_file(&path);
    Ok(conn)
}

#[cfg(unix)]
fn private_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn private_file(_path: &Path) {}

pub(crate) fn capture(data_dir: &Path) -> HostSample {
    let mut sys = System::new();
    sys.refresh_cpu_usage();
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
    read_host(&mut sys, data_dir)
}

fn read_host(sys: &mut System, data_dir: &Path) -> HostSample {
    sys.refresh_cpu_usage();
    sys.refresh_memory();
    let (disk_used, disk_total) = disk_for(data_dir);
    HostSample {
        at: chrono::Utc::now().timestamp_millis(),
        cpu_pct: cpu_pct(sys.global_cpu_usage()),
        mem_used: sys.used_memory(),
        mem_total: sys.total_memory(),
        disk_used,
        disk_total,
    }
}

fn cpu_pct(value: f32) -> u8 {
    if !value.is_finite() || value <= 0.0 {
        return 0;
    }
    value.round().clamp(0.0, 100.0) as u8
}

/// The filesystem that holds the data directory. A shorter mount such as `/`
/// loses to `/home` when the data lives under `/home`.
fn disk_for(data_dir: &Path) -> (u64, u64) {
    let disks = Disks::new_with_refreshed_list();
    let mounts: Vec<(String, u64, u64)> = disks
        .list()
        .iter()
        .map(|disk| {
            let total = disk.total_space();
            let used = total.saturating_sub(disk.available_space());
            (
                disk.mount_point().to_string_lossy().into_owned(),
                used,
                total,
            )
        })
        .collect();
    pick_disk(&normalize_path(data_dir), &mounts)
}

fn normalize_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if text == "/" {
        return text;
    }
    text.trim_end_matches('/').to_string()
}

/// `(used, total)` for the longest mount that contains `target`.
pub(crate) fn pick_disk(target: &str, mounts: &[(String, u64, u64)]) -> (u64, u64) {
    let target = if target == "/" {
        "/".to_string()
    } else {
        target.trim_end_matches('/').replace('\\', "/")
    };
    let mut best_len = 0usize;
    let mut best = (0u64, 0u64);
    for (mount, used, total) in mounts {
        let mount = if mount == "/" {
            "/".to_string()
        } else {
            mount.trim_end_matches('/').replace('\\', "/")
        };
        if mount.is_empty() {
            continue;
        }
        let hit = target == mount
            || target.starts_with(&(mount.clone() + "/"))
            || (mount == "/" && target.starts_with('/'));
        if hit && mount.len() >= best_len {
            best_len = mount.len();
            best = (*used, *total);
        }
    }
    best
}

/// Keep at most `cap` rows, spread across the span, always including the newest.
pub(crate) fn thin(rows: &[HostSample], cap: usize) -> Vec<HostSample> {
    if cap == 0 || rows.is_empty() {
        return Vec::new();
    }
    if rows.len() <= cap {
        return rows.to_vec();
    }
    let first = rows[0].at;
    let last = rows[rows.len() - 1].at;
    let span = (last - first).max(1) as i128;
    let mut out: Vec<HostSample> = Vec::with_capacity(cap);
    let mut bucket = usize::MAX;
    for row in rows {
        let index = (((row.at - first) as i128 * cap as i128) / span) as usize;
        let index = index.min(cap - 1);
        if index != bucket {
            out.push(row.clone());
            bucket = index;
        } else if let Some(slot) = out.last_mut() {
            *slot = row.clone();
        }
    }
    if out.last().map(|row| row.at) != Some(last) {
        if out.len() >= cap {
            if let Some(slot) = out.last_mut() {
                *slot = rows[rows.len() - 1].clone();
            }
        } else {
            out.push(rows[rows.len() - 1].clone());
        }
    }
    out
}

fn as_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn as_u64(value: i64) -> u64 {
    value.max(0) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(at: i64, cpu: u8) -> HostSample {
        HostSample {
            at,
            cpu_pct: cpu,
            mem_used: 4,
            mem_total: 16,
            disk_used: 8,
            disk_total: 32,
        }
    }

    #[test]
    fn the_longest_mount_that_holds_the_data_dir_wins() {
        let mounts = vec![
            ("/".into(), 1, 10),
            ("/home".into(), 2, 20),
            ("/var".into(), 3, 30),
        ];
        assert_eq!(pick_disk("/home/twan/.twanagent", &mounts), (2, 20));
        assert_eq!(pick_disk("/", &mounts), (1, 10));
        assert_eq!(pick_disk("/var/lib", &mounts), (3, 30));
    }

    #[test]
    fn a_long_series_thins_and_keeps_the_newest_point() {
        let rows: Vec<_> = (0..200)
            .map(|i| sample(i * 1_000, (i % 100) as u8))
            .collect();
        let thin = thin(&rows, 48);
        assert!(thin.len() <= 48);
        assert!(thin.len() > 10);
        assert_eq!(thin.last().unwrap().at, rows.last().unwrap().at);
        assert!(thin.windows(2).all(|pair| pair[0].at < pair[1].at));
        // The first bucket keeps its newest sample, still near the start of the day.
        assert!(thin.first().unwrap().at < 20_000);
    }

    #[test]
    fn stored_rows_come_back_without_a_new_measurement() {
        let root = tempfile::tempdir().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        save(root.path(), &sample(now - 86_400_000 * 8, 1)).unwrap();
        save(root.path(), &sample(now - 60_000, 40)).unwrap();
        save(root.path(), &sample(now, 55)).unwrap();
        let frame = reply(root.path());
        let ServerFrame::HostStats {
            latest,
            history,
            extra,
        } = frame
        else {
            panic!("expected host stats");
        };
        let latest = latest.expect("latest");
        assert_eq!(latest.cpu_pct, 55);
        assert_eq!(latest.at, now);
        assert!(history.iter().all(|row| row.at >= now - WINDOW_MS));
        assert!(history.iter().any(|row| row.cpu_pct == 55));
        assert!(!history.iter().any(|row| row.cpu_pct == 1));
        let extra = extra.expect("extra");
        assert_eq!(extra.hour.len(), 2);
        let details = extra.details.expect("details");
        assert!(details.cores > 0);
        assert!(details.booted_at > 0 && details.booted_at <= now);
    }
}
