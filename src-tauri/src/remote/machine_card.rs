//! One snapshot for the cloud-machine card: size, live CPU, memory, and disk.
//! OrbStack answers from `orb` without waking a stopped machine. Anything else
//! is read over SSH, and only when the host is already up.

use std::process::Command;
use std::time::Instant;

use serde::Serialize;

use super::commands::ServerWork;
use super::config::{self, Machine};
use crate::error::Result;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MachineCard {
    pub name: String,
    pub awake: bool,
    pub cpus: u32,
    pub memory_total: u64,
    pub memory_used: Option<u64>,
    pub disk_total: u64,
    pub disk_used: Option<u64>,
    /// 0–100. Missing until a live sample lands.
    pub cpu_percent: Option<f64>,
    pub initialize_ms: Option<u64>,
    pub refresh_ms: Option<u64>,
    pub startup_ms: Option<u64>,
    pub startup_entries: Option<u32>,
    pub computer_name: String,
}

const SAMPLE: &str = r#"
cpus=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 0)
mt=$(awk '/^MemTotal:/{print $2; exit}' /proc/meminfo 2>/dev/null || echo 0)
ma=$(awk '/^MemAvailable:/{print $2; exit}' /proc/meminfo 2>/dev/null || echo 0)
disk=$(df -B1 -P / 2>/dev/null | awk 'NR==2{print $2,$3}')
line=$(awk '/^cpu /{t=0; for(i=2;i<=NF;i++) t+=$i; print t,$5; exit}' /proc/stat)
t1=${line%% *}
i1=${line##* }
sleep 0.3
line=$(awk '/^cpu /{t=0; for(i=2;i<=NF;i++) t+=$i; print t,$5; exit}' /proc/stat)
t2=${line%% *}
i2=${line##* }
pct=$(awk -v t1="${t1:-0}" -v i1="${i1:-0}" -v t2="${t2:-0}" -v i2="${i2:-0}" 'BEGIN{dt=t2-t1; di=i2-i1; if(dt<=0){print "0"; exit} p=(1-di/dt)*100; if(p<0)p=0; if(p>100)p=100; printf "%.1f", p}')
analyze=$(timeout --signal=KILL 1 systemd-analyze 2>/dev/null | head -n 1 | tr '\n' ' ')
units=$(timeout --signal=KILL 1 systemd-analyze blame --no-pager 2>/dev/null | grep -c . || true)
printf 'cpus=%s\nmem_total_kb=%s\nmem_avail_kb=%s\ndisk=%s\ncpu_pct=%s\nanalyze=%s\nunits=%s\n' "$cpus" "$mt" "$ma" "$disk" "$pct" "$analyze" "$units"
"#;

pub(super) fn load(work: &ServerWork, host: &str, port: u16) -> Result<MachineCard> {
    let computer_name = computer_name();
    let conn = super::commands::work_db(work)?;
    let saved = config::list_machines(&conn)?
        .into_iter()
        .find(|row| row.host.eq_ignore_ascii_case(host.trim()) && row.port == port);
    let name = saved
        .as_ref()
        .map(|row| row.name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| host.trim().to_string());
    let mut card = MachineCard {
        name,
        awake: false,
        cpus: 0,
        memory_total: 0,
        memory_used: None,
        disk_total: 0,
        disk_used: None,
        cpu_percent: None,
        initialize_ms: None,
        refresh_ms: None,
        startup_ms: None,
        startup_entries: None,
        computer_name,
    };
    if let Some(orb) = orb_name(host) {
        apply_orb(&mut card, orb);
        if card.awake {
            sample_into(&mut card, || orb_sample(orb));
        }
        return Ok(card);
    }
    let Some(machine) = saved else {
        return Ok(card);
    };
    if !super::commands::machine_reachable(&machine.host, machine.port) {
        return Ok(card);
    }
    card.awake = true;
    sample_into(&mut card, || ssh_sample(work, &machine));
    Ok(card)
}

fn sample_into(card: &mut MachineCard, read: impl FnOnce() -> Option<String>) {
    let started = Instant::now();
    let Some(text) = read() else {
        return;
    };
    let Some(live) = parse_sample(&text) else {
        return;
    };
    card.refresh_ms = Some(started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
    if live.cpus > 0 {
        card.cpus = live.cpus;
    }
    if live.mem_total > 0 {
        card.memory_total = live.mem_total;
        card.memory_used = Some(live.mem_used.min(live.mem_total));
    }
    if live.disk_total > 0 {
        card.disk_total = live.disk_total;
        card.disk_used = Some(live.disk_used.min(live.disk_total));
    }
    card.cpu_percent = Some(live.cpu_percent);
    card.initialize_ms = live.initialize_ms;
    card.startup_ms = live.startup_ms;
    card.startup_entries = live.startup_entries;
}

fn apply_orb(card: &mut MachineCard, name: &str) {
    let Some(info) = orb_info(name) else {
        return;
    };
    if !info.name.is_empty() {
        card.name = info.name;
    }
    card.awake = info.state.eq_ignore_ascii_case("running");
    let cpu = config_u64(&format!("machine.{name}.cpu"));
    let memory = config_u64(&format!("machine.{name}.memory_mib"));
    let disk = config_u64(&format!("machine.{name}.disk_bytes"));
    card.cpus = if cpu == 0 {
        config_u64("cpu") as u32
    } else {
        cpu as u32
    };
    let memory_mib = if memory == 0 {
        config_u64("memory_mib")
    } else {
        memory
    };
    card.memory_total = memory_mib.saturating_mul(1024 * 1024);
    card.disk_total = if disk > 0 { disk } else { info.disk_limit };
    if info.disk_used > 0 {
        card.disk_used = Some(info.disk_used);
    }
}

struct OrbInfo {
    name: String,
    state: String,
    disk_limit: u64,
    disk_used: u64,
}

fn orb_info(name: &str) -> Option<OrbInfo> {
    let text = command_stdout("orb", &["info", name, "--format", "json"])?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let record = value.get("record")?;
    Some(OrbInfo {
        name: record
            .get("name")
            .and_then(|item| item.as_str())
            .unwrap_or(name)
            .to_string(),
        state: record
            .get("state")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        disk_limit: record
            .pointer("/config/disk_limit_bytes")
            .and_then(|item| item.as_u64())
            .unwrap_or(0),
        disk_used: value
            .get("disk_size")
            .and_then(|item| item.as_u64())
            .unwrap_or(0),
    })
}

fn orb_sample(name: &str) -> Option<String> {
    command_stdout("orb", &["-m", name, "sh", "-c", SAMPLE])
}

fn ssh_sample(work: &ServerWork, machine: &Machine) -> Option<String> {
    let command = format!("sh -c {}", shell_quote(SAMPLE));
    // A running chat holds the shared session. A second connection can still read the card.
    let secret = super::commands::machine_secret(machine);
    let session = work.ssh_pool.fresh(machine, secret.as_deref()).ok()?;
    super::platform::either(
        session.as_ref(),
        || {
            let made = session.exec_channel(&super::platform::raw(&command, 6))?;
            Ok((!made.timed_out).then_some(made.stdout))
        },
        // A Mac prints an empty sample here. Only a shell that refused the script is probed.
        |out| out.as_ref().is_none_or(|text| text.contains("cpus=")),
        |host| super::windows::ctl_text(session.as_ref(), host, "sample", serde_json::json!({}), 10).map(Some),
    )
    .ok()
    .flatten()
}

fn config_u64(key: &str) -> u64 {
    command_stdout("orb", &["config", "get", key])
        .and_then(|text| text.trim().parse().ok())
        .unwrap_or(0)
}

fn command_stdout(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn computer_name() -> String {
    command_stdout("scutil", &["--get", "ComputerName"]).unwrap_or_else(|| "This Mac".into())
}

/// `<machine>@orb` is an OrbStack login. The name is the part before `@orb`.
pub fn orb_name(host: &str) -> Option<&str> {
    let name = host.trim().strip_suffix("@orb")?.trim();
    if name.is_empty() || name.contains([' ', '/', '@']) {
        return None;
    }
    Some(name)
}

fn shell_quote(script: &str) -> String {
    format!("'{}'", script.replace('\'', "'\\''"))
}

#[derive(Debug, PartialEq)]
pub struct LiveSample {
    pub cpus: u32,
    pub mem_total: u64,
    pub mem_used: u64,
    pub disk_total: u64,
    pub disk_used: u64,
    pub cpu_percent: f64,
    pub initialize_ms: Option<u64>,
    pub startup_ms: Option<u64>,
    pub startup_entries: Option<u32>,
}

pub fn parse_sample(text: &str) -> Option<LiveSample> {
    let mut cpus = 0u32;
    let mut mem_total_kb = 0u64;
    let mut mem_avail_kb = 0u64;
    let mut disk_total = 0u64;
    let mut disk_used = 0u64;
    let mut cpu_percent = None;
    let mut analyze = String::new();
    let mut units = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "cpus" => cpus = value.parse().unwrap_or(0),
            "mem_total_kb" => mem_total_kb = value.parse().unwrap_or(0),
            "mem_avail_kb" => mem_avail_kb = value.parse().unwrap_or(0),
            "disk" => {
                let mut parts = value.split_whitespace();
                disk_total = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
                disk_used = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
            }
            "cpu_pct" => cpu_percent = value.parse().ok(),
            "analyze" => analyze = value.to_string(),
            "units" => units = value.parse().ok(),
            _ => {}
        }
    }
    let mem_total = mem_total_kb.saturating_mul(1024);
    if cpus == 0 && mem_total == 0 && disk_total == 0 {
        return None;
    }
    let mem_used = mem_total.saturating_sub(mem_avail_kb.saturating_mul(1024));
    let (initialize_ms, startup_ms) = parse_boot(&analyze);
    let startup_entries = units.filter(|count| *count > 0 || startup_ms.is_some());
    Some(LiveSample {
        cpus,
        mem_total,
        mem_used,
        disk_total,
        disk_used,
        cpu_percent: cpu_percent.unwrap_or(0.0_f64).clamp(0.0, 100.0),
        initialize_ms,
        startup_ms,
        startup_entries,
    })
}

/// Kernel and firmware time is initialize. Userspace is startup.
pub fn parse_boot(line: &str) -> (Option<u64>, Option<u64>) {
    let mut init = 0u64;
    let mut init_seen = false;
    let mut startup = None;
    for part in line.split('+') {
        let Some(open) = part.rfind('(') else {
            continue;
        };
        let Some(close) = part.rfind(')') else {
            continue;
        };
        if close <= open {
            continue;
        }
        let label = part[open + 1..close].trim().to_ascii_lowercase();
        let Some(ms) = parse_duration(part[..open].trim()) else {
            continue;
        };
        if label == "userspace" {
            startup = Some(ms);
        } else if matches!(label.as_str(), "kernel" | "firmware" | "loader" | "initrd") {
            init = init.saturating_add(ms);
            init_seen = true;
        }
    }
    (init_seen.then_some(init), startup)
}

pub fn parse_duration(raw: &str) -> Option<u64> {
    let start = raw.find(|c: char| c.is_ascii_digit())?;
    let mut ms = 0f64;
    let mut seen = false;
    let mut num = String::new();
    let chars: Vec<char> = raw[start..].chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch.is_ascii_digit() || ch == '.' {
            num.push(ch);
            index += 1;
            continue;
        }
        if ch.is_whitespace() {
            index += 1;
            continue;
        }
        if num.is_empty() {
            return None;
        }
        let value: f64 = num.parse().ok()?;
        num.clear();
        seen = true;
        if chars[index..].starts_with(&['m', 'i', 'n']) {
            ms += value * 60_000.0;
            index += 3;
        } else if chars[index..].starts_with(&['m', 's']) {
            ms += value;
            index += 2;
        } else if ch == 'h' {
            ms += value * 3_600_000.0;
            index += 1;
        } else if ch == 's' {
            ms += value * 1000.0;
            index += 1;
        } else {
            return None;
        }
    }
    if !num.is_empty() || !seen {
        return None;
    }
    Some(ms.round() as u64)
}

#[cfg(test)]
mod tests {
    use super::{orb_name, parse_boot, parse_duration, parse_sample};

    #[test]
    fn reads_a_live_sample_and_boot_phases() {
        let text = "\
cpus=4
mem_total_kb=16777216
mem_avail_kb=11534336
disk=68719476736 24910810316
cpu_pct=47.2
analyze=Startup finished in 1min 42s (kernel) + 11s (userspace) = 1min 53s
units=2
";
        let live = parse_sample(text).unwrap();
        assert_eq!(live.cpus, 4);
        assert_eq!(live.mem_total, 16 * 1024 * 1024 * 1024);
        assert_eq!(live.mem_used, 5 * 1024 * 1024 * 1024);
        assert_eq!(live.disk_total, 68_719_476_736);
        assert_eq!(live.disk_used, 24_910_810_316);
        assert!((live.cpu_percent - 47.2).abs() < 0.01);
        assert_eq!(live.initialize_ms, Some(102_000));
        assert_eq!(live.startup_ms, Some(11_000));
        assert_eq!(live.startup_entries, Some(2));
    }

    #[test]
    fn boot_line_adds_firmware_into_initialize() {
        let (init, startup) = parse_boot(
            "Startup finished in 4.5s (firmware) + 1.5s (loader) + 2s (kernel) + 5.2s (userspace)",
        );
        assert_eq!(init, Some(8_000));
        assert_eq!(startup, Some(5_200));
        assert_eq!(parse_duration("1h 2min 3.5s"), Some(3_723_500));
        assert_eq!(parse_boot("nothing here"), (None, None));
    }

    #[test]
    fn orb_host_is_the_machine_name() {
        assert_eq!(orb_name("twanagent@orb"), Some("twanagent"));
        assert_eq!(orb_name("10.0.0.8"), None);
        assert_eq!(orb_name("@orb"), None);
        assert_eq!(orb_name("bad name@orb"), None);
    }

    #[test]
    fn a_blank_sample_is_not_usage() {
        assert!(parse_sample("cpus=0\nmem_total_kb=0\ndisk=\n").is_none());
    }
}
