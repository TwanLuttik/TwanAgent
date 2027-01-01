//! Windows updates run the NSIS installer from the GitHub release.
//!
//! A running exe cannot be replaced, so the download only stages a verified installer.
//! Relaunching checks it again, starts it detached, and quits. The installer then opens
//! the new copy. Only the process creation flags are Windows-specific, so the rest is
//! tested on every platform.

use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::MutexGuard;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::AppHandle;

use super::{clear_partials, download_archive, emit_progress, parse_sha256, AppUpdate, UpdateGate};
use crate::error::{Error, Result};
use crate::state::AppState;

/// Flags of Tauri's NSIS template: `/P` shows progress without the wizard, `/UPDATE`
/// installs over the old copy and keeps shortcuts and data, `/R` opens the app afterwards.
const INSTALLER_ARGS: [&str; 3] = ["/P", "/UPDATE", "/R"];

const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const ERROR_ACCESS_DENIED: i32 = 5;

const SWEEP_ATTEMPTS: u32 = 10;
const SWEEP_DELAY: Duration = Duration::from_secs(3);

/// The installer waiting for the user to relaunch.
#[derive(Default)]
pub(super) struct Staged {
    /// A download began in this run, so the startup sweep must leave the folder alone.
    claimed: bool,
    ready: Option<Installer>,
}

#[derive(Debug, Clone)]
struct Installer {
    path: PathBuf,
    sha256: String,
}

fn staged(gate: &UpdateGate) -> MutexGuard<'_, Staged> {
    gate.installer.lock().unwrap_or_else(|err| err.into_inner())
}

/// `TwanAgent_1.0.0-beta.75_x64-setup.exe`. Server binaries and other architectures never match.
pub(super) fn installer_name_ok(name: &str) -> bool {
    let Some(version) = name
        .strip_prefix("TwanAgent_")
        .and_then(|rest| rest.strip_suffix("_x64-setup.exe"))
    else {
        return false;
    };
    version.starts_with(|c: char| c.is_ascii_digit())
        && !version.contains("..")
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
}

/// Release notes open with macOS download steps. Windows shows the rest.
pub(super) fn notes_for_windows(notes: &str) -> String {
    notes
        .lines()
        .filter(|line| !line.trim_start().starts_with("macOS:"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// `…\target\debug\x.exe`, `…\target\<triple>\release\x.exe`, and the same under `deps`.
fn in_cargo_target(exe: &str) -> bool {
    let lower = exe.to_ascii_lowercase();
    let mut parts: Vec<&str> = lower
        .split(['\\', '/'])
        .filter(|part| !part.is_empty())
        .collect();
    parts.pop();
    if matches!(parts.last(), Some(&"deps" | &"examples")) {
        parts.pop();
    }
    let is_target = |name: &str| name == "target" || name.starts_with("target-");
    match parts.as_slice() {
        [.., parent, "debug" | "release"] if is_target(parent) => true,
        [.., grandparent, triple, "debug" | "release"] => {
            is_target(grandparent) && triple.contains("-windows-")
        }
        _ => false,
    }
}

/// Cargo leaves these in a build folder, whatever `CARGO_TARGET_DIR` calls it.
fn has_cargo_markers(exe: &Path) -> bool {
    let Some(dir) = exe.parent() else {
        return false;
    };
    if [".fingerprint", ".cargo-lock", ".cargo-build-lock"]
        .iter()
        .any(|marker| dir.join(marker).exists())
    {
        return true;
    }
    dir.ancestors().skip(1).take(2).any(|root| {
        fs::read_to_string(root.join("CACHEDIR.TAG"))
            .is_ok_and(|tag| tag.to_ascii_lowercase().contains("cargo"))
    })
}

fn refuse_dev_build(exe: &Path, debug: bool) -> Result<()> {
    if debug || in_cargo_target(&exe.to_string_lossy()) || has_cargo_markers(exe) {
        return Err(Error::Other(
            "Install TwanAgent with its installer before updating it.".into(),
        ));
    }
    Ok(())
}

fn require_digest(update: &AppUpdate) -> Result<String> {
    parse_sha256(&update.sha256)
        .ok_or_else(|| Error::Other("That update cannot be verified.".into()))
}

fn verify(installer: &Installer) -> Result<()> {
    let mut file = File::open(&installer.path)
        .map_err(|_| Error::Other("The downloaded update is gone. Download it again.".into()))?;
    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher)?;
    drop(file);
    if hex::encode(hasher.finalize()) != installer.sha256 {
        let _ = fs::remove_file(&installer.path);
        return Err(Error::Other(
            "The downloaded update changed. Download it again.".into(),
        ));
    }
    Ok(())
}

/// Download and verify the installer, and keep it for [`relaunch`]. The caller holds the gate.
pub(super) async fn stage(
    app: &AppHandle,
    state: &AppState,
    exe: &Path,
    update: &AppUpdate,
) -> Result<()> {
    refuse_dev_build(exe, cfg!(debug_assertions))?;
    let sha256 = require_digest(update)?;
    {
        let mut staged = staged(&state.updates);
        staged.claimed = true;
        staged.ready = None;
    }
    emit_progress(app, 0, update.bytes, "download");
    let path = download_archive(&state.data_dir, update, |received, total| {
        emit_progress(app, received, total, "download");
    })
    .await?;
    emit_progress(app, update.bytes, update.bytes, "install");
    let installer = Installer { path, sha256 };
    verify(&installer)?;
    staged(&state.updates).ready = Some(installer);
    emit_progress(app, update.bytes, update.bytes, "ready");
    Ok(())
}

/// Start the staged installer and quit, so it can replace this exe.
pub(super) fn relaunch(gate: &UpdateGate, exe: &Path) -> Result<()> {
    refuse_dev_build(exe, cfg!(debug_assertions))?;
    let _busy = gate.enter()?;
    launch(gate, spawn_detached)?;
    crate::speech::shutdown();
    std::process::exit(0);
}

/// Check the staged installer once more, then hand it to `spawn`.
fn launch(gate: &UpdateGate, spawn: impl FnOnce(&Path) -> io::Result<()>) -> Result<()> {
    let mut staged = staged(gate);
    let Some(installer) = staged.ready.clone() else {
        return Err(Error::Other(
            "No update is ready. Download it again.".into(),
        ));
    };
    if let Err(err) = verify(&installer) {
        staged.ready = None;
        return Err(err);
    }
    spawn(&installer.path)
        .map_err(|err| Error::Other(format!("Could not start the installer: {err}")))?;
    staged.ready = None;
    Ok(())
}

fn installer_command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command
        .args(INSTALLER_ARGS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(dir) = path.parent() {
        command.current_dir(dir);
    }
    command
}

/// Leave any job object this app was started in, so the installer outlives it.
/// A job that forbids breaking away refuses with access denied; start inside it then.
fn spawn_with_fallback(mut spawn: impl FnMut(u32) -> io::Result<()>) -> io::Result<()> {
    let detached = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    match spawn(detached | CREATE_BREAKAWAY_FROM_JOB) {
        Err(err) if err.raw_os_error() == Some(ERROR_ACCESS_DENIED) => spawn(detached),
        other => other,
    }
}

fn spawn_detached(path: &Path) -> io::Result<()> {
    spawn_with_fallback(|flags| {
        let mut command = installer_command(path);
        set_creation_flags(&mut command, flags);
        // Dropping the handle leaves the process running.
        command.spawn().map(drop)
    })
}

#[cfg(windows)]
fn set_creation_flags(command: &mut Command, flags: u32) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(flags);
}

#[cfg(not(windows))]
fn set_creation_flags(_command: &mut Command, _flags: u32) {}

/// Delete leftovers in the background. The installer that just reopened this app may
/// still be closing, and Windows keeps a running exe locked, so retry for a while.
pub(super) fn sweep_later(gate: UpdateGate, dir: PathBuf) {
    if !dir.is_dir() {
        return;
    }
    std::thread::spawn(move || {
        for _ in 0..SWEEP_ATTEMPTS {
            if sweep(&gate, &dir) {
                return;
            }
            std::thread::sleep(SWEEP_DELAY);
        }
    });
}

/// True when nothing is left to sweep.
fn sweep(gate: &UpdateGate, dir: &Path) -> bool {
    let staged = staged(gate);
    if staged.claimed {
        return true;
    }
    let _ = clear_partials(dir);
    let Ok(entries) = fs::read_dir(dir) else {
        return true;
    };
    !entries
        .flatten()
        .any(|entry| installer_name_ok(&entry.file_name().to_string_lossy()))
}

#[cfg(test)]
mod tests {
    use super::super::{pick_update, pick_update_for, Platform};
    use super::*;

    const NAME: &str = "TwanAgent_1.0.0-beta.75_x64-setup.exe";

    fn asset(name: &str) -> serde_json::Value {
        serde_json::json!({
            "name": name,
            "size": 20,
            "browser_download_url": format!("https://github.com/TwanLuttik/TwanAgent/releases/download/v1/{name}"),
            "digest": format!("sha256:{}", "a".repeat(64)),
        })
    }

    fn release(version: &str, assets: Vec<serde_json::Value>) -> serde_json::Value {
        serde_json::json!({
            "tag_name": format!("v{version}"),
            "draft": false,
            "body": "macOS: download the archive.\n\nWindows: download the installer.\n",
            "assets": assets,
        })
    }

    fn pick(rows: Vec<serde_json::Value>, current: &str) -> Option<AppUpdate> {
        let body = serde_json::Value::Array(rows).to_string();
        pick_update_for(&body, current, Platform::Windows).unwrap()
    }

    fn stage_fake(dir: &Path) -> (UpdateGate, PathBuf) {
        let path = dir.join(NAME);
        fs::write(&path, b"installer").unwrap();
        let gate = UpdateGate::default();
        staged(&gate).ready = Some(Installer {
            path: path.clone(),
            sha256: hex::encode(Sha256::digest(b"installer")),
        });
        (gate, path)
    }

    #[test]
    fn only_the_x64_installer_is_an_update() {
        assert!(installer_name_ok(NAME));
        assert!(installer_name_ok("TwanAgent_1.2.0_x64-setup.exe"));
        assert!(installer_name_ok("TwanAgent_1.2.0+0ab7051_x64-setup.exe"));
        for name in [
            "twanagent-server-1.0.0-beta.37-x86_64-pc-windows-msvc.exe",
            "twanagent-server-1.0.0-beta.37-aarch64-pc-windows-msvc.exe",
            "twanagent-server_1.0.0_x64-setup.exe",
            "TwanAgent_1.0.0_universal.app.tar.gz",
            "TwanAgent_1.0.0_arm64-setup.exe",
            "TwanAgent_1.0.0_x64_en-US.msi",
            "TwanAgent_1.0.0_x64-setup.exe.sig",
            "TwanAgent__x64-setup.exe",
            "TwanAgent_1..0_x64-setup.exe",
            "TwanAgent_1\\x_x64-setup.exe",
            "TwanAgent_1/x_x64-setup.exe",
            "TwanAgent_1:x_x64-setup.exe",
            " TwanAgent_1.0.0_x64-setup.exe",
        ] {
            assert!(!installer_name_ok(name), "{name}");
        }
    }

    #[test]
    fn each_platform_picks_its_own_asset() {
        let rows = vec![release(
            "1.0.0-beta.75",
            vec![
                asset("twanagent-server-1.0.0-beta.37-x86_64-pc-windows-msvc.exe"),
                asset("TwanAgent_1.0.0-beta.75_universal.app.tar.gz"),
                asset(NAME),
            ],
        )];
        let found = pick(rows.clone(), "1.0.0-beta.74").unwrap();
        assert_eq!(found.name, NAME);
        assert_eq!(found.version, "1.0.0-beta.75");
        assert_eq!(found.notes, "Windows: download the installer.");
        assert!(pick(rows.clone(), "1.0.0-beta.75").is_none());

        let body = serde_json::Value::Array(rows).to_string();
        let mac = pick_update(&body, "1.0.0-beta.74").unwrap().unwrap();
        assert!(mac.name.ends_with(".app.tar.gz"));
        assert!(mac.notes.starts_with("macOS:"));
    }

    #[test]
    fn a_release_still_missing_its_installer_is_skipped() {
        let rows = vec![
            release(
                "1.2.0",
                vec![
                    asset("TwanAgent_1.2.0_universal.app.tar.gz"),
                    asset("twanagent-server-1.2.0-x86_64-pc-windows-msvc.exe"),
                ],
            ),
            release("1.1.0", vec![asset("TwanAgent_1.1.0_x64-setup.exe")]),
        ];
        assert_eq!(pick(rows.clone(), "1.0.0").unwrap().version, "1.1.0");
        assert!(pick(rows, "1.1.0").is_none());
    }

    #[test]
    fn installers_need_a_github_host_and_a_digest() {
        let mut no_digest = asset("TwanAgent_1.1.0_x64-setup.exe");
        no_digest.as_object_mut().unwrap().remove("digest");
        assert!(pick(vec![release("1.1.0", vec![no_digest])], "1.0.0").is_none());

        let mut elsewhere = asset("TwanAgent_1.1.0_x64-setup.exe");
        elsewhere["browser_download_url"] = "https://evil.example/setup.exe".into();
        assert!(pick(vec![release("1.1.0", vec![elsewhere])], "1.0.0").is_none());

        let rows = vec![release(
            "1.1.0",
            vec![asset("TwanAgent_1.1.0_x64-setup.exe")],
        )];
        let mut update = pick(rows, "1.0.0").unwrap();
        assert_eq!(require_digest(&update).unwrap(), "a".repeat(64));
        update.sha256.clear();
        assert!(require_digest(&update).is_err());
    }

    #[test]
    fn cargo_output_is_a_dev_build() {
        for exe in [
            r"C:\src\TwanAgent\src-tauri\target\debug\twanagent.exe",
            r"C:\src\TwanAgent\src-tauri\target\release\twanagent.exe",
            r"C:\src\TwanAgent\src-tauri\Target\x86_64-pc-windows-msvc\release\twanagent.exe",
            r"\\?\C:\src\target\debug\deps\twanagent.exe",
            "C:/src/target/release/twanagent.exe",
        ] {
            assert!(in_cargo_target(exe), "{exe}");
        }
        for exe in [
            r"C:\Users\me\AppData\Local\TwanAgent\twanagent.exe",
            r"C:\Program Files\TwanAgent\twanagent.exe",
            r"D:\release\twanagent.exe",
            r"D:\target\TwanAgent\twanagent.exe",
        ] {
            assert!(!in_cargo_target(exe), "{exe}");
        }
    }

    #[test]
    fn dev_builds_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("custom").join("release");
        fs::create_dir_all(&out).unwrap();
        let exe = out.join("twanagent.exe");
        assert!(refuse_dev_build(&exe, false).is_ok());
        assert!(refuse_dev_build(&exe, true).is_err());

        let tag = dir.path().join("custom").join("CACHEDIR.TAG");
        fs::write(
            &tag,
            "# This file is a cache directory tag created by cargo.",
        )
        .unwrap();
        assert!(refuse_dev_build(&exe, false).is_err());
        fs::remove_file(tag).unwrap();

        fs::create_dir(out.join(".fingerprint")).unwrap();
        assert!(refuse_dev_build(&exe, false).is_err());
    }

    #[test]
    fn the_installer_runs_passively_and_reopens_the_app() {
        let path = Path::new("updates").join(NAME);
        let command = installer_command(&path);
        assert_eq!(command.get_program(), path.as_os_str());
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(args, ["/P", "/UPDATE", "/R"]);
        assert_eq!(command.get_current_dir(), Some(Path::new("updates")));
    }

    #[test]
    fn the_installer_breaks_away_from_a_job_when_allowed() {
        let mut tried = Vec::new();
        spawn_with_fallback(|flags| {
            tried.push(flags);
            Ok(())
        })
        .unwrap();
        assert_eq!(tried, [0x0100_0208]);

        tried.clear();
        spawn_with_fallback(|flags| {
            tried.push(flags);
            if flags & CREATE_BREAKAWAY_FROM_JOB != 0 {
                Err(io::Error::from_raw_os_error(ERROR_ACCESS_DENIED))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(tried, [0x0100_0208, 0x0000_0208]);

        tried.clear();
        let failed = spawn_with_fallback(|flags| {
            tried.push(flags);
            Err(io::Error::from_raw_os_error(2))
        });
        assert!(failed.is_err());
        assert_eq!(tried.len(), 1);
    }

    #[test]
    fn a_verified_installer_launches_once() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, path) = stage_fake(dir.path());
        let mut launched = None;
        launch(&gate, |p| {
            launched = Some(p.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(launched, Some(path));
        assert!(launch(&gate, |_| panic!("launched twice")).is_err());
    }

    #[test]
    fn a_changed_or_missing_installer_does_not_launch() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, path) = stage_fake(dir.path());
        fs::write(&path, b"tampered").unwrap();
        assert!(launch(&gate, |_| panic!("launched a changed file")).is_err());
        assert!(!path.exists());

        let (gate, path) = stage_fake(dir.path());
        fs::remove_file(&path).unwrap();
        assert!(launch(&gate, |_| panic!("launched a missing file")).is_err());
    }

    #[test]
    fn a_failed_start_keeps_the_installer() {
        let dir = tempfile::tempdir().unwrap();
        let (gate, _) = stage_fake(dir.path());
        assert!(launch(&gate, |_| Err(io::Error::other("blocked"))).is_err());
        assert!(launch(&gate, |_| Ok(())).is_ok());
    }

    #[test]
    fn old_installers_are_swept_until_a_download_starts() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join(NAME);
        let partial = dir.path().join("TwanAgent_1.0.0_x64-setup.partial");
        let other = dir.path().join("keep.txt");
        for file in [&old, &partial, &other] {
            fs::write(file, b"x").unwrap();
        }
        let gate = UpdateGate::default();
        assert!(sweep(&gate, dir.path()));
        assert!(!old.exists() && !partial.exists());
        assert!(other.exists());

        fs::write(&old, b"x").unwrap();
        staged(&gate).claimed = true;
        assert!(sweep(&gate, dir.path()));
        assert!(old.exists());
    }
}
