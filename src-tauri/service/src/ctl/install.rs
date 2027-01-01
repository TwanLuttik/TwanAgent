//! Swap a staged program into `<data>/bin` and put the old one back when the new one fails.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::error::{Error, Result};

pub(super) trait Lifecycle {
    /// The version `exe --version` prints.
    fn check(&self, exe: &Path) -> Result<String>;
    fn running(&self) -> bool;
    fn stop(&self) -> Result<()>;
    fn start(&self, exe: &Path) -> Result<String>;
}

pub(super) struct Live<'a>(pub &'a Path);

impl Lifecycle for Live<'_> {
    fn check(&self, exe: &Path) -> Result<String> {
        let mut cmd = std::process::Command::new(exe);
        cmd.arg("--version");
        let out = super::run_quiet(cmd, Duration::from_secs(20))?;
        out.trim()
            .strip_prefix("twanagent-server ")
            .map(|version| version.trim().to_string())
            .ok_or_else(|| Error::Other("it did not report a version".into()))
    }
    fn running(&self) -> bool {
        super::keepalive::running(self.0).is_some()
    }
    fn stop(&self) -> Result<()> {
        super::keepalive::stop(self.0).map(|_| ())
    }
    fn start(&self, exe: &Path) -> Result<String> {
        super::keepalive::start(self.0, exe)
    }
}

pub(super) fn installed_exe(data: &Path) -> PathBuf {
    data.join("bin").join(format!("twanagent-server{}", std::env::consts::EXE_SUFFIX))
}

fn sidecar(exe: &Path) -> PathBuf {
    let mut name = exe.as_os_str().to_os_string();
    name.push(".version");
    PathBuf::from(name)
}

fn aside(exe: &Path, tag: &str) -> PathBuf {
    exe.with_file_name(format!(
        "twanagent-server.{tag}-{}{}",
        uuid::Uuid::new_v4().simple(),
        std::env::consts::EXE_SUFFIX
    ))
}

/// Antivirus and a process that just exited can hold a file for a moment.
fn retry<T>(mut work: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut tries = 0;
    loop {
        match work() {
            Ok(done) => return Ok(done),
            Err(err) if tries >= 20 || err.kind() == std::io::ErrorKind::NotFound => return Err(err),
            Err(_) => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }
}

/// Remove leftovers of earlier installs. One still in use stays for next time.
fn sweep(bin: &Path, keep: &Path) {
    for entry in fs::read_dir(bin).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let leftover = ["twanagent-server.old-", "twanagent-server.new-", "twanagent-server.stage-"]
            .iter()
            .any(|prefix| name.starts_with(prefix));
        if leftover && entry.path().file_name() != keep.file_name() {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub(super) struct Installed {
    pub version: String,
    pub keepalive: String,
}

pub(super) fn install(
    data: &Path,
    source: &Path,
    wanted: &str,
    sha256: &str,
    life: &dyn Lifecycle,
) -> Result<Installed> {
    let exe = installed_exe(data);
    let bin = data.join("bin");
    fs::create_dir_all(&bin)?;
    let bytes = fs::read(source)?;
    if !sha256.is_empty() && !super::sha256_hex(&bytes).eq_ignore_ascii_case(sha256.trim()) {
        return Err(Error::Other("the copied program does not match its checksum".into()));
    }
    if super::wire::mark_in(&bytes).is_none() {
        return Err(Error::Other("this twanagent-server has no ctl support".into()));
    }
    let left = |why: String| {
        Error::Other(format!(
            "twanagent-server {wanted} cannot run on this machine, so the server there was left alone. {why}"
        ))
    };
    let version = life.check(source).map_err(|err| left(err.to_string()))?;
    if !wanted.is_empty() && version != wanted.trim() {
        return Err(left(format!("It reports {version}.")));
    }

    // The staged program is usually the one running this, so a copy goes into place.
    let fresh = aside(&exe, "new");
    fs::write(&fresh, &bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fresh, fs::Permissions::from_mode(0o755))?;
    }
    drop(bytes);

    let was_running = life.running();
    let old_sidecar = fs::read(sidecar(&exe)).ok();
    let old_mode = fs::read(data.join("keepalive")).ok();
    if let Err(err) = life.stop() {
        let _ = fs::remove_file(&fresh);
        return Err(err);
    }
    let old = aside(&exe, "old");
    let had_old = exe.exists();
    let restore = || {
        match &old_mode {
            Some(mode) => drop(fs::write(data.join("keepalive"), mode)),
            None => drop(fs::remove_file(data.join("keepalive"))),
        }
        match &old_sidecar {
            Some(text) => drop(fs::write(sidecar(&exe), text)),
            None => drop(fs::remove_file(sidecar(&exe))),
        }
        if had_old && was_running {
            let _ = life.start(&exe);
        }
    };
    if had_old {
        if let Err(err) = retry(|| fs::rename(&exe, &old)) {
            let _ = fs::remove_file(&fresh);
            restore();
            return Err(Error::Other(format!("could not move the old server aside: {err}")));
        }
    }
    let swapped = (|| {
        retry(|| fs::rename(&fresh, &exe))?;
        fs::write(sidecar(&exe), format!("twanagent-server {version}\n"))?;
        // Each install asks for a scheduled task again.
        let _ = fs::remove_file(data.join("keepalive"));
        life.start(&exe)
    })();
    match swapped {
        Ok(keepalive) => {
            sweep(&bin, source);
            Ok(Installed { version, keepalive })
        }
        Err(err) => {
            let _ = life.stop();
            let _ = fs::remove_file(&fresh);
            if exe.exists() && retry(|| fs::remove_file(&exe)).is_err() {
                let _ = fs::rename(&exe, aside(&exe, "old"));
            }
            if had_old {
                if let Err(back) = retry(|| fs::rename(&old, &exe)) {
                    return Err(Error::Other(format!(
                        "the new server did not start ({err}) and the old one could not be put back ({back})"
                    )));
                }
            }
            restore();
            Err(Error::Other(if had_old {
                format!("twanagent-server {version} did not start, so the previous server was put back. {err}")
            } else {
                format!("twanagent-server {version} did not start. {err}")
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct Fake {
        up: Cell<bool>,
        broken: bool,
        fails: &'static str,
        started: RefCell<Vec<String>>,
    }

    fn body(exe: &Path) -> String {
        String::from_utf8_lossy(&fs::read(exe).unwrap()).split('\0').next().unwrap().to_string()
    }

    impl Lifecycle for Fake {
        fn check(&self, exe: &Path) -> Result<String> {
            if self.broken {
                return Err(Error::Other("bad image".into()));
            }
            Ok(body(exe))
        }
        fn running(&self) -> bool {
            self.up.get()
        }
        fn stop(&self) -> Result<()> {
            self.up.set(false);
            Ok(())
        }
        fn start(&self, exe: &Path) -> Result<String> {
            let version = body(exe);
            if version == self.fails {
                return Err(Error::Other("no start".into()));
            }
            self.started.borrow_mut().push(version);
            self.up.set(true);
            Ok("task".into())
        }
    }

    fn fake() -> Fake {
        Fake { up: Cell::new(true), broken: false, fails: "", started: RefCell::default() }
    }

    fn program(version: &str) -> Vec<u8> {
        let mut bytes = format!("{version}\0").into_bytes();
        bytes.extend_from_slice(super::super::wire::CTL_MARK.as_bytes());
        bytes
    }

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let exe = installed_exe(root.path());
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, program("1.0.0")).unwrap();
        fs::write(sidecar(&exe), "twanagent-server 1.0.0\n").unwrap();
        let staged = aside(&exe, "stage");
        fs::write(&staged, program("2.0.0")).unwrap();
        (root, exe, staged)
    }

    #[test]
    fn install_swaps_and_starts() {
        let (root, exe, staged) = setup();
        let life = fake();
        let sum = super::super::sha256_hex(&program("2.0.0"));
        let done = install(root.path(), &staged, "2.0.0", &sum, &life).unwrap();
        assert_eq!(done.version, "2.0.0");
        assert_eq!(body(&exe), "2.0.0");
        assert_eq!(*life.started.borrow(), ["2.0.0"]);
        // The program, its sidecar, and the staged copy that is still running.
        assert_eq!(fs::read_dir(exe.parent().unwrap()).unwrap().count(), 3);
    }

    #[test]
    fn a_program_that_cannot_run_leaves_the_old_one() {
        let (root, exe, staged) = setup();
        let life = Fake { broken: true, ..fake() };
        assert!(install(root.path(), &staged, "2.0.0", "", &life).is_err());
        assert!(install(root.path(), &staged, "3.0.0", "", &fake()).is_err());
        assert!(install(root.path(), &staged, "2.0.0", "00", &fake()).is_err());
        assert!(life.up.get());
        assert_eq!(body(&exe), "1.0.0");
        fs::write(&staged, b"2.0.0").unwrap();
        assert!(install(root.path(), &staged, "2.0.0", "", &fake()).is_err());
    }

    #[test]
    fn a_failed_start_rolls_back() {
        let (root, exe, staged) = setup();
        let life = Fake { fails: "2.0.0", ..fake() };
        let err = install(root.path(), &staged, "2.0.0", "", &life).err().unwrap();
        assert!(err.to_string().contains("put back"), "{err}");
        assert_eq!(body(&exe), "1.0.0");
        assert_eq!(fs::read_to_string(sidecar(&exe)).unwrap(), "twanagent-server 1.0.0\n");
        assert_eq!(*life.started.borrow(), ["1.0.0"]);
    }
}
