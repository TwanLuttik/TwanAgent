//! In-app pages. A chat link opens a child webview over the center pane.
//! The main webview stays on the app. Only http(s) is loaded, and a page
//! cannot target the main webview by label.

use std::collections::HashMap;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

use crate::error::{Error, Result};
use crate::workspace::off_main;

#[cfg(target_os = "macos")]
#[path = "browser_mac.rs"]
mod mac;

#[derive(Clone, serde::Serialize)]
struct BrowserLocation {
    id: String,
    url: String,
    loading: bool,
}

#[derive(Clone, serde::Serialize)]
struct BrowserTitle {
    id: String,
    title: String,
}

#[derive(Clone, serde::Serialize)]
struct BrowserPopup {
    id: String,
    url: String,
}

#[derive(Clone, serde::Serialize)]
struct BrowserKey {
    id: String,
    key: String,
}

#[derive(Clone, serde::Serialize)]
struct BrowserDownload {
    id: String,
    /// `started`, `done`, `failed`, or `blocked`.
    phase: &'static str,
    name: String,
}

/// What the toolbar shows for one page.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct BrowserPageState {
    url: String,
    title: String,
    loading: bool,
    /// 0 to 1 while loading.
    progress: f64,
    back: bool,
    forward: bool,
    /// The first page never arrived.
    failed: bool,
}

/// How a page is created. Fixed for the life of that page.
#[derive(Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct BrowserOpenOptions {
    private: bool,
    zoom: f64,
}

/// Switches that apply to pages already open.
static DOWNLOADS: AtomicBool = AtomicBool::new(true);
static SWIPE: AtomicBool = AtomicBool::new(true);

#[derive(Default)]
struct Page {
    committed: bool,
    opened: Option<Instant>,
    last_key: Option<Instant>,
    /// Name of each download in flight, by its address.
    downloads: HashMap<String, String>,
}

fn pages() -> &'static Mutex<HashMap<String, Page>> {
    static PAGES: std::sync::OnceLock<Mutex<HashMap<String, Page>>> = std::sync::OnceLock::new();
    PAGES.get_or_init(Default::default)
}

fn with_page<T>(id: &str, work: impl FnOnce(&mut Page) -> T) -> Option<T> {
    pages().lock().ok()?.get_mut(id).map(work)
}

/// The file the last download saved. The app can show it, and nothing else.
static LAST_DOWNLOAD: Mutex<Option<PathBuf>> = Mutex::new(None);

fn open_lock() -> &'static Mutex<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    &LOCK
}

/// http(s) only. A child webview would otherwise follow `file:` or `javascript:`.
pub(crate) fn page_url(raw: &str) -> Result<String> {
    let url = raw.trim();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| Error::Other("only http and https links can be opened".into()))?;
    if rest.is_empty() || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(Error::Other("that link cannot be opened".into()));
    }
    let parsed: Url = url
        .parse()
        .map_err(|_| Error::Other("that link cannot be opened".into()))?;
    if !allowed_page(&parsed) {
        return Err(Error::Other("that link cannot be opened".into()));
    }
    Ok(url.to_string())
}

fn parse_page(raw: &str) -> Result<Url> {
    page_url(raw)?
        .parse()
        .map_err(|_| Error::Other("that link cannot be opened".into()))
}

/// `page-` plus a hex id. `main` and path tricks never match.
fn page_label(id: &str) -> Result<String> {
    let ok = (8..=80).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    if !ok {
        return Err(Error::Other("that page cannot be opened".into()));
    }
    Ok(format!("page-{id}"))
}

pub(crate) fn loopback(host: &str) -> bool {
    let host = host.trim_end_matches('.').trim_matches(['[', ']']);
    if host == "localhost" {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Ok(std::net::IpAddr::V6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => false,
    }
}

/// The app is served from `http://localhost:1430` in dev and from `*.localhost`
/// protocols otherwise. A child webview that reached either could call commands.
pub(crate) fn allowed_page(url: &Url) -> bool {
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    let bare = host.trim_end_matches('.');
    if bare.ends_with(".localhost") {
        return false;
    }
    let port = url.port_or_known_default().unwrap_or(0);
    !(loopback(bare) && port == 1430)
}

/// Frames a page builds itself. WebKit asks about those too, and refusing
/// them breaks embeds, sign-in widgets, and previews.
pub(crate) fn allowed_navigation(url: &Url) -> bool {
    match url.scheme() {
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        "blob" => url.path().parse::<Url>().is_ok_and(|inner| allowed_page(&inner)),
        _ => allowed_page(url),
    }
}

const KEY_SCHEME: &str = "twanagent-key";
const KEYS: &[&str] = &[
    "address",
    "new-tab",
    "close-tab",
    "reopen-tab",
    "reload",
    "hard-reload",
    "find",
    "bookmark",
    "settings",
    "palette",
    "toggle",
    "zoom-in",
    "zoom-out",
    "zoom-reset",
    "back",
    "forward",
];

fn key_script(nonce: &str) -> String {
    include_str!("browser_keys.js")
        .replace("__MAC__", if cfg!(target_os = "macos") { "true" } else { "false" })
        .replace("__NONCE__", nonce)
}

fn page_key(url: &Url, nonce: &str) -> Option<&'static str> {
    if url.scheme() != KEY_SCHEME || url.host_str() != Some(nonce) {
        return None;
    }
    let name = url.path().trim_start_matches('/');
    KEYS.iter().copied().find(|key| *key == name)
}

fn clamp_zoom(zoom: f64) -> f64 {
    if zoom.is_finite() && zoom > 0.0 {
        zoom.clamp(0.3, 3.0)
    } else {
        1.0
    }
}

fn tauri_err(err: tauri::Error) -> Error {
    Error::Other(err.to_string())
}

fn page_for(app: &AppHandle, id: &str) -> Result<tauri::Webview> {
    let label = page_label(id)?;
    app.get_webview(&label)
        .ok_or_else(|| Error::NotFound("that page is not open".into()))
}

/// Keeps a download inside the folder the system picked for it.
fn safe_download(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?;
    let dir = path.parent()?;
    let climbs = path
        .components()
        .any(|part| matches!(part, std::path::Component::ParentDir));
    (path.is_absolute() && !climbs && !name.is_empty() && dir.is_dir()).then(|| path.to_path_buf())
}

fn on_download(app: &AppHandle, id: &str, event: DownloadEvent<'_>) -> bool {
    let tell = |phase, name: String| {
        let _ = app.emit(
            "browser-download",
            BrowserDownload {
                id: id.to_string(),
                phase,
                name,
            },
        );
    };
    match event {
        DownloadEvent::Requested { url, destination } => {
            let name = destination
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "download".into());
            let allowed = DOWNLOADS.load(Ordering::Relaxed)
                && (allowed_navigation(&url) || url.scheme() == "data")
                && safe_download(destination).is_some();
            if !allowed {
                tell("blocked", name);
                return false;
            }
            with_page(id, |page| {
                page.committed = true;
                page.downloads.insert(url.to_string(), name.clone());
            });
            if let Ok(mut last) = LAST_DOWNLOAD.lock() {
                *last = Some(destination.clone());
            }
            tell("started", name);
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            let known = with_page(id, |page| page.downloads.remove(url.as_str())).flatten();
            // A refused download also reports that it ended.
            let Some(name) = known else {
                return true;
            };
            if let (Some(path), Ok(mut last)) = (path, LAST_DOWNLOAD.lock()) {
                *last = Some(path);
            }
            tell(if success { "done" } else { "failed" }, name);
            true
        }
        _ => true,
    }
}

fn open_page(app: &AppHandle, id: &str, raw: &str, options: BrowserOpenOptions) -> Result<()> {
    let parsed = parse_page(raw)?;
    let label = page_label(id)?;
    let _guard = open_lock()
        .lock()
        .map_err(|_| Error::Other("could not open the page".into()))?;
    if app.get_webview(&label).is_some() {
        return Ok(());
    }
    let window = app
        .get_window("main")
        .ok_or_else(|| Error::Other("the window is not open".into()))?;
    if let Ok(mut all) = pages().lock() {
        all.insert(
            id.to_string(),
            Page {
                opened: Some(Instant::now()),
                ..Default::default()
            },
        );
    }
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let handle = |app: &AppHandle| (app.clone(), id.to_string());
    let (key_app, key_id) = handle(app);
    let (location_app, location_id) = handle(app);
    let (title_app, title_id) = handle(app);
    let (popup_app, popup_id) = handle(app);
    let (download_app, download_id) = handle(app);
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
        .focused(false)
        .incognito(options.private)
        .disable_drag_drop_handler()
        .initialization_script(key_script(&nonce))
        .on_navigation(move |url| {
            if url.scheme() == KEY_SCHEME {
                let Some(key) = page_key(url, &nonce) else {
                    return false;
                };
                let fresh = with_page(&key_id, |page| {
                    let now = Instant::now();
                    let fresh = page
                        .last_key
                        .is_none_or(|at| now.duration_since(at) > Duration::from_millis(60));
                    if fresh {
                        page.last_key = Some(now);
                    }
                    fresh
                });
                if fresh == Some(true) {
                    let _ = key_app.emit(
                        "browser-key",
                        BrowserKey {
                            id: key_id.clone(),
                            key: key.into(),
                        },
                    );
                }
                return false;
            }
            allowed_navigation(url)
        })
        .on_page_load(move |_webview, payload| {
            with_page(&location_id, |page| page.committed = true);
            let url = payload.url();
            if !allowed_page(url) {
                return;
            }
            let _ = location_app.emit(
                "browser-location",
                BrowserLocation {
                    id: location_id.clone(),
                    url: url.to_string(),
                    loading: payload.event() == PageLoadEvent::Started,
                },
            );
        })
        .on_document_title_changed(move |_webview, title| {
            let _ = title_app.emit(
                "browser-title",
                BrowserTitle {
                    id: title_id.clone(),
                    title,
                },
            );
        })
        .on_download(move |_webview, event| on_download(&download_app, &download_id, event))
        .on_new_window(move |url, _features| {
            if allowed_page(&url) {
                let _ = popup_app.emit(
                    "browser-popup",
                    BrowserPopup {
                        id: popup_id.clone(),
                        url: url.to_string(),
                    },
                );
            }
            NewWindowResponse::Deny
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .data_store_identifier(DATA_STORE)
        .user_agent(&mac::user_agent());
    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|err| {
            if let Ok(mut all) = pages().lock() {
                all.remove(id);
            }
            tauri_err(err)
        })?;
    webview.hide().map_err(tauri_err)?;
    let zoom = clamp_zoom(options.zoom);
    if zoom != 1.0 {
        let _ = webview.set_zoom(zoom);
    }
    #[cfg(target_os = "macos")]
    mac::set_gestures(&webview, SWIPE.load(Ordering::Relaxed));
    Ok(())
}

/// Cookies and storage of browsed sites, apart from the app's own. macOS 14 and later.
#[cfg(target_os = "macos")]
pub(crate) const DATA_STORE: [u8; 16] = *b"twanagent-browse";

#[cfg(target_os = "macos")]
pub(crate) fn user_agent() -> String {
    mac::user_agent()
}

fn place_page(
    app: &AppHandle,
    id: &str,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<()> {
    let webview = page_for(app, id)?;
    if !visible || !x.is_finite() || !y.is_finite() || width < 1.0 || height < 1.0 {
        #[cfg(target_os = "macos")]
        release_focus(app, &webview);
        return webview.hide().map_err(tauri_err);
    }
    if !width.is_finite()
        || !height.is_finite()
        || x < -200.0
        || y < -200.0
        || width > 16_000.0
        || height > 16_000.0
    {
        return Err(Error::Other("that page cannot be placed".into()));
    }
    webview
        .set_bounds(tauri::Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(width, height).into(),
        })
        .map_err(tauri_err)?;
    webview.show().map_err(tauri_err)
}

/// A hidden or closed page must not keep the keyboard.
#[cfg(target_os = "macos")]
fn release_focus(app: &AppHandle, webview: &tauri::Webview) {
    if let Some(main) = app.get_webview("main") {
        mac::hand_back_focus(webview, main);
    }
}

fn go_page(app: &AppHandle, id: &str, raw: &str) -> Result<()> {
    let parsed = parse_page(raw)?;
    let webview = page_for(app, id)?;
    with_page(id, |page| page.opened = Some(Instant::now()));
    webview.navigate(parsed).map_err(tauri_err)
}

#[cfg(not(target_os = "macos"))]
fn run_page(app: &AppHandle, id: &str, script: &str) -> Result<()> {
    page_for(app, id)?.eval(script).map_err(tauri_err)
}

fn close_page(app: &AppHandle, id: &str) -> Result<()> {
    let label = page_label(id)?;
    if let Ok(mut all) = pages().lock() {
        all.remove(id);
    }
    let Some(webview) = app.get_webview(&label) else {
        return Ok(());
    };
    #[cfg(target_os = "macos")]
    release_focus(app, &webview);
    webview.close().map_err(tauri_err)
}

fn open_pages(app: &AppHandle) -> Vec<tauri::Webview> {
    app.webviews()
        .into_iter()
        .filter(|(label, _)| label.starts_with("page-"))
        .map(|(_, webview)| webview)
        .collect()
}

/// Runs a script in the page and reads its JSON answer.
fn ask_page<T: serde::de::DeserializeOwned>(webview: &tauri::Webview, script: String) -> Result<T> {
    let (tx, rx) = mpsc::channel();
    webview
        .eval_with_callback(script, move |answer| {
            let _ = tx.send(answer);
        })
        .map_err(tauri_err)?;
    let answer = rx
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| Error::Other("the page did not respond".into()))?;
    serde_json::from_str(&answer).map_err(|_| Error::Other("the page did not answer".into()))
}

#[cfg(target_os = "macos")]
fn read_state(webview: &tauri::Webview) -> Result<BrowserPageState> {
    mac::state(webview)
}

#[cfg(not(target_os = "macos"))]
fn read_state(webview: &tauri::Webview) -> Result<BrowserPageState> {
    let mut state: BrowserPageState = ask_page(
        webview,
        "({url: location.href, title: document.title, loading: document.readyState !== 'complete', \
         back: window.navigation ? navigation.canGoBack : history.length > 1, \
         forward: window.navigation ? navigation.canGoForward : true})"
            .into(),
    )?;
    if let Ok(url) = webview.url() {
        state.url = url.to_string();
    }
    state.progress = if state.loading { 0.6 } else { 1.0 };
    Ok(state)
}

fn page_state(app: &AppHandle, id: &str) -> Result<BrowserPageState> {
    let webview = page_for(app, id)?;
    let mut state = read_state(&webview)?;
    if !state.url.parse::<Url>().is_ok_and(|url| allowed_page(&url)) {
        state.url.clear();
    }
    let waiting = with_page(id, |page| {
        !page.committed
            && page
                .opened
                .is_some_and(|at| at.elapsed() > Duration::from_millis(800))
    });
    // WebKit drops a load that failed without telling anyone.
    state.failed = cfg!(target_os = "macos") && waiting == Some(true) && !state.loading;
    state.title = state.title.chars().take(300).collect();
    Ok(state)
}

fn act(app: &AppHandle, id: &str, action: &str) -> Result<()> {
    if action == "blur" {
        return app
            .get_webview("main")
            .ok_or_else(|| Error::Other("the window is not open".into()))?
            .set_focus()
            .map_err(tauri_err);
    }
    let webview = page_for(app, id)?;
    match action {
        "focus" => webview.set_focus().map_err(tauri_err),
        "print" => webview.print().map_err(tauri_err),
        #[cfg(target_os = "macos")]
        "back" | "forward" | "stop" | "hard-reload" => mac::act(&webview, action),
        #[cfg(not(target_os = "macos"))]
        "back" => run_page(app, id, "history.back()"),
        #[cfg(not(target_os = "macos"))]
        "forward" => run_page(app, id, "history.forward()"),
        #[cfg(not(target_os = "macos"))]
        "stop" => run_page(app, id, "window.stop()"),
        #[cfg(not(target_os = "macos"))]
        "hard-reload" => run_page(app, id, "location.reload()"),
        _ => Err(Error::Other("unknown browser action".into())),
    }
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct BrowserFind {
    found: bool,
    count: u32,
}

/// Counts matches in the visible text. `fresh` starts over from the top.
fn count_script(query: &str, fresh: bool) -> String {
    let query = serde_json::to_string(query).unwrap_or_else(|_| "\"\"".into());
    format!(
        "(() => {{ const q = {query}.toLowerCase(); \
         if ({fresh} || !q) getSelection()?.removeAllRanges(); \
         if (!q || !document.body) return 0; \
         return Math.min(999, document.body.innerText.toLowerCase().split(q).length - 1); }})()"
    )
}

fn find_in_page(app: &AppHandle, id: &str, query: &str, back: bool, fresh: bool) -> Result<BrowserFind> {
    let webview = page_for(app, id)?;
    let query: String = query.chars().take(500).collect();
    let count: u32 = ask_page(&webview, count_script(&query, fresh)).unwrap_or(0);
    if query.is_empty() {
        return Ok(BrowserFind::default());
    }
    #[cfg(target_os = "macos")]
    let found = mac::find(&webview, &query, back)?;
    #[cfg(not(target_os = "macos"))]
    let found: bool = ask_page(
        &webview,
        format!(
            "window.find({}, false, {back}, true, false, false, false)",
            serde_json::to_string(&query)?
        ),
    )?;
    Ok(BrowserFind {
        found,
        count: if found { count.max(1) } else { 0 },
    })
}

/// Whether anything answers at a local address. Remote hosts are left to the
/// webview, which may reach them through a proxy.
fn reachable(raw: &str) -> Result<bool> {
    let url = parse_page(raw)?;
    let host = url.host_str().unwrap_or_default().to_string();
    if !loopback(&host) {
        return Ok(true);
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let host = host.trim_matches(['[', ']']).to_string();
    let Ok(addrs) = (host.as_str(), port).to_socket_addrs() else {
        return Ok(true);
    };
    let mut addrs: Vec<_> = addrs.collect();
    if host == "localhost" {
        addrs.push(([127, 0, 0, 1], port).into());
        addrs.push((std::net::Ipv6Addr::LOCALHOST, port).into());
    }
    Ok(addrs
        .iter()
        .any(|addr| TcpStream::connect_timeout(addr, Duration::from_millis(700)).is_ok()))
}

fn clear_data(app: &AppHandle) -> Result<()> {
    #[cfg(target_os = "macos")]
    return mac::clear_data(app, DATA_STORE);
    #[cfg(not(target_os = "macos"))]
    {
        let webview = app
            .get_webview("main")
            .ok_or_else(|| Error::Other("the window is not open".into()))?;
        for cookie in webview.cookies().map_err(tauri_err)? {
            let domain = cookie.domain().unwrap_or_default().to_ascii_lowercase();
            if domain.ends_with(".localhost") {
                continue;
            }
            let _ = webview.delete_cookie(cookie);
        }
        Ok(())
    }
}

fn reveal_download() -> Result<()> {
    let path = LAST_DOWNLOAD
        .lock()
        .ok()
        .and_then(|last| last.clone())
        .ok_or_else(|| Error::NotFound("nothing was downloaded yet".into()))?;
    #[cfg(target_os = "macos")]
    if path.exists() {
        std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&path)
            .status()?;
        return Ok(());
    }
    let dir = path
        .parent()
        .ok_or_else(|| Error::NotFound("that download is gone".into()))?;
    crate::workspace::open_path(dir)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_open(
    app: AppHandle,
    id: String,
    url: String,
    options: Option<BrowserOpenOptions>,
) -> Result<()> {
    off_main(move || open_page(&app, &id, &url, options.unwrap_or_default())).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_close(app: AppHandle, id: String) -> Result<()> {
    off_main(move || close_page(&app, &id)).await
}

/// Closes pages a reloaded window no longer knows about.
#[tauri::command(rename_all = "snake_case")]
pub async fn browser_reset(app: AppHandle) -> Result<()> {
    off_main(move || {
        if let Ok(mut all) = pages().lock() {
            all.clear();
        }
        for webview in open_pages(&app) {
            let _ = webview.close();
        }
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_configure(app: AppHandle, downloads: bool, swipe: bool) -> Result<()> {
    DOWNLOADS.store(downloads, Ordering::Relaxed);
    SWIPE.store(swipe, Ordering::Relaxed);
    off_main(move || {
        #[cfg(target_os = "macos")]
        for webview in open_pages(&app) {
            mac::set_gestures(&webview, swipe);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = app;
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_place(
    app: AppHandle,
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<()> {
    off_main(move || place_page(&app, &id, x, y, width, height, visible)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_back(app: AppHandle, id: String) -> Result<()> {
    off_main(move || act(&app, &id, "back")).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_forward(app: AppHandle, id: String) -> Result<()> {
    off_main(move || act(&app, &id, "forward")).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_reload(app: AppHandle, id: String) -> Result<()> {
    off_main(move || page_for(&app, &id)?.reload().map_err(tauri_err)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_go(app: AppHandle, id: String, url: String) -> Result<()> {
    off_main(move || go_page(&app, &id, &url)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_act(app: AppHandle, id: String, action: String) -> Result<()> {
    off_main(move || act(&app, &id, &action)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_state(app: AppHandle, id: String) -> Result<BrowserPageState> {
    off_main(move || page_state(&app, &id)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_zoom(app: AppHandle, id: String, zoom: f64) -> Result<()> {
    off_main(move || {
        page_for(&app, &id)?
            .set_zoom(clamp_zoom(zoom))
            .map_err(tauri_err)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_find(
    app: AppHandle,
    id: String,
    query: String,
    back: bool,
    fresh: bool,
) -> Result<BrowserFind> {
    off_main(move || find_in_page(&app, &id, &query, back, fresh)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_selection(app: AppHandle, id: String) -> Result<String> {
    off_main(move || {
        let text: String = ask_page(
            &page_for(&app, &id)?,
            "String(getSelection() || '').slice(0, 20000)".into(),
        )?;
        Ok(text)
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_capture(app: AppHandle, id: String, preview: bool) -> Result<String> {
    off_main(move || {
        let webview = page_for(&app, &id)?;
        #[cfg(target_os = "macos")]
        return crate::browser_shot::page_snapshot(&webview, preview);
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (webview, preview);
            Err(Error::Other(
                "Screenshots are only available on macOS.".into(),
            ))
        }
    })
    .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_reachable(url: String) -> Result<bool> {
    off_main(move || reachable(&url)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_clear_data(app: AppHandle) -> Result<()> {
    off_main(move || clear_data(&app)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_reveal_download() -> Result<()> {
    off_main(reveal_download).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        raw.parse().unwrap()
    }

    #[test]
    fn pages_are_http_only() {
        assert_eq!(
            page_url(" https://example.com/a ").unwrap(),
            "https://example.com/a"
        );
        assert!(page_url("http://localhost:3000").is_ok());
        assert!(page_url("http://example.com:1430").is_ok());
        assert!(page_url("http://localhost:1430").is_err());
        assert!(page_url("http://127.0.0.1:1430/").is_err());
        assert!(page_url("http://[::1]:1430/").is_err());
        assert!(page_url("http://localhost.:1430/").is_err());
        assert!(page_url("http://0.0.0.0:1430/").is_err());
        assert!(page_url("https://tauri.localhost/").is_err());
        assert!(page_url("http://asset.localhost/x").is_err());
        assert!(page_url("file:///etc/passwd").is_err());
        assert!(page_url("javascript:alert(1)").is_err());
        assert!(page_url("https://evil.test\nopen").is_err());
        assert!(page_url("https://").is_err());
        assert!(page_url("notaurl").is_err());
    }

    #[test]
    fn page_labels_cannot_target_the_main_webview() {
        assert_eq!(
            page_label("550e8400-e29b-41d4-a716-446655440000").unwrap(),
            "page-550e8400-e29b-41d4-a716-446655440000"
        );
        assert!(page_label("main").is_err());
        assert!(page_label("../main").is_err());
        assert!(page_label("page-main").is_err());
        assert!(page_label("").is_err());
        assert!(page_label("short").is_err());
    }

    #[test]
    fn frames_a_page_builds_may_load() {
        assert!(allowed_navigation(&url("about:blank")));
        assert!(allowed_navigation(&url("about:srcdoc")));
        assert!(allowed_navigation(&url("blob:https://example.com/1234")));
        assert!(!allowed_navigation(&url("blob:http://localhost:1430/1234")));
        assert!(!allowed_navigation(&url("about:config")));
        assert!(!allowed_navigation(&url("tauri://localhost/")));
        assert!(!allowed_navigation(&url("file:///etc/passwd")));
        assert!(page_url("about:blank").is_err());
    }

    #[test]
    fn only_known_keys_with_the_nonce_pass() {
        assert_eq!(page_key(&url("twanagent-key://abc/find"), "abc"), Some("find"));
        assert_eq!(page_key(&url("twanagent-key://xyz/find"), "abc"), None);
        assert_eq!(page_key(&url("twanagent-key://abc/quit"), "abc"), None);
        let script = key_script("abc");
        assert!(!script.contains("__"));
        for key in KEYS {
            assert!(script.contains(&format!("\"{key}\"")), "{key}");
        }
    }

    #[test]
    fn zoom_stays_in_range() {
        assert_eq!(clamp_zoom(0.0), 1.0);
        assert_eq!(clamp_zoom(f64::NAN), 1.0);
        assert_eq!(clamp_zoom(9.0), 3.0);
        assert_eq!(clamp_zoom(1.25), 1.25);
    }

    #[test]
    fn downloads_stay_in_their_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert!(safe_download(&dir.path().join("a.zip")).is_some());
        assert!(safe_download(&dir.path().join("../a.zip")).is_none());
        assert!(safe_download(Path::new("a.zip")).is_none());
    }

    #[test]
    fn only_local_addresses_are_probed() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(reachable(&format!("http://localhost:{port}/")).unwrap());
        // Not the freed port, which a test running alongside may take.
        assert!(!reachable("http://127.0.0.1:1/").unwrap());
        assert!(reachable("https://unreachable.invalid/").unwrap());
    }

    #[test]
    fn find_queries_are_quoted() {
        assert!(count_script("\"); alert(1); (\"", true).contains(r#""\"); alert(1); (\"""#));
    }
}
