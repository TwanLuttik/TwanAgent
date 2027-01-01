//! Starting and stopping the resident server.
//!
//! Windows runs it from a per-user scheduled task. When that cannot be registered, a process
//! started through WMI takes over, because Win32-OpenSSH ends its own children at logout.

use std::fs;
use std::path::Path;
use std::process::Command;
#[cfg(not(windows))]
use std::process::Stdio;
use std::time::{Duration, Instant};

use crate::error::{Error, Result};

const START_WAIT: Duration = Duration::from_secs(25);

/// How the resident server is kept up: `task`, `detached`, or empty before the first start.
pub(super) fn mode(data: &Path) -> String {
    fs::read_to_string(data.join("keepalive")).unwrap_or_default().trim().to_string()
}

fn remember(data: &Path, mode: &str) {
    let _ = fs::write(data.join("keepalive"), mode);
}

fn recorded_pid(data: &Path) -> Option<u32> {
    fs::read_to_string(data.join("serve.pid")).ok()?.trim().parse().ok()
}

fn port_open() -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], crate::LIVE_PORT));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

/// The resident process of this data folder. A reused pid belongs to some other program.
pub(super) fn running(data: &Path) -> Option<u32> {
    let pid = recorded_pid(data)?;
    (pid != std::process::id() && is_server(pid)).then_some(pid)
}

#[cfg(windows)]
fn is_server(pid: u32) -> bool {
    crate::win::image_of(pid).is_some_and(|image| {
        image
            .file_name()
            .is_some_and(|name| name.to_string_lossy().to_ascii_lowercase().starts_with("twanagent-server"))
    })
}

#[cfg(not(windows))]
fn is_server(pid: u32) -> bool {
    Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .stdin(Stdio::null())
        .output()
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).contains("twanagent-server"))
}

/// Present while the server was stopped on purpose. The scheduled task then does nothing.
const HOLD: &str = "keepalive.hold";

/// Whether a launch by the scheduled task must stay out of the way.
pub(crate) fn held(data: &Path) -> bool {
    data.join(HOLD).exists()
}

fn release(data: &Path) {
    let _ = fs::remove_file(data.join(HOLD));
}

/// Start the installed program unless it is already up. Returns how it is kept up.
pub(super) fn start(data: &Path, exe: &Path) -> Result<String> {
    release(data);
    if running(data).is_some() {
        return Ok(mode(data));
    }
    if !exe.is_file() {
        return Err(Error::NotFound("twanagent-server is not installed".into()));
    }
    if port_open() {
        return Err(Error::Other(format!(
            "port {} is used by another program, so twanagent-server cannot start",
            crate::LIVE_PORT
        )));
    }
    let _ = fs::remove_file(data.join("serve.pid"));
    crate::inbox::clear_stop(data);
    let how = launch(data, exe)?;
    remember(data, how);
    Ok(how.to_string())
}

fn wait_started(data: &Path, limit: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < limit {
        if running(data).is_some() && port_open() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

/// Stop the resident server and keep the scheduled task from starting it again.
/// Only the next `start` lifts that.
pub(super) fn stop(data: &Path) -> Result<bool> {
    if data.is_dir() {
        fs::write(data.join(HOLD), b"")?;
    }
    #[cfg(windows)]
    if mode(data) == "task" {
        if let Ok(name) = task_name() {
            let _ = schtasks(&["/Change", "/TN", &name, "/DISABLE"]);
        }
    }
    let Some(pid) = running(data) else {
        // A launch the task began just before the hold.
        #[cfg(windows)]
        if mode(data) == "task" {
            if let Ok(name) = task_name() {
                let _ = schtasks(&["/End", "/TN", &name]);
            }
        }
        return Ok(false);
    };
    #[cfg(windows)]
    {
        let _ = crate::inbox::request_stop(data);
        if !crate::win::wait_exit(pid, 4000) {
            crate::win::terminate(pid);
        }
        if mode(data) == "task" {
            if let Ok(name) = task_name() {
                let _ = schtasks(&["/End", "/TN", &name]);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").arg(pid.to_string()).stdin(Stdio::null()).output();
    }
    let started = Instant::now();
    while running(data).is_some() || port_open() {
        if started.elapsed() > Duration::from_secs(10) {
            if running(data).is_some() {
                return Err(Error::Other("twanagent-server did not stop".into()));
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = fs::remove_file(data.join("serve.pid"));
    crate::inbox::clear_stop(data);
    Ok(true)
}

#[cfg(not(windows))]
fn launch(data: &Path, exe: &Path) -> Result<&'static str> {
    let mut cmd = Command::new(exe);
    cmd.arg("--serve")
        .arg("--data")
        .arg(data)
        .current_dir(data)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = cmd.spawn()?;
    std::thread::spawn(move || child.wait());
    if wait_started(data, START_WAIT) {
        Ok("detached")
    } else {
        Err(Error::Other("twanagent-server did not start".into()))
    }
}

#[cfg(windows)]
fn launch(data: &Path, exe: &Path) -> Result<&'static str> {
    crate::win::keep_std_handles();
    if let Ok(name) = task_name() {
        // A refusal is remembered, so later starts skip straight to the fallback.
        // `ctl install` clears it and asks again.
        if mode(data) != "detached" && register(data, exe, &name).is_ok() {
            let ran = schtasks(&["/Run", "/TN", &name]).is_ok();
            if ran && wait_started(data, Duration::from_secs(15)) {
                return Ok("task");
            }
            let _ = schtasks(&["/End", "/TN", &name]);
            let _ = schtasks(&["/Delete", "/TN", &name, "/F"]);
        }
    }
    detach(data, exe)?;
    if wait_started(data, START_WAIT) {
        Ok("detached")
    } else {
        Err(Error::Other("twanagent-server did not start".into()))
    }
}

#[cfg(windows)]
fn task_name() -> Result<String> {
    Ok(format!("TwanAgent Server {}", crate::win::user_sid()?))
}

#[cfg(windows)]
fn schtasks(args: &[&str]) -> Result<String> {
    let mut cmd = Command::new(crate::win::system32("schtasks.exe"));
    cmd.args(args);
    super::run_quiet(cmd, Duration::from_secs(20))
}

#[cfg(windows)]
fn register(data: &Path, exe: &Path, name: &str) -> Result<()> {
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let xml = task_xml(&crate::win::user_sid()?, &exe.to_string_lossy(), &data.to_string_lossy(), &now);
    // schtasks reads UTF-16 with a byte order mark.
    let mut bytes = vec![0xff, 0xfe];
    bytes.extend(xml.encode_utf16().flat_map(u16::to_le_bytes));
    let file = data.join("keepalive.xml");
    fs::write(&file, bytes)?;
    let made = schtasks(&["/Create", "/TN", name, "/XML", &file.to_string_lossy(), "/F"]);
    let _ = fs::remove_file(&file);
    made.map(|_| ())
}

#[cfg(windows)]
fn detach(data: &Path, exe: &Path) -> Result<()> {
    let script = detach_script(&exe.to_string_lossy(), &data.to_string_lossy());
    let mut cmd = Command::new(crate::win::system32(r"WindowsPowerShell\v1.0\powershell.exe"));
    cmd.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &super::wire::encode_powershell(&script)]);
    let out = super::run_quiet(cmd, Duration::from_secs(30))?;
    if out.lines().any(|line| line.trim() == "started") {
        Ok(())
    } else {
        Err(Error::Other("Windows did not start twanagent-server".into()))
    }
}

#[cfg(any(windows, test))]
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Runs as this user without a stored password (S4U), from boot, with ordinary rights.
/// A boot trigger's repetition only begins after the next boot, so a time trigger starting
/// now repeats without end to bring a crashed server back. A second copy is ignored.
#[cfg(any(windows, test))]
fn task_xml(sid: &str, exe: &str, data: &str, now: &str) -> String {
    let (sid, exe, dir) = (xml_escape(sid), xml_escape(exe), xml_escape(data));
    let args = xml_escape(&format!("--serve --keepalive --data \"{}\"", data.trim_end_matches('\\')));
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>Keeps the TwanAgent server running for this user.</Description></RegistrationInfo>
<Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger><TimeTrigger><Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>{now}</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>
<Principals><Principal id="Author"><UserId>{sid}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><RunOnlyIfIdle>false</RunOnlyIfIdle><WakeToRun>false</WakeToRun><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>5</Priority><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>
<Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>{args}</Arguments><WorkingDirectory>{dir}</WorkingDirectory></Exec></Actions>
</Task>"#
    )
}

#[cfg(any(windows, test))]
fn ps_quote(text: &str) -> String {
    // PowerShell also ends a single-quoted string at typographic quotes.
    let mut out = String::from("'");
    for ch in text.chars() {
        if matches!(ch, '\'' | '\u{2018}' | '\u{2019}' | '\u{201a}' | '\u{201b}') {
            out.push(ch);
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

#[cfg(any(windows, test))]
fn detach_script(exe: &str, data: &str) -> String {
    let line = ps_quote(&format!("\"{exe}\" --serve --data \"{}\"", data.trim_end_matches('\\')));
    let dir = ps_quote(data);
    format!(
        "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';\
$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{{ShowWindow=[uint16]0}};\
$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{{CommandLine={line};CurrentDirectory={dir};ProcessStartupInformation=$s}};\
if($r.ReturnValue -ne 0){{throw ('Win32_Process.Create returned '+$r.ReturnValue)}};'started'"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_task_runs_from_boot_without_limits() {
        let xml = task_xml("S-1-5-21-1", r"C:\Users\a&b\.twanagent\bin\twanagent-server.exe", r"C:\Users\a&b\.twanagent", "2026-01-02T03:04:05Z");
        assert!(!xml.contains("<Duration>"));
        for part in [
            "<LogonType>S4U</LogonType>",
            "<RunLevel>LeastPrivilege</RunLevel>",
            "<BootTrigger>",
            "<TimeTrigger><Repetition><Interval>PT5M</Interval>",
            "<StartBoundary>2026-01-02T03:04:05Z</StartBoundary>",
            "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
            "--keepalive",
            "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
            "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
            "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
            r"C:\Users\a&amp;b\.twanagent",
        ] {
            assert!(xml.contains(part), "{part}");
        }
    }

    #[test]
    fn the_fallback_quotes_its_paths() {
        let script = detach_script(r"C:\Users\o'neil\s.exe", r"C:\Users\o'neil");
        assert!(script.contains("Win32_Process -MethodName Create"));
        assert!(script.contains(r#"'"C:\Users\o''neil\s.exe" --serve --data "C:\Users\o''neil"'"#));
    }

    #[test]
    fn a_stale_pid_is_not_running() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("serve.pid"), std::process::id().to_string()).unwrap();
        assert_eq!(running(root.path()), None);
        assert!(!held(root.path()));
        assert!(!stop(root.path()).unwrap());
        assert!(held(root.path()));
        assert!(start(root.path(), &root.path().join("missing")).is_err());
        assert!(!held(root.path()));
    }
}
