//! Screenshots of a page the agent opened.
//!
//! A separate Browser window is sized to the requested viewport and snapped
//! with WKWebView. The in-app page stays where the user left it, and the
//! picture is what the chat shows.

use serde_json::Value;
use tauri::AppHandle;

use crate::error::{Error, Result};

#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(target_os = "macos")]
use std::sync::mpsc::{self, Receiver, Sender};
#[cfg(target_os = "macos")]
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::time::Duration;

#[cfg(target_os = "macos")]
use tauri::{LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "macos")]
use crate::browser::{allowed_page, page_url};
#[cfg(target_os = "macos")]
use crate::image::{prepare_image, PreparedImage};

#[cfg(target_os = "macos")]
const WINDOW: &str = "agent-browser";
#[cfg(target_os = "macos")]
const LOAD_WAIT: Duration = Duration::from_secs(20);
/// Kept off the desktop. A window that has never been in the hierarchy does not paint.
#[cfg(target_os = "macos")]
const OFFSCREEN: (f64, f64) = (-8_000.0, -8_000.0);

#[cfg(target_os = "macos")]
struct LoadWait {
    id: u64,
    label: String,
    tx: Sender<String>,
}

#[cfg(target_os = "macos")]
fn load_waiters() -> &'static Mutex<Vec<LoadWait>> {
    static WAITERS: Mutex<Vec<LoadWait>> = Mutex::new(Vec::new());
    &WAITERS
}

#[cfg(target_os = "macos")]
fn next_wait_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[cfg(target_os = "macos")]
fn capture_lock() -> &'static Mutex<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    &LOCK
}

pub(crate) struct BrowserShot {
    pub text: String,
    pub images: Vec<Value>,
}

/// Width and height in points. Missing or wild numbers fall back to 1280×800.
///
/// The Windows library build does not take a screenshot, so this stays out of
/// that binary. Tests still compile it.
#[cfg(any(test, target_os = "macos"))]
pub(crate) fn viewport(width: Option<f64>, height: Option<f64>) -> (f64, f64) {
    let width = width.filter(|value| value.is_finite()).unwrap_or(1280.0);
    let height = height.filter(|value| value.is_finite()).unwrap_or(800.0);
    (width.clamp(320.0, 1600.0), height.clamp(240.0, 1200.0))
}

#[cfg(any(test, target_os = "macos"))]
pub(crate) fn settle_ms(value: Option<u64>) -> u64 {
    value.unwrap_or(800).clamp(0, 5_000)
}

#[cfg(target_os = "macos")]
fn number_arg(args: &Value, key: &str) -> Option<f64> {
    let value = args.get(key)?;
    value
        .as_f64()
        .or_else(|| value.as_u64().map(|n| n as f64))
        .or_else(|| value.as_i64().map(|n| n as f64))
}

#[cfg(target_os = "macos")]
fn host_of(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .filter(|host| !host.is_empty())
        .unwrap_or_else(|| "page".into())
}

#[cfg(target_os = "macos")]
fn same_page(left: &str, right: &str) -> bool {
    left.trim_end_matches('/') == right.trim_end_matches('/')
}

#[cfg(target_os = "macos")]
fn notify_load(label: &str, url: &str) {
    let Ok(mut waiters) = load_waiters().lock() else {
        return;
    };
    let pending = std::mem::take(&mut *waiters);
    let mut keep = Vec::new();
    for wait in pending {
        if wait.label == label {
            let _ = wait.tx.send(url.to_string());
        } else {
            keep.push(wait);
        }
    }
    *waiters = keep;
}

#[cfg(target_os = "macos")]
fn listen_load(label: &str) -> (u64, Receiver<String>) {
    let (tx, rx) = mpsc::channel();
    let id = next_wait_id();
    if let Ok(mut waiters) = load_waiters().lock() {
        waiters.push(LoadWait {
            id,
            label: label.to_string(),
            tx,
        });
    }
    (id, rx)
}

#[cfg(target_os = "macos")]
fn cancel_load(id: u64) {
    if let Ok(mut waiters) = load_waiters().lock() {
        waiters.retain(|wait| wait.id != id);
    }
}

#[cfg(target_os = "macos")]
fn on_main<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(work());
    })
    .map_err(|err| Error::Other(err.to_string()))?;
    rx.recv_timeout(Duration::from_secs(15))
        .map_err(|_| Error::Other("the browser did not respond".into()))?
}

/// Open `url` in the agent browser and return one PNG, plus the line the model reads.
pub(crate) fn capture(
    app: &AppHandle,
    data_dir: &std::path::Path,
    conversation_id: &str,
    arguments: &str,
) -> Result<BrowserShot> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, data_dir, conversation_id, arguments);
        return Err(Error::Other(
            "Browser screenshots are only available on macOS.".into(),
        ));
    }
    #[cfg(target_os = "macos")]
    {
        let _guard = capture_lock()
            .lock()
            .map_err(|_| Error::Other("the browser is busy".into()))?;
        capture_mac(app, data_dir, conversation_id, arguments)
    }
}

#[cfg(target_os = "macos")]
fn capture_mac(
    app: &AppHandle,
    data_dir: &std::path::Path,
    conversation_id: &str,
    arguments: &str,
) -> Result<BrowserShot> {
    let args: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
    let raw = args
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let (width, height) = viewport(number_arg(&args, "width"), number_arg(&args, "height"));
    let pause = settle_ms(args.get("settle_ms").and_then(Value::as_u64));
    let app = app.clone();
    let (wait_id, loaded) = listen_load(WINDOW);
    let opened = on_main(&app, {
        let app = app.clone();
        let raw = raw.clone();
        move || open_agent_window(&app, &raw, width, height)
    });
    if let Err(err) = opened {
        cancel_load(wait_id);
        return Err(err);
    }
    let loaded_url = match loaded.recv_timeout(LOAD_WAIT) {
        Ok(url) => url,
        Err(_) => {
            cancel_load(wait_id);
            return Err(Error::Other("the page did not finish loading".into()));
        }
    };
    if pause > 0 {
        std::thread::sleep(Duration::from_millis(pause));
    }
    let png = snapshot_png(&app)?;
    let chat = conversation_id.trim();
    let shown = if raw.is_empty() { loaded_url } else { raw };
    let stored = prepare_image(
        data_dir,
        &png,
        &format!("{}.png", host_of(&shown)),
        if chat.is_empty() { None } else { Some(chat) },
    )?;
    Ok(shot_message(&shown, &stored))
}

#[cfg(target_os = "macos")]
fn open_agent_window(app: &AppHandle, raw: &str, width: f64, height: f64) -> Result<()> {
    let existing = app.get_webview_window(WINDOW);
    let target = if raw.is_empty() {
        existing
            .as_ref()
            .and_then(|window| window.url().ok())
            .map(|url| url.to_string())
            .filter(|url| page_url(url).is_ok())
            .ok_or_else(|| Error::Other("Pass a url to open.".into()))?
    } else {
        page_url(raw)?
    };
    let parsed: Url = target
        .parse()
        .map_err(|_| Error::Other("that link cannot be opened".into()))?;
    if let Some(window) = existing {
        let _ = window.set_focusable(false);
        let _ = window.set_position(LogicalPosition::new(OFFSCREEN.0, OFFSCREEN.1));
        window
            .set_size(LogicalSize::new(width, height))
            .map_err(|err| Error::Other(err.to_string()))?;
        let current = window
            .url()
            .ok()
            .map(|url| url.to_string())
            .unwrap_or_default();
        if same_page(&current, &target) {
            window
                .reload()
                .map_err(|err| Error::Other(err.to_string()))?;
        } else {
            window
                .navigate(parsed)
                .map_err(|err| Error::Other(err.to_string()))?;
        }
        return Ok(());
    }
    WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::External(parsed))
        .title(format!("Browser — {}", host_of(&target)))
        .inner_size(width, height)
        .position(OFFSCREEN.0, OFFSCREEN.1)
        .visible(false)
        .focused(false)
        .focusable(false)
        .skip_taskbar(true)
        .shadow(false)
        .on_navigation(|url| allowed_page(url))
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(|window, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            let url = payload.url();
            if !allowed_page(url) {
                return;
            }
            notify_load(window.label(), url.as_str());
        })
        .build()
        .map_err(|err| Error::Other(err.to_string()))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn shot_message(url: &str, image: &PreparedImage) -> BrowserShot {
    let text = format!("Captured {url} ({}×{}).", image.width, image.height);
    let images = vec![serde_json::to_value(image).unwrap_or(Value::Null)];
    BrowserShot { text, images }
}

#[cfg(target_os = "macos")]
fn snapshot_png(app: &AppHandle) -> Result<Vec<u8>> {
    let window = app
        .get_webview_window(WINDOW)
        .ok_or_else(|| Error::Other("the browser window is not open".into()))?;
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |platform| unsafe { start_snapshot(platform, tx) })
        .map_err(|err| Error::Other(err.to_string()))?;
    rx.recv_timeout(Duration::from_secs(10))
        .map_err(|_| Error::Other("the screenshot timed out".into()))?
}

#[cfg(target_os = "macos")]
unsafe fn start_snapshot(platform: tauri::webview::PlatformWebview, tx: Sender<Result<Vec<u8>>>) {
    use objc2::MainThreadMarker;
    use objc2_foundation::NSError;
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

    let Some(mtm) = MainThreadMarker::new() else {
        let _ = tx.send(Err(Error::Other(
            "the screenshot has to run on the main thread".into(),
        )));
        return;
    };
    // A hidden window is ordered out, and WebKit will not paint it. Bring it
    // on screen off the desktop without making it key, then hide it again.
    let window = platform.ns_window() as usize;
    order_offscreen(window as *mut std::ffi::c_void);
    let view: &WKWebView = &*platform.inner().cast();
    let config = WKSnapshotConfiguration::new(mtm);
    config.setAfterScreenUpdates(true);
    let handler = block2::RcBlock::new(
        move |image: *mut objc2_app_kit::NSImage, error: *mut NSError| {
            let result = png_from_snapshot(image, error);
            order_out(window as *mut std::ffi::c_void);
            let _ = tx.send(result);
        },
    );
    view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &handler);
}

#[cfg(target_os = "macos")]
unsafe fn order_offscreen(window: *mut std::ffi::c_void) {
    if window.is_null() {
        return;
    }
    let window: &objc2::runtime::AnyObject = &*window.cast();
    let _: () = objc2::msg_send![window, orderFrontRegardless];
}

#[cfg(target_os = "macos")]
unsafe fn order_out(window: *mut std::ffi::c_void) {
    if window.is_null() {
        return;
    }
    let window: &objc2::runtime::AnyObject = &*window.cast();
    let _: () = objc2::msg_send![window, orderOut: None::<&objc2::runtime::AnyObject>];
}

#[cfg(target_os = "macos")]
fn png_from_snapshot(
    image: *mut objc2_app_kit::NSImage,
    error: *mut objc2_foundation::NSError,
) -> Result<Vec<u8>> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSImage,
    };
    use objc2_foundation::NSDictionary;

    if image.is_null() {
        let message = if error.is_null() {
            "the page could not be captured".to_string()
        } else {
            unsafe { &*error }.localizedDescription().to_string()
        };
        return Err(Error::Other(message));
    }
    let image: &NSImage = unsafe { &*image };
    let Some(tiff) = image.TIFFRepresentation() else {
        return Err(Error::Other("the page could not be captured".into()));
    };
    let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) else {
        return Err(Error::Other("the page could not be captured".into()));
    };
    let props: Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> = NSDictionary::new();
    let Some(png) =
        (unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) })
    else {
        return Err(Error::Other("the page could not be captured".into()));
    };
    let bytes = png.to_vec();
    if bytes.is_empty() {
        return Err(Error::Other("the screenshot was empty".into()));
    }
    let _ = error;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::{settle_ms, viewport};

    #[test]
    fn the_viewport_falls_back_and_stays_in_range() {
        assert_eq!(viewport(None, None), (1280.0, 800.0));
        assert_eq!(viewport(Some(390.0), Some(844.0)), (390.0, 844.0));
        assert_eq!(viewport(Some(10.0), Some(9_000.0)), (320.0, 1200.0));
        assert_eq!(
            viewport(Some(f64::NAN), Some(f64::INFINITY)),
            (1280.0, 800.0)
        );
    }

    #[test]
    fn settle_time_is_capped() {
        assert_eq!(settle_ms(None), 800);
        assert_eq!(settle_ms(Some(0)), 0);
        assert_eq!(settle_ms(Some(9_000)), 5_000);
    }
}
