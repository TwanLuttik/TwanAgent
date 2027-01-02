//! Listening TCP ports opened by agent commands or an in-app terminal.
//!
//! A background command's launcher exits on purpose. Its session id is what still
//! ties the server to that command, so ownership follows the session, not only the parent.

use std::collections::{HashMap, HashSet};
use std::process::Command;

use serde::Serialize;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

use crate::error::{Error, Result};
use crate::process::WindowlessCommand;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ListeningPort {
    pub port: u16,
    pub pid: u32,
    pub name: String,
    pub label: String,
    /// Agent command that opened the port. Empty when an in-app terminal owns it.
    /// Stopping the port closes that conversation's terminal.
    pub command_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RawListener {
    pid: u32,
    port: u16,
    name: String,
}

#[derive(Debug, Clone)]
struct ProcSnap {
    pid: u32,
    ppid: u32,
    /// Unix session id. Zero when this platform has no session, or the id could not be read.
    sid: u32,
    name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PortRoot {
    pid: u32,
    label: String,
    command_id: String,
}

fn current_roots() -> Vec<PortRoot> {
    let mut roots: Vec<PortRoot> = crate::pty::pty_port_roots()
        .into_iter()
        .filter(|(pid, _)| *pid != 0)
        .map(|(pid, label)| PortRoot {
            pid,
            label,
            command_id: String::new(),
        })
        .collect();
    // A command label wins when the same pid is also a terminal shell.
    for (pid, label, command_id) in crate::workspace::cmd::command_port_roots() {
        if pid == 0 {
            continue;
        }
        if let Some(root) = roots.iter_mut().find(|root| root.pid == pid) {
            root.label = label;
            if !command_id.is_empty() {
                root.command_id = command_id;
            }
        } else {
            roots.push(PortRoot {
                pid,
                label,
                command_id,
            });
        }
    }
    roots
}

fn collect_listening_ports() -> Result<Vec<ListeningPort>> {
    let roots = current_roots();
    if roots.is_empty() {
        return Ok(Vec::new());
    }
    let procs = read_processes();
    // An empty snapshot means the process list failed. Do not forget live commands.
    if procs.is_empty() {
        return Ok(Vec::new());
    }
    let ports = owned_listeners(&read_owned_listeners(&procs, &roots), &procs, &roots);
    crate::workspace::cmd::release_dead_command_roots(&alive_ids(&procs));
    Ok(ports)
}

/// Stop the process bound to a port we currently list. Any other pid is refused.
/// A port opened by an agent command also stops that command, so its conversation terminal closes.
pub fn halt_listening_port(pid: u32) -> Result<()> {
    if pid == 0 {
        return Err(Error::Other("that port is no longer open".into()));
    }
    let command_id = collect_listening_ports()?
        .into_iter()
        .find(|row| row.pid == pid)
        .map(|row| row.command_id)
        .ok_or_else(|| Error::Other("that port is no longer open".into()))?;
    terminate_pid(pid)?;
    if !command_id.is_empty() {
        crate::workspace::cmd::stop_command(&command_id)?;
    }
    Ok(())
}

#[cfg(all(test, unix))]
fn list_for_roots(roots: &[PortRoot]) -> Result<Vec<ListeningPort>> {
    if roots.is_empty() {
        return Ok(Vec::new());
    }
    let procs = read_processes();
    Ok(owned_listeners(&read_owned_listeners(&procs, roots), &procs, roots))
}

fn owned_listeners(
    listeners: &[RawListener],
    procs: &[ProcSnap],
    roots: &[PortRoot],
) -> Vec<ListeningPort> {
    let proc_by_pid: HashMap<u32, &ProcSnap> = procs.iter().map(|proc| (proc.pid, proc)).collect();
    let roots_by_pid: HashMap<u32, &PortRoot> = roots.iter().map(|root| (root.pid, root)).collect();
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for listener in listeners {
        if listener.pid == 0 || listener.port == 0 || !seen.insert((listener.pid, listener.port)) {
            continue;
        }
        let Some(owner) = owner_of(listener.pid, &proc_by_pid, &roots_by_pid) else {
            continue;
        };
        let name = if !listener.name.is_empty() {
            listener.name.clone()
        } else {
            proc_by_pid
                .get(&listener.pid)
                .map(|proc| proc.name.clone())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| "process".into())
        };
        rows.push(ListeningPort {
            port: listener.port,
            pid: listener.pid,
            name,
            label: owner.label.clone(),
            command_id: owner.command_id.clone(),
        });
    }
    rows.sort_by(|a, b| a.port.cmp(&b.port).then(a.pid.cmp(&b.pid)));
    rows
}

/// The listener itself, its session, or a parent that is still one of our processes.
fn owner_of<'a>(
    pid: u32,
    procs: &HashMap<u32, &ProcSnap>,
    roots: &HashMap<u32, &'a PortRoot>,
) -> Option<&'a PortRoot> {
    if let Some(root) = roots.get(&pid) {
        return Some(*root);
    }
    if let Some(proc) = procs.get(&pid) {
        if proc.sid != 0 {
            if let Some(root) = roots.get(&proc.sid) {
                return Some(*root);
            }
        }
    }
    let mut cursor = pid;
    for _ in 0..64 {
        let ppid = procs.get(&cursor).map(|proc| proc.ppid).unwrap_or(0);
        if ppid == 0 || ppid == cursor {
            return None;
        }
        if let Some(root) = roots.get(&ppid) {
            return Some(*root);
        }
        cursor = ppid;
    }
    None
}

fn alive_ids(procs: &[ProcSnap]) -> HashSet<u32> {
    let mut alive = HashSet::new();
    for proc in procs {
        alive.insert(proc.pid);
        if proc.sid != 0 {
            alive.insert(proc.sid);
        }
    }
    alive
}

fn read_processes() -> Vec<ProcSnap> {
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    system
        .processes()
        .iter()
        .map(|(pid, proc)| ProcSnap {
            pid: pid.as_u32(),
            ppid: proc.parent().map(Pid::as_u32).unwrap_or(0),
            sid: proc_session(proc),
            name: proc.name().to_string_lossy().into_owned(),
        })
        .collect()
}

fn proc_session(proc: &sysinfo::Process) -> u32 {
    // A Windows session is the whole login. Matching it would list every port on the machine.
    #[cfg(unix)]
    {
        proc.session_id().map(Pid::as_u32).unwrap_or(0)
    }
    #[cfg(not(unix))]
    {
        let _ = proc;
        0
    }
}

/// Past this many processes, one scan of the whole machine is the safer ask.
#[cfg(any(not(windows), test))]
const SCOPED_PID_LIMIT: usize = 200;

/// Every live process whose listener `owned_listeners` would keep.
#[cfg(any(not(windows), test))]
fn owned_pids(procs: &[ProcSnap], roots: &[PortRoot]) -> Vec<u32> {
    let proc_by_pid: HashMap<u32, &ProcSnap> = procs.iter().map(|proc| (proc.pid, proc)).collect();
    let roots_by_pid: HashMap<u32, &PortRoot> = roots.iter().map(|root| (root.pid, root)).collect();
    let mut pids: Vec<u32> = procs
        .iter()
        .map(|proc| proc.pid)
        .filter(|pid| owner_of(*pid, &proc_by_pid, &roots_by_pid).is_some())
        // A root started after the snapshot still owns its own listener.
        .chain(roots.iter().map(|root| root.pid))
        .filter(|pid| *pid != 0)
        .collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// Listeners that may belong to these roots. `lsof` is much cheaper when it only
/// looks at our own processes. `netstat` has no such filter.
fn read_owned_listeners(procs: &[ProcSnap], roots: &[PortRoot]) -> Vec<RawListener> {
    #[cfg(windows)]
    {
        let _ = (procs, roots);
        read_listeners()
    }
    #[cfg(not(windows))]
    {
        let pids = owned_pids(procs, roots);
        if pids.is_empty() {
            return Vec::new();
        }
        if pids.len() > SCOPED_PID_LIMIT {
            return read_listeners();
        }
        let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        // `lsof` exits nonzero when one of these has no listener, so only its output counts.
        let Ok(output) = Command::new("lsof")
            .args(["-a", "-p", &list, "+c", "0", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])
            .hide_console_window()
            .output()
        else {
            return Vec::new();
        };
        parse_lsof(&String::from_utf8_lossy(&output.stdout))
    }
}

fn read_listeners() -> Vec<RawListener> {
    #[cfg(windows)]
    {
        let Ok(output) = Command::new("netstat")
            .args(["-ano", "-p", "TCP"])
            .hide_console_window()
            .output()
        else {
            return Vec::new();
        };
        parse_netstat(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(not(windows))]
    {
        let Ok(output) = Command::new("lsof")
            .args(["+c", "0", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])
            .hide_console_window()
            .output()
        else {
            return Vec::new();
        };
        parse_lsof(&String::from_utf8_lossy(&output.stdout))
    }
}

#[cfg(any(not(windows), test))]
fn parse_lsof(text: &str) -> Vec<RawListener> {
    let mut pid = 0u32;
    let mut name = String::new();
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for line in text.lines() {
        let mut chars = line.chars();
        let Some(kind) = chars.next() else {
            continue;
        };
        let rest = chars.as_str().trim();
        match kind {
            'p' => pid = rest.parse().unwrap_or(0),
            'c' => name = rest.to_string(),
            'n' => {
                let Some(port) = port_from_address(rest) else {
                    continue;
                };
                if pid != 0 && seen.insert((pid, port)) {
                    rows.push(RawListener {
                        pid,
                        port,
                        name: name.clone(),
                    });
                }
            }
            _ => {}
        }
    }
    rows
}

#[cfg(any(windows, test))]
fn parse_netstat(text: &str) -> Vec<RawListener> {
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let Ok(pid) = cols[4].parse::<u32>() else {
            continue;
        };
        let Some(port) = port_from_address(cols[1]) else {
            continue;
        };
        if pid != 0 && seen.insert((pid, port)) {
            rows.push(RawListener {
                pid,
                port,
                name: String::new(),
            });
        }
    }
    rows
}

/// `*:3000`, `127.0.0.1:5173`, and `[::1]:5173` all end in the port.
fn port_from_address(name: &str) -> Option<u16> {
    let address = name.split_whitespace().next().unwrap_or(name);
    let port = address.rsplit_once(':')?.1;
    port.parse().ok().filter(|port: &u16| *port != 0)
}

fn terminate_pid(pid: u32) -> Result<()> {
    #[cfg(unix)]
    {
        let rc = unsafe { libc::kill(pid as i32, libc::SIGTERM) };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            return Ok(());
        }
        Err(Error::Other(format!("could not stop process {pid}: {err}")))
    }
    #[cfg(not(unix))]
    {
        let status = Command::new("taskkill")
            .args(["/PID", &pid.to_string()])
            .hide_console_window()
            .status()
            .map_err(|err| Error::Other(format!("could not stop process {pid}: {err}")))?;
        if status.success() {
            Ok(())
        } else {
            Err(Error::Other(format!("could not stop process {pid}")))
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_listening_ports() -> Result<Vec<ListeningPort>> {
    crate::workspace::off_main(collect_listening_ports).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn stop_listening_port(pid: u32) -> Result<()> {
    crate::workspace::off_main(move || halt_listening_port(pid)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc(pid: u32, ppid: u32, sid: u32, name: &str) -> ProcSnap {
        ProcSnap {
            pid,
            ppid,
            sid,
            name: name.into(),
        }
    }

    fn root(pid: u32, label: &str) -> PortRoot {
        PortRoot {
            pid,
            label: label.into(),
            command_id: String::new(),
        }
    }

    fn command_root(pid: u32, label: &str, command_id: &str) -> PortRoot {
        PortRoot {
            pid,
            label: label.into(),
            command_id: command_id.into(),
        }
    }

    #[test]
    fn lsof_keeps_one_row_when_ipv4_and_ipv6_share_a_port() {
        let text = "p42\ncnode\nn*:3000\nn[::1]:3000\np7\ncssh\nn127.0.0.1:22\n";
        let rows = parse_lsof(text);
        assert_eq!(
            rows,
            vec![
                RawListener {
                    pid: 42,
                    port: 3000,
                    name: "node".into(),
                },
                RawListener {
                    pid: 7,
                    port: 22,
                    name: "ssh".into(),
                },
            ]
        );
    }

    #[test]
    fn netstat_keeps_listening_tcp_rows_only() {
        let text = "\
  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       42
  TCP    [::]:3000              [::]:0                 LISTENING       42
  TCP    127.0.0.1:5173         0.0.0.0:0              ESTABLISHED     9
  UDP    0.0.0.0:53             *:*                                    4
";
        assert_eq!(
            parse_netstat(text),
            vec![RawListener {
                pid: 42,
                port: 3000,
                name: String::new(),
            }]
        );
    }

    #[test]
    fn a_detached_session_owns_the_listener_after_its_leader_exits() {
        let listeners = vec![RawListener {
            pid: 50,
            port: 3000,
            name: "node".into(),
        }];
        // The launcher pid is 10. It has exited, so it is not in the process list.
        // The server was reparented and kept that session.
        let procs = vec![proc(50, 1, 10, "node")];
        let rows = owned_listeners(
            &listeners,
            &procs,
            &[command_root(10, "npm run dev", "cmd-dev")],
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].port, 3000);
        assert_eq!(rows[0].pid, 50);
        assert_eq!(rows[0].label, "npm run dev");
        assert_eq!(rows[0].command_id, "cmd-dev");
    }

    #[test]
    fn a_child_that_left_the_session_still_belongs_to_the_terminal() {
        let listeners = vec![RawListener {
            pid: 80,
            port: 5173,
            name: "node".into(),
        }];
        // 80 called setsid, so its session is itself. Its parent is still the shell.
        let procs = vec![proc(70, 1, 70, "zsh"), proc(80, 70, 80, "node")];
        let rows = owned_listeners(&listeners, &procs, &[root(70, "Terminal")]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].label, "Terminal");
        assert_eq!(rows[0].port, 5173);
        assert_eq!(rows[0].command_id, "");
    }

    #[test]
    fn someone_elses_listener_stays_off_the_list() {
        let listeners = vec![
            RawListener {
                pid: 50,
                port: 3000,
                name: "node".into(),
            },
            RawListener {
                pid: 90,
                port: 8080,
                name: "caddy".into(),
            },
        ];
        let procs = vec![proc(50, 1, 10, "node"), proc(90, 1, 90, "caddy")];
        let rows = owned_listeners(&listeners, &procs, &[root(10, "npm run dev")]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].port, 3000);
    }

    #[test]
    fn only_owned_processes_are_asked_for_listeners() {
        let procs = vec![
            proc(50, 1, 10, "node"),
            proc(70, 1, 70, "zsh"),
            proc(80, 70, 80, "vite"),
            proc(90, 1, 90, "caddy"),
        ];
        let roots = [root(10, "npm run dev"), root(70, "Terminal")];
        assert_eq!(owned_pids(&procs, &roots), vec![10, 50, 70, 80]);
    }

    #[cfg(unix)]
    #[test]
    fn a_scoped_scan_finds_what_a_full_scan_finds() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let roots = [root(std::process::id(), "test")];
        let procs = read_processes();
        let scoped = owned_listeners(&read_owned_listeners(&procs, &roots), &procs, &roots);
        let full = owned_listeners(&read_listeners(), &procs, &roots);
        assert!(scoped.iter().any(|row| row.port == port));
        assert!(full.iter().any(|row| row.port == port));
    }

    #[cfg(unix)]
    #[test]
    fn a_live_session_shows_its_port_and_stop_refuses_an_untracked_pid() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let script = format!(
            "import socket,time\ns=socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', {port}))\ns.listen(1)\ntime.sleep(30)\n"
        );
        let mut cmd = Command::new("python3");
        cmd.arg("-c").arg(script);
        unsafe {
            use std::os::unix::process::CommandExt;
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().expect("python3");
        let pid = child.id();
        struct Kill(std::process::Child);
        impl Drop for Kill {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let mut child = Kill(child);
        let roots = [root(pid, "python server")];
        let mut found = false;
        for _ in 0..40 {
            let rows = list_for_roots(&roots).unwrap_or_default();
            if rows
                .iter()
                .any(|row| row.port == port && row.pid == pid && row.label == "python server")
            {
                found = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(found, "listener on {port} did not appear");
        assert!(halt_listening_port(pid).is_err());
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "untracked stop killed the process"
        );
    }
}
