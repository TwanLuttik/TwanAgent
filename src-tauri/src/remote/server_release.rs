//! Find the `twanagent-server` to install on a machine.
//!
//! A build in this checkout's target folder is used when it is current. Otherwise the program
//! comes from the GitHub releases, which carry `twanagent-server-<version>-<target>`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::agent_server::{self, server_version, update_against};
use crate::error::{Error, Result};
use crate::update::{self, version_core, version_is_newer};

const MAC_ARM: &str = "aarch64-apple-darwin";
const MAC_X64: &str = "x86_64-apple-darwin";
const LINUX_ARM: &str = "aarch64-unknown-linux-gnu";
const LINUX_X64: &str = "x86_64-unknown-linux-gnu";
const WINDOWS_ARM: &str = "aarch64-pc-windows-msvc";
const WINDOWS_X64: &str = "x86_64-pc-windows-msvc";
const TARGETS: [&str; 6] = [MAC_ARM, MAC_X64, LINUX_ARM, LINUX_X64, WINDOWS_ARM, WINDOWS_X64];

/// The version check on the machine calls anything smaller broken.
const MIN_BYTES: u64 = 5_000_000;
const MAX_BYTES: u64 = 200 * 1024 * 1024;
const LIST_TIMEOUT: Duration = Duration::from_secs(8);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const LIST_FRESH: Duration = Duration::from_secs(600);
/// The server files reach a release a few minutes after the app does.
const LIST_RETRY: Duration = Duration::from_secs(60);

/// The published builds a machine can run, best first.
fn targets_for(arch: &str, os: &str) -> Result<&'static [&'static str]> {
    let system = os.trim().to_ascii_lowercase();
    let kind = arch.trim().to_ascii_lowercase();
    let arm = matches!(kind.as_str(), "aarch64" | "arm64");
    let x64 = matches!(kind.as_str(), "x86_64" | "amd64");
    if system.contains("darwin") || system == "macos" {
        return match (arm, x64) {
            (true, _) => Ok(&[MAC_ARM]),
            (_, true) => Ok(&[MAC_X64]),
            _ => Err(Error::Other(format!("this Mac is {}. Install supports arm64 and x86_64.", arch.trim()))),
        };
    }
    if system.contains("windows") || system.contains("mingw") || system.contains("msys") {
        // Windows 11 on arm64 also runs the x64 build.
        return Ok(if arm { &[WINDOWS_ARM, WINDOWS_X64] } else { &[WINDOWS_X64] });
    }
    if system.contains("linux") {
        match agent_server::linux_triple(arch) {
            Some(LINUX_ARM) => return Ok(&[LINUX_ARM]),
            Some(LINUX_X64) => return Ok(&[LINUX_X64]),
            _ => {}
        }
    }
    // The local lookup already words why this machine is not supported.
    Err(agent_server::binary_for_target(arch, os)
        .err()
        .unwrap_or_else(|| Error::Other(format!("this machine is {system} {kind}. Install does not support it."))))
}

pub fn is_linux(arch: &str, os: &str) -> bool {
    targets_for(arch, os).is_ok_and(|targets| matches!(targets[0], LINUX_ARM | LINUX_X64))
}

fn asset_suffix(target: &str) -> String {
    let exe = if target.contains("windows") { ".exe" } else { "" };
    format!("-{target}{exe}")
}

fn asset_name(version: &str, target: &str) -> String {
    format!("twanagent-server-{version}{}", asset_suffix(target))
}

/// The version in `twanagent-server-<version>-<target>`.
fn asset_version<'a>(name: &'a str, target: &str) -> Option<&'a str> {
    let version = name.strip_prefix("twanagent-server-")?.strip_suffix(asset_suffix(target).as_str())?;
    let plain = version.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
    (plain && version.starts_with(|c: char| c.is_ascii_digit()) && !version.contains("..")).then_some(version)
}

/// The target a program was built for, read from its header.
fn header_target(bytes: &[u8]) -> Option<&'static str> {
    match bytes.get(..4)? {
        [0xcf, 0xfa, 0xed, 0xfe] => match bytes.get(4..8)? {
            [0x0c, 0, 0, 0x01] => Some(MAC_ARM),
            [0x07, 0, 0, 0x01] => Some(MAC_X64),
            _ => None,
        },
        [0x7f, b'E', b'L', b'F'] => match bytes.get(18..20)? {
            [0xb7, 0] => Some(LINUX_ARM),
            [0x3e, 0] => Some(LINUX_X64),
            _ => None,
        },
        [b'M', b'Z', ..] => {
            let at = u32::from_le_bytes(bytes.get(60..64)?.try_into().ok()?) as usize;
            if bytes.get(at..at.checked_add(4)?)? != b"PE\0\0" {
                return None;
            }
            match bytes.get(at + 4..at + 6)? {
                [0x64, 0xaa] => Some(WINDOWS_ARM),
                [0x64, 0x86] => Some(WINDOWS_X64),
                _ => None,
            }
        }
        _ => None,
    }
}

fn program_ok(bytes: &[u8], version: &str, target: &str) -> bool {
    let len = bytes.len() as u64;
    (MIN_BYTES..=MAX_BYTES).contains(&len)
        && header_target(bytes) == Some(target)
        && agent_server::binary_version(bytes) == version
        && speaks_for(bytes, target)
}

/// The first published server with `ctl`. The release list shows only versions.
const FIRST_CTL: &str = "1.0.0-beta.36";

/// Checksums of downloaded Windows builds that turned out to lack `ctl`.
static UNMARKED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn usable(asset: &Asset) -> bool {
    !asset.target.contains("windows")
        || (!version_is_newer(FIRST_CTL, &asset.version)
            && !UNMARKED.lock().unwrap_or_else(|err| err.into_inner()).contains(&asset.sha256))
}

/// Windows hosts are managed through `ctl`, which older builds lack.
fn speaks_for(bytes: &[u8], target: &str) -> bool {
    !target.contains("windows") || twanagent_service::ctl::wire::mark_in(bytes).is_some()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Asset {
    name: String,
    version: String,
    target: &'static str,
    tag: String,
    url: String,
    bytes: u64,
    sha256: String,
}

fn parse_assets(body: &str) -> Result<Vec<Asset>> {
    let unread = || Error::Other("Could not read the release list.".into());
    let value: serde_json::Value = serde_json::from_str(body).map_err(|_| unread())?;
    let mut found = Vec::new();
    for release in value.as_array().ok_or_else(unread)? {
        if release["draft"].as_bool().unwrap_or(false) {
            continue;
        }
        let tag = release["tag_name"].as_str().unwrap_or("").trim();
        for row in release["assets"].as_array().into_iter().flatten() {
            let name = row["name"].as_str().unwrap_or("").trim();
            let Some((target, version)) = TARGETS.iter().find_map(|t| Some((*t, asset_version(name, t)?))) else {
                continue;
            };
            let url = row["browser_download_url"].as_str().unwrap_or("").trim();
            let bytes = row["size"].as_u64().unwrap_or(0);
            let Some(sha256) = row["digest"].as_str().and_then(update::parse_sha256) else { continue };
            if !update::download_url_ok(url) || !(MIN_BYTES..=MAX_BYTES).contains(&bytes) {
                continue;
            }
            found.push(Asset {
                name: name.into(),
                version: version.into(),
                target,
                tag: tag.into(),
                url: url.into(),
                bytes,
                sha256,
            });
        }
    }
    Ok(found)
}

/// The newest build up to `wanted`. A later server may speak a protocol this app does not.
/// The same version is often on several releases. This app's own release wins, then the newest.
fn pick<'a>(assets: &'a [Asset], targets: &[&str], wanted: &str, app: &str) -> Option<&'a Asset> {
    let rank = |asset: &Asset| targets.iter().position(|t| *t == asset.target).unwrap_or(usize::MAX);
    let own = |asset: &Asset| version_core(&asset.tag) == version_core(app);
    let better = |a: &Asset, b: &Asset| {
        if a.version != b.version && (version_is_newer(&a.version, &b.version) || version_is_newer(&b.version, &a.version)) {
            return version_is_newer(&a.version, &b.version);
        }
        if rank(a) != rank(b) {
            return rank(a) < rank(b);
        }
        if own(a) != own(b) {
            return own(a);
        }
        version_is_newer(&a.tag, &b.tag)
    };
    assets
        .iter()
        .filter(|asset| targets.contains(&asset.target) && !version_is_newer(&asset.version, wanted) && usable(asset))
        .fold(None, |best: Option<&Asset>, asset| match best {
            Some(prev) if !better(asset, prev) => Some(prev),
            _ => Some(asset),
        })
}

struct Listing {
    at: Instant,
    assets: std::result::Result<Vec<Asset>, String>,
}

static LISTING: Mutex<Option<Listing>> = Mutex::new(None);
static DOWNLOAD: Mutex<()> = Mutex::new(());

fn choose<'a>(assets: &'a [Asset], targets: &[&str]) -> Option<&'a Asset> {
    pick(assets, targets, server_version(), env!("CARGO_PKG_VERSION"))
}

fn is_current(version: &str) -> bool {
    !version.is_empty() && !version_is_newer(server_version(), version)
}

/// Several servers are checked at once. The lock makes them share one request.
fn published(targets: &[&str], installing: bool) -> Result<Option<Asset>> {
    let mut listing = LISTING.lock().unwrap_or_else(|err| err.into_inner());
    let reuse = listing.as_ref().is_some_and(|seen| {
        let complete = seen.assets.as_ref().is_ok_and(|rows| choose(rows, targets).is_some_and(|a| is_current(&a.version)));
        let keep = if complete { LIST_FRESH } else if installing { Duration::ZERO } else { LIST_RETRY };
        seen.at.elapsed() < keep
    });
    if !reuse {
        let assets = tauri::async_runtime::block_on(update::fetch_releases(Some(LIST_TIMEOUT)))
            .and_then(|body| parse_assets(&body))
            .map_err(|err| err.to_string());
        *listing = Some(Listing { at: Instant::now(), assets });
    }
    match listing.as_ref().map(|seen| &seen.assets) {
        Some(Ok(rows)) => Ok(choose(rows, targets).cloned()),
        Some(Err(why)) => Err(Error::Other(format!("Could not look up twanagent-server on GitHub. {why}"))),
        None => Ok(None),
    }
}

fn cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("server-builds")
}

fn cached_path(data_dir: &Path, target: &str) -> PathBuf {
    cache_dir(data_dir).join(asset_name(server_version(), target))
}

fn read_program(path: &Path) -> Result<Vec<u8>> {
    fs::read(path).map_err(|err| Error::Other(format!("could not read {}: {err}", path.display())))
}

/// A build from this checkout that runs on the machine, with its version.
fn local_build(arch: &str, os: &str, targets: &[&str]) -> Option<(PathBuf, String)> {
    let path = agent_server::binary_for_target(arch, os).ok()?;
    let bytes = fs::read(&path).ok()?;
    if let Some(built) = header_target(&bytes) {
        // Rosetta runs an Intel build on Apple silicon.
        let rosetta = built == MAC_X64 && targets[0] == MAC_ARM;
        if !targets.contains(&built) && !rosetta {
            return None;
        }
    }
    if !speaks_for(&bytes, targets[0]) {
        return None;
    }
    Some((path, agent_server::binary_version(&bytes)))
}

enum Source {
    Local(PathBuf, String),
    Cached(PathBuf),
    Remote(Asset),
}

impl Source {
    fn version(&self) -> &str {
        match self {
            Source::Local(_, version) => version,
            Source::Cached(_) => server_version(),
            Source::Remote(asset) => &asset.version,
        }
    }
}

/// `Err` from `lookup` only matters when there is no local build to fall back on.
fn source(
    data_dir: &Path,
    arch: &str,
    os: &str,
    lookup: impl FnOnce(&[&str]) -> Result<Option<Asset>>,
) -> Result<Source> {
    let targets = targets_for(arch, os)?;
    let local = local_build(arch, os, targets);
    if let Some((path, version)) = local.as_ref().filter(|(_, version)| is_current(version)) {
        return Ok(Source::Local(path.clone(), version.clone()));
    }
    let cached = cached_path(data_dir, targets[0]);
    if fs::metadata(&cached).is_ok_and(|meta| (MIN_BYTES..=MAX_BYTES).contains(&meta.len()))
        && (!targets[0].contains("windows") || fs::read(&cached).is_ok_and(|bytes| speaks_for(&bytes, targets[0])))
    {
        return Ok(Source::Cached(cached));
    }
    match (lookup(targets), local) {
        (Ok(Some(asset)), Some((path, version))) if !version.is_empty() && !version_is_newer(&asset.version, &version) => {
            Ok(Source::Local(path, version))
        }
        (Ok(Some(asset)), _) => Ok(Source::Remote(asset)),
        (_, Some((path, version))) if !version.is_empty() => Ok(Source::Local(path, version)),
        (Err(err), _) => Err(err),
        (Ok(None), _) => Err(Error::Other(format!(
            "twanagent-server for {} is not on GitHub yet. A new release can take a few minutes to add it, so try again shortly.",
            targets[0]
        ))),
    }
}

/// The version an install would copy. Downloads nothing.
pub fn offered_version(data_dir: &Path, arch: &str, os: &str) -> Result<String> {
    targets_for(arch, os)?;
    let mut offline = false;
    let found = source(data_dir, arch, os, |targets| {
        published(targets, false).inspect_err(|_| offline = true)
    });
    match found {
        Ok(found) => Ok(found.version().to_string()),
        // Not knowing is no reason to hide the install. Pressing it asks again and says what failed.
        Err(_) if offline => Ok(server_version().to_string()),
        Err(err) => Err(err),
    }
}

/// The update to show for an installed server. Skips GitHub when there is nothing newer to offer.
pub fn update_offer(data_dir: &Path, arch: &str, os: &str, installed: &str) -> Result<String> {
    let targets = targets_for(arch, os)?;
    if !update_against(installed, server_version()) {
        return Ok(local_build(arch, os, targets).map(|(_, version)| version).unwrap_or_default());
    }
    offered_version(data_dir, arch, os)
}

/// The program to copy to that machine and its version. Downloads it when needed.
pub fn program(data_dir: &Path, arch: &str, os: &str, mut progress: impl FnMut(u64, u64)) -> Result<(Vec<u8>, String)> {
    let targets = targets_for(arch, os)?;
    let _one = DOWNLOAD.lock().unwrap_or_else(|err| err.into_inner());
    let mut found = source(data_dir, arch, os, |targets| published(targets, true))?;
    if let Source::Cached(path) = &found {
        if let Ok(bytes) = fs::read(path) {
            if program_ok(&bytes, server_version(), targets[0]) {
                return Ok((bytes, server_version().to_string()));
            }
        }
        fs::remove_file(path)?;
        found = source(data_dir, arch, os, |targets| published(targets, true))?;
    }
    match found {
        Source::Local(path, version) => Ok((read_program(&path)?, version)),
        Source::Cached(path) => Ok((read_program(&path)?, server_version().to_string())),
        Source::Remote(asset) => fetch(
            data_dir,
            asset,
            |asset| {
                progress(0, asset.bytes);
                tauri::async_runtime::block_on(download(asset, &mut progress))
            },
            || source(data_dir, arch, os, |targets| published(targets, false)),
        ),
    }
}

/// Download a build. A Windows build without `ctl` is remembered and the next choice tried.
fn fetch(
    data_dir: &Path,
    mut asset: Asset,
    mut get: impl FnMut(&Asset) -> Result<Vec<u8>>,
    mut next: impl FnMut() -> Result<Source>,
) -> Result<(Vec<u8>, String)> {
    loop {
        let bytes = get(&asset)?;
        intact(&asset, &bytes)?;
        if !speaks_for(&bytes, asset.target) {
            UNMARKED.lock().unwrap_or_else(|err| err.into_inner()).push(asset.sha256.clone());
            match next() {
                Ok(Source::Remote(other)) if other.sha256 != asset.sha256 => {
                    asset = other;
                    continue;
                }
                Ok(Source::Local(path, version)) => return Ok((read_program(&path)?, version)),
                _ => verify(&asset, &bytes)?,
            }
        }
        verify(&asset, &bytes)?;
        // The copy in memory is enough for this install, so a failed save is not fatal.
        let _ = keep(&cache_dir(data_dir), &asset, &bytes);
        return Ok((bytes, asset.version));
    }
}

async fn download(asset: &Asset, progress: &mut impl FnMut(u64, u64)) -> Result<Vec<u8>> {
    let failed = |why: String| Error::Other(format!("Could not download twanagent-server {} from GitHub{why}.", asset.version));
    let mut resp = update::http_client()
        .get(&asset.url)
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .map_err(|_| failed(String::new()))?;
    if !resp.status().is_success() {
        return Err(failed(format!(" ({})", resp.status())));
    }
    let mut bytes = Vec::with_capacity(asset.bytes as usize);
    let mut shown = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|_| failed(String::new()))? {
        bytes.extend_from_slice(&chunk);
        let got = bytes.len() as u64;
        if got > asset.bytes {
            return Err(Error::Other("The twanagent-server download was larger than expected.".into()));
        }
        let percent = got * 100 / asset.bytes;
        if percent != shown {
            shown = percent;
            progress(got, asset.bytes);
        }
    }
    Ok(bytes)
}

fn intact(asset: &Asset, bytes: &[u8]) -> Result<()> {
    if bytes.len() as u64 != asset.bytes {
        return Err(Error::Other("The twanagent-server download was incomplete. Try again.".into()));
    }
    if !hex::encode(Sha256::digest(bytes)).eq_ignore_ascii_case(&asset.sha256) {
        return Err(Error::Other("The twanagent-server download did not match GitHub. Try again.".into()));
    }
    Ok(())
}

fn verify(asset: &Asset, bytes: &[u8]) -> Result<()> {
    intact(asset, bytes)?;
    if asset.target.contains("windows") {
        super::windows::require_ctl(bytes, &asset.version)?;
    }
    if !program_ok(bytes, &asset.version, asset.target) {
        return Err(Error::Other(format!("{} on GitHub is not the program its name says.", asset.name)));
    }
    Ok(())
}

/// Save the download and drop older ones for the same target.
fn keep(dir: &Path, asset: &Asset, bytes: &[u8]) -> Result<()> {
    fs::create_dir_all(dir)?;
    let partial = dir.join(format!("{}.partial", asset.name));
    fs::write(&partial, bytes)?;
    let dest = dir.join(&asset.name);
    let _ = fs::remove_file(&dest);
    fs::rename(&partial, &dest)?;
    for entry in fs::read_dir(dir)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name != asset.name && (name.ends_with(".partial") || asset_version(&name, asset.target).is_some()) {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(version: &str, target: &str) -> serde_json::Value {
        let name = asset_name(version, target);
        json!({
            "name": name,
            "size": 8_000_000,
            "digest": format!("sha256:{}", "a".repeat(64)),
            "browser_download_url": format!("https://github.com/TwanLuttik/TwanAgent/releases/download/v1/{name}"),
        })
    }

    fn release(tag: &str, assets: Vec<serde_json::Value>) -> serde_json::Value {
        json!({ "tag_name": tag, "draft": false, "assets": assets })
    }

    fn fake(version: &str) -> Vec<u8> {
        let mut bytes = vec![0u8; MIN_BYTES as usize];
        bytes[..4].copy_from_slice(&[0x7f, b'E', b'L', b'F']);
        bytes[18] = 0xb7;
        let mark = format!("twanagent-server {version}");
        bytes[100..100 + mark.len()].copy_from_slice(mark.as_bytes());
        bytes
    }

    #[test]
    fn machines_map_to_published_targets() {
        assert_eq!(targets_for("aarch64", "Linux").unwrap(), [LINUX_ARM]);
        assert_eq!(targets_for("arm64", "Darwin").unwrap(), [MAC_ARM]);
        assert_eq!(targets_for("x86_64", "Darwin").unwrap(), [MAC_X64]);
        assert_eq!(targets_for("aarch64", "MINGW64_NT-10.0").unwrap(), [WINDOWS_ARM, WINDOWS_X64]);
        assert_eq!(targets_for("x86_64", "MSYS_NT-10.0").unwrap(), [WINDOWS_X64]);
        assert_eq!(targets_for("arm64", "Linux").unwrap(), [LINUX_ARM]);
        assert_eq!(targets_for("x86_64", "Linux").unwrap(), [LINUX_X64]);
        assert_eq!(targets_for("amd64", "Linux").unwrap(), [LINUX_X64]);
        assert!(targets_for("armv7l", "Linux").unwrap_err().to_string().contains("arm64 and x86_64 on Linux"));
        assert!(targets_for("aarch64", "FreeBSD").is_err());
        assert!(is_linux("aarch64", "Linux") && !is_linux("arm64", "Darwin"));
        assert!(is_linux("x86_64", "Linux") && is_linux("amd64", "Linux"));
        assert!(!is_linux("x86_64", "Darwin") && !is_linux("x86_64", "Windows"));
    }

    #[test]
    fn linux_x64_gets_only_its_own_build() {
        assert_eq!(asset_name("1.0.0-beta.3", LINUX_X64), "twanagent-server-1.0.0-beta.3-x86_64-unknown-linux-gnu");
        let targets = targets_for("x86_64", "Linux").unwrap();
        let before = release("v1.0.0-beta.10", vec![row("1.0.0-beta.3", LINUX_ARM), row("1.0.0-beta.3", MAC_X64)]);
        let assets = parse_assets(&json!([before.clone()]).to_string()).unwrap();
        assert!(pick(&assets, targets, "1.0.0-beta.3", "").is_none());

        // The first x64 build can carry the same server version as earlier releases.
        let after = release("v1.0.0-beta.11", vec![row("1.0.0-beta.3", LINUX_ARM), row("1.0.0-beta.3", LINUX_X64)]);
        let assets = parse_assets(&json!([after, before]).to_string()).unwrap();
        let mut asset = pick(&assets, targets, "1.0.0-beta.3", "").unwrap().clone();
        assert_eq!((asset.target, asset.tag.as_str()), (LINUX_X64, "v1.0.0-beta.11"));

        let arm = fake("1.0.0-beta.3");
        asset.bytes = arm.len() as u64;
        asset.sha256 = hex::encode(Sha256::digest(&arm));
        assert!(verify(&asset, &arm).is_err());
        let mut x64 = arm;
        x64[18] = 0x3e;
        asset.sha256 = hex::encode(Sha256::digest(&x64));
        verify(&asset, &x64).unwrap();
        assert!(verify(&Asset { target: LINUX_ARM, ..asset.clone() }, &x64).is_err());
        assert!(verify(&Asset { version: "1.0.0-beta.4".into(), ..asset.clone() }, &x64).is_err());

        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(asset_name("1.0.0-beta.2", LINUX_ARM)), b"other").unwrap();
        fs::write(dir.path().join(asset_name("1.0.0-beta.2", LINUX_X64)), b"old").unwrap();
        keep(dir.path(), &asset, &x64).unwrap();
        assert!(dir.path().join(asset_name("1.0.0-beta.2", LINUX_ARM)).is_file());
        assert!(!dir.path().join(asset_name("1.0.0-beta.2", LINUX_X64)).exists());
    }

    #[test]
    fn asset_names_round_trip() {
        for target in TARGETS {
            let name = asset_name("1.0.0-beta.3", target);
            assert_eq!(asset_version(&name, target), Some("1.0.0-beta.3"));
            assert_eq!(TARGETS.iter().filter(|t| asset_version(&name, t).is_some()).count(), 1);
        }
        assert_eq!(asset_version("twanagent-server-1/../x-aarch64-apple-darwin", MAC_ARM), None);
    }

    #[test]
    fn picks_the_newest_build_this_app_knows() {
        let mut unsigned = row("1.0.0-beta.5", LINUX_ARM);
        unsigned["digest"] = json!(null);
        let mut elsewhere = row("1.0.0-beta.5", LINUX_ARM);
        elsewhere["browser_download_url"] = json!("https://example.com/server");
        let body = json!([
            release("v1.0.0-beta.14", vec![row("1.0.0-beta.6", LINUX_ARM)]),
            release("v1.0.0-beta.13", vec![unsigned, elsewhere]),
            release("v1.0.0-beta.12", vec![row("1.0.0-beta.4", LINUX_ARM)]),
            release("v1.0.0-beta.11", vec![row("1.0.0-beta.4", LINUX_ARM), row("1.0.0-beta.4", WINDOWS_X64)]),
            release("v1.0.0-beta.9", vec![row("1.0.0-beta.3", LINUX_ARM), row("1.0.0-beta.3", WINDOWS_ARM)]),
            { "tag_name": "v1.0.0-beta.20", "draft": true, "assets": [row("1.0.0-beta.5", LINUX_ARM)] },
        ]);
        let assets = parse_assets(&body.to_string()).unwrap();
        assert_eq!(assets.len(), 6);
        let tag = |app: &str| pick(&assets, &[LINUX_ARM], "1.0.0-beta.5", app).unwrap().tag.clone();
        assert_eq!(tag("1.0.0-beta.11"), "v1.0.0-beta.11");
        assert_eq!(tag("1.0.0-beta.13"), "v1.0.0-beta.12");
        assert!(pick(&assets, &[WINDOWS_ARM, WINDOWS_X64], "1.0.0-beta.4", "").is_none());
        assert!(pick(&assets, &[MAC_ARM], "1.0.0-beta.5", "").is_none());
        assert!(parse_assets("{\"message\":\"rate limit\"}").is_err());
    }

    #[test]
    fn downloads_are_checked_and_kept() {
        let bytes = fake("1.0.0-beta.3");
        let body = json!([release("v1", vec![row("1.0.0-beta.3", LINUX_ARM)])]);
        let mut asset = parse_assets(&body.to_string()).unwrap().remove(0);
        assert!(verify(&asset, &bytes).is_err());
        asset.bytes = bytes.len() as u64;
        assert!(verify(&asset, &bytes).is_err());
        asset.sha256 = hex::encode(Sha256::digest(&bytes));
        verify(&asset, &bytes).unwrap();
        assert!(verify(&Asset { target: MAC_ARM, ..asset.clone() }, &bytes).is_err());
        assert!(verify(&Asset { version: "1.0.0-beta.4".into(), ..asset.clone() }, &bytes).is_err());

        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(asset_name("1.0.0-beta.2", LINUX_ARM)), b"old").unwrap();
        fs::write(dir.path().join(asset_name("1.0.0-beta.2", MAC_ARM)), b"other").unwrap();
        keep(dir.path(), &asset, &bytes).unwrap();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
        assert!(dir.path().join(&asset.name).is_file());
    }

    #[test]
    fn headers_name_their_target() {
        assert_eq!(header_target(&[0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 1]), Some(MAC_ARM));
        assert_eq!(header_target(&[0xcf, 0xfa, 0xed, 0xfe, 0x07, 0, 0, 1]), Some(MAC_X64));
        let mut elf = vec![0u8; 20];
        elf[..4].copy_from_slice(b"\x7fELF");
        assert_eq!(header_target(&elf), None);
        elf[18] = 0xb7;
        assert_eq!(header_target(&elf), Some(LINUX_ARM));
        elf[18] = 0x3e;
        assert_eq!(header_target(&elf), Some(LINUX_X64));
        assert_eq!(header_target(&elf[..19]), None);
        let mut pe = vec![0u8; 80];
        pe[..2].copy_from_slice(b"MZ");
        pe[60] = 64;
        pe[64..68].copy_from_slice(b"PE\0\0");
        pe[68..70].copy_from_slice(&[0x64, 0xaa]);
        assert_eq!(header_target(&pe), Some(WINDOWS_ARM));
        pe[60..64].fill(0xff);
        assert_eq!(header_target(&pe), None);
        assert_eq!(header_target(b"MZ"), None);
    }

    #[test]
    fn only_windows_builds_need_ctl() {
        assert!(speaks_for(b"old", LINUX_ARM));
        assert!(speaks_for(b"old", LINUX_X64));
        assert!(!speaks_for(b"old", WINDOWS_X64));
        assert!(speaks_for(twanagent_service::ctl::wire::CTL_MARK.as_bytes(), WINDOWS_ARM));
    }

    fn fake_exe(version: &str, marked: bool) -> Vec<u8> {
        let mut bytes = fake(version);
        bytes[..64].fill(0);
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60] = 64;
        bytes[64..68].copy_from_slice(b"PE\0\0");
        bytes[68..70].copy_from_slice(&[0x64, 0x86]);
        if marked {
            let mark = twanagent_service::ctl::wire::CTL_MARK.as_bytes();
            bytes[200..200 + mark.len()].copy_from_slice(mark);
        }
        bytes
    }

    #[test]
    fn windows_builds_without_ctl_are_skipped() {
        let body = json!([
            release("v3", vec![row("1.0.0-beta.37", WINDOWS_X64)]),
            release("v2", vec![row(FIRST_CTL, WINDOWS_X64)]),
            release("v1", vec![row("1.0.0-beta.35", WINDOWS_ARM)]),
        ]);
        let mut assets = parse_assets(&body.to_string()).unwrap();
        let both = [WINDOWS_ARM, WINDOWS_X64];
        assert!(pick(&assets, &both, "1.0.0-beta.35", "").is_none());
        assert_eq!(pick(&assets, &both, FIRST_CTL, "").unwrap().target, WINDOWS_X64);

        let (bare, good) = (fake_exe("1.0.0-beta.37", false), fake_exe(FIRST_CTL, true));
        for (asset, bytes) in assets.iter_mut().zip([&bare, &good]) {
            asset.bytes = bytes.len() as u64;
            asset.sha256 = hex::encode(Sha256::digest(bytes));
        }
        let dir = tempfile::tempdir().unwrap();
        let choose = || pick(&assets, &both, "1.0.0-beta.37", "").cloned();
        let first = choose().unwrap();
        assert_eq!(first.version, "1.0.0-beta.37");
        let get = |asset: &Asset| Ok(if asset.version == FIRST_CTL { good.clone() } else { bare.clone() });
        let next = || choose().map(Source::Remote).ok_or_else(|| Error::Other("none".into()));
        assert_eq!(fetch(dir.path(), first.clone(), get, next).unwrap().1, FIRST_CTL);
        assert_eq!(choose().unwrap().version, FIRST_CTL);
        assert!(fetch(dir.path(), first, get, || Err(Error::Other("none".into()))).is_err());

        let saved = cached_path(dir.path(), WINDOWS_X64);
        fs::write(&saved, fake_exe(server_version(), false)).unwrap();
        let mut asked = false;
        let _ = source(dir.path(), "x86_64", "Windows", |_| {
            asked = true;
            Ok(None)
        });
        assert!(asked || local_build("x86_64", "Windows", &[WINDOWS_X64]).is_some());
    }

    #[test]
    fn a_saved_download_needs_no_lookup() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(cache_dir(dir.path())).unwrap();
        fs::write(cached_path(dir.path(), LINUX_ARM), fake(server_version())).unwrap();
        let found = source(dir.path(), "aarch64", "Linux", |_| panic!("looked up")).unwrap();
        assert!(is_current(found.version()));
        assert_eq!(update_offer(dir.path(), "aarch64", "Linux", "twanagent-server 0.0.1").unwrap(), found.version());
    }
}
