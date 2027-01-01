//! Which system and shell answer on the other end of an SSH login.
//!
//! The SSH banner is only a hint. The answer comes from a probe after login, is kept on the
//! session, and is saved on the machine row.
//!
//! Use [`detect`] when the answer is needed up front. Use [`either`] to run the usual Unix
//! script first, so a Unix host pays for no extra round trip.

use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};

use super::ssh::{self, ExecRequest, ExecResult, SshSession};
use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Unix,
    Windows,
}

/// The shell sshd hands a command to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    Posix,
    Cmd,
    PowerShell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Platform {
    pub os: Os,
    pub shell: Shell,
}

impl Platform {
    pub const UNIX: Self = Self { os: Os::Unix, shell: Shell::Posix };

    pub fn windows(shell: Shell) -> Self {
        Self { os: Os::Windows, shell }
    }

    pub fn is_windows(self) -> bool {
        self.os == Os::Windows
    }

    fn columns(self) -> (&'static str, &'static str) {
        let os = match self.os {
            Os::Unix => "unix",
            Os::Windows => "windows",
        };
        let shell = match self.shell {
            Shell::Posix => "posix",
            Shell::Cmd => "cmd",
            Shell::PowerShell => "powershell",
        };
        (os, shell)
    }

    fn from_columns(os: &str, shell: &str) -> Option<Self> {
        match (os, shell) {
            ("unix", _) => Some(Self::UNIX),
            ("windows", "cmd") => Some(Self::windows(Shell::Cmd)),
            ("windows", "powershell") => Some(Self::windows(Shell::PowerShell)),
            _ => None,
        }
    }
}

/// What one connection knows about its host.
#[derive(Default)]
pub struct HostCache {
    banner: String,
    saved: Option<Platform>,
    machine_id: String,
    found: Mutex<Option<Platform>>,
}

impl HostCache {
    pub fn new(banner: String, machine_id: &str) -> Self {
        let saved = with_db(machine_id, |conn| load(conn, machine_id)).flatten();
        Self { banner, saved, machine_id: machine_id.into(), found: Mutex::new(None) }
    }

    #[cfg(test)]
    pub fn fake(banner: &str, saved: Option<Platform>) -> Self {
        Self { banner: banner.into(), saved, ..Self::default() }
    }

    fn found(&self) -> Option<Platform> {
        *self.found.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn settle(&self, platform: Platform) {
        *self.found.lock().unwrap_or_else(|err| err.into_inner()) = Some(platform);
        if self.saved != Some(platform) {
            with_db(&self.machine_id, |conn| save(conn, &self.machine_id, platform));
        }
    }

    pub fn is_windows(&self) -> bool {
        self.found().map_or_else(|| self.suspects_windows(), Platform::is_windows)
    }

    fn suspects_windows(&self) -> bool {
        banner_hints_windows(&self.banner) || self.saved.is_some_and(Platform::is_windows)
    }
}

fn with_db<T>(machine_id: &str, work: impl FnOnce(&Connection) -> Result<T>) -> Option<T> {
    let dir = crate::state::app_data_dir();
    if machine_id.is_empty() || dir.as_os_str().is_empty() {
        return None;
    }
    let conn = crate::appdb::open(&dir).ok()?;
    work(&conn).ok()
}

pub fn load(conn: &Connection, machine_id: &str) -> Result<Option<Platform>> {
    let row: Option<(String, String)> = conn
        .query_row("SELECT os, shell FROM machines WHERE id = ?1", [machine_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    Ok(row.and_then(|(os, shell)| Platform::from_columns(&os, &shell)))
}

pub fn save(conn: &Connection, machine_id: &str, platform: Platform) -> Result<()> {
    let (os, shell) = platform.columns();
    conn.execute(
        "UPDATE machines SET os = ?1, shell = ?2 WHERE id = ?3",
        params![os, shell, machine_id],
    )?;
    Ok(())
}

/// The `SSH-2.0-…` line in the first bytes a server sends.
pub fn banner_in(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .lines()
        .find(|line| line.starts_with("SSH-"))
        .map(|line| line.trim().chars().take(255).collect())
        .unwrap_or_default()
}

pub fn banner_hints_windows(banner: &str) -> bool {
    banner.to_ascii_lowercase().contains("windows")
}

/// cmd expands the first word, PowerShell the second, and a POSIX shell neither.
const PROBE: &str = "echo %OS% $env:OS";
const CONFIRM: &str = "cmd /d /c ver";

fn shell_from_probe(stdout: &str) -> Option<Shell> {
    let words: Vec<&str> = stdout.split_whitespace().collect();
    let at = words.iter().position(|word| word.eq_ignore_ascii_case("Windows_NT"))?;
    if words.get(at + 1).is_some_and(|next| next.eq_ignore_ascii_case("$env:OS")) {
        Some(Shell::Cmd)
    } else if at > 0 && words[at - 1].eq_ignore_ascii_case("%OS%") {
        Some(Shell::PowerShell)
    } else {
        None
    }
}

fn confirms_windows(stdout: &str) -> bool {
    let lower = stdout.to_ascii_lowercase();
    lower.contains("microsoft") && lower.contains("windows")
}

pub fn raw(command: &str, timeout_secs: u64) -> ExecRequest {
    ExecRequest { cwd: "/".into(), command: command.into(), timeout_secs }
}

/// The platform already settled for this session, without asking the host.
pub fn known(session: &dyn SshSession) -> Option<Platform> {
    match session.host_cache() {
        Some(cache) => cache.found(),
        None => Some(Platform::UNIX),
    }
}

/// Ask the host once per session.
pub fn detect(session: &dyn SshSession) -> Result<Platform> {
    let Some(cache) = session.host_cache() else {
        return Ok(Platform::UNIX);
    };
    if let Some(found) = cache.found() {
        return Ok(found);
    }
    let asked = session.exec_channel(&raw(PROBE, 15))?;
    if asked.timed_out {
        return Err(Error::Other("timed out asking the machine which system it runs".into()));
    }
    let platform = match shell_from_probe(&asked.stdout) {
        Some(shell) => {
            let ver = session.exec_channel(&raw(CONFIRM, 15))?;
            if ver.timed_out {
                return Err(Error::Other("timed out asking the machine which system it runs".into()));
            }
            if confirms_windows(&ver.stdout) { Platform::windows(shell) } else { Platform::UNIX }
        }
        None => Platform::UNIX,
    };
    cache.settle(platform);
    Ok(platform)
}

/// The Windows platform when this host is known or suspected to be one. A host that looks
/// like Unix is not probed here.
pub fn windows_hint(session: &dyn SshSession) -> Result<Option<Platform>> {
    let Some(cache) = session.host_cache() else {
        return Ok(None);
    };
    let platform = match cache.found() {
        Some(found) => found,
        None if cache.suspects_windows() => detect(session)?,
        None => Platform::UNIX,
    };
    Ok(platform.is_windows().then_some(platform))
}

/// A Unix script ran. Remember that, unless the output says this is a POSIX layer on Windows.
pub fn note_unix(session: &dyn SshSession) {
    if let Some(cache) = session.host_cache() {
        if cache.found().is_none() {
            cache.settle(Platform::UNIX);
        }
    }
}

/// After a Unix script failed: the Windows platform when that explains it.
pub fn windows_after_failure(session: &dyn SshSession) -> Option<Platform> {
    let cache = session.host_cache()?;
    if cache.saved == Some(Platform::UNIX) && !cache.suspects_windows() {
        return None;
    }
    detect(session).ok().filter(|platform| platform.is_windows())
}

/// `uname` output from Git Bash, MSYS, or Cygwin on a Windows host.
pub fn looks_like_windows_layer(stdout: &str) -> bool {
    let lower = stdout.to_ascii_lowercase();
    ["mingw", "msys", "cygwin", "windows_nt"].iter().any(|mark| lower.contains(mark))
}

/// Run `unix`, or `windows` on a Windows host. `valid` says whether Unix output is usable.
/// A Unix host that answers normally sees exactly the one command it always did.
pub fn either<T>(
    session: &dyn SshSession,
    unix: impl FnOnce() -> Result<T>,
    valid: impl FnOnce(&T) -> bool,
    windows: impl FnOnce(Platform) -> Result<T>,
) -> Result<T> {
    if let Some(platform) = windows_hint(session)? {
        return windows(platform);
    }
    let tried = unix();
    if tried.as_ref().is_ok_and(valid) {
        note_unix(session);
        return tried;
    }
    match windows_after_failure(session) {
        Some(platform) => windows(platform),
        None => tried,
    }
}

pub fn succeeded(made: &ExecResult) -> bool {
    ssh::command_succeeded(made.exit_code, made.timed_out)
}

#[cfg(test)]
pub mod testing {
    use super::*;

    type Answer = Box<dyn Fn(&str, &[u8]) -> (i32, Vec<u8>) + Send + Sync>;

    pub struct FakeHost {
        pub cache: HostCache,
        pub calls: Mutex<Vec<(String, Vec<u8>)>>,
        answer: Answer,
    }

    impl FakeHost {
        pub fn new(cache: HostCache, answer: impl Fn(&str, &[u8]) -> (i32, Vec<u8>) + Send + Sync + 'static) -> Self {
            Self { cache, calls: Mutex::default(), answer: Box::new(answer) }
        }

        /// A Windows host with this shell. Other commands go to `answer`.
        pub fn windows(
            banner: &str,
            shell: Shell,
            answer: impl Fn(&str, &[u8]) -> (i32, Vec<u8>) + Send + Sync + 'static,
        ) -> Self {
            Self::new(HostCache::fake(banner, None), move |command, stdin| match command {
                PROBE if shell == Shell::Cmd => (0, b"Windows_NT $env:OS\r\n".to_vec()),
                PROBE => (0, b"%OS%\r\nWindows_NT\r\n".to_vec()),
                CONFIRM => (0, b"\r\nMicrosoft Windows [Version 10.0.22631.1]\r\n".to_vec()),
                _ => answer(command, stdin),
            })
        }

        pub fn commands(&self) -> Vec<String> {
            self.calls.lock().unwrap().iter().map(|(command, _)| command.clone()).collect()
        }
    }

    impl SshSession for FakeHost {
        fn exec_channel(&self, request: &ExecRequest) -> Result<ExecResult> {
            self.exec_with_stdin(request, &[], &mut |_| {})
        }
        fn alive(&self) -> bool {
            true
        }
        fn exec_with_stdin(&self, request: &ExecRequest, stdin: &[u8], _: &mut dyn FnMut(u64)) -> Result<ExecResult> {
            self.calls.lock().unwrap().push((request.command.clone(), stdin.to_vec()));
            let (code, out) = (self.answer)(&request.command, stdin);
            Ok(ExecResult {
                stdout: String::from_utf8_lossy(&out).into_owned(),
                stderr: String::new(),
                stdout_bytes: out,
                exit_code: Some(code),
                timed_out: false,
            })
        }
        fn host_cache(&self) -> Option<&HostCache> {
            Some(&self.cache)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::FakeHost;
    use super::*;

    const BANNER: &str = "SSH-2.0-OpenSSH_for_Windows_9.5";

    #[test]
    fn the_probe_tells_shells_apart() {
        assert_eq!(shell_from_probe("Windows_NT $env:OS\r\n"), Some(Shell::Cmd));
        assert_eq!(shell_from_probe("%OS%\r\nWindows_NT\r\n"), Some(Shell::PowerShell));
        assert_eq!(shell_from_probe("%OS% :OS\n"), None);
        assert!(confirms_windows("Microsoft Windows [Version 10.0.19045]"));
        assert!(!confirms_windows("sh: cmd: not found"));
        assert_eq!(banner_in(format!("hello\r\n{BANNER}\r\n\0").as_bytes()), BANNER);
    }

    #[test]
    fn detection_is_cached_per_session() {
        let host = FakeHost::windows(BANNER, Shell::PowerShell, |_, _| (1, vec![]));
        assert_eq!(known(&host), None);
        let want = Platform::windows(Shell::PowerShell);
        assert_eq!(detect(&host).unwrap(), want);
        assert_eq!(detect(&host).unwrap(), want);
        assert_eq!(host.commands().len(), 2);
    }

    #[test]
    fn the_banner_alone_decides_nothing() {
        let host = FakeHost::new(HostCache::fake(BANNER, None), |_, _| (0, b"%OS% :OS\n".to_vec()));
        assert_eq!(windows_hint(&host).unwrap(), None);
        assert_eq!(known(&host), Some(Platform::UNIX));
    }

    #[test]
    fn unix_hosts_are_not_probed() {
        let host = FakeHost::new(HostCache::fake("SSH-2.0-OpenSSH_9.6", None), |_, _| (1, vec![]));
        assert_eq!(either(&host, || Ok(1), |_| true, |_| Ok(2)).unwrap(), 1);
        assert!(either::<i32>(&host, || Err(Error::Other("no".into())), |_| true, |_| Ok(2)).is_err());
        assert!(host.commands().is_empty());
    }

    #[test]
    fn a_hidden_banner_is_caught_after_the_unix_script_fails() {
        let host = FakeHost::windows("SSH-2.0-custom", Shell::Cmd, |_, _| (1, vec![]));
        assert_eq!(either(&host, || Err(Error::Other("no".into())), |_| true, |_| Ok(2)).unwrap(), 2);
    }

    #[test]
    fn the_platform_is_saved_per_machine() {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::appdb::open(dir.path()).unwrap();
        let machine = super::super::config::insert_machine(
            &conn,
            super::super::config::NewMachine {
                name: "box".into(),
                user: "dev".into(),
                host: "example.com".into(),
                port: 22,
                auth: super::super::config::AuthMethod::Agent,
                key_path: None,
            },
        )
        .unwrap();
        assert_eq!(load(&conn, &machine.id).unwrap(), None);
        save(&conn, &machine.id, Platform::windows(Shell::Cmd)).unwrap();
        assert_eq!(load(&conn, &machine.id).unwrap(), Some(Platform::windows(Shell::Cmd)));
    }
}
