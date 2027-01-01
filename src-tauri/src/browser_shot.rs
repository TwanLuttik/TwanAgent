//! Screenshots of a page the agent opened.
//!
//! A plain WKWebView, without the app's own bridge, is sized to the requested
//! viewport and snapped. Its window is never seen: it sits outside every
//! display and is fully transparent. The in-app page stays where the user left
//! it, and the picture is what the chat shows.

use serde_json::Value;
use tauri::AppHandle;

use crate::error::{Error, Result};

#[cfg(any(test, target_os = "macos"))]
use crate::browser::{allowed_page, loopback, page_url};
#[cfg(any(test, target_os = "macos"))]
use tauri::Url;

#[cfg(target_os = "macos")]
#[path = "browser_shot_mac.rs"]
mod mac;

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

/// The link to open. Spaces after the host are encoded, and a refusal says why.
#[cfg(any(test, target_os = "macos"))]
fn shot_url(raw: &str) -> Result<Url> {
    let raw = raw.trim();
    let mut link = raw.to_string();
    if let Some(scheme) = raw.find("://") {
        let start = scheme + 3;
        if let Some(end) = raw[start..].find(['/', '?', '#']) {
            let (host, rest) = raw.split_at(start + end);
            link = format!("{host}{}", rest.replace(' ', "%20"));
        }
    }
    let refused = || Error::Other("that link cannot be opened".into());
    match page_url(&link) {
        Ok(url) => url.parse().map_err(|_| refused()),
        Err(err) => {
            let Ok(url) = link.parse::<Url>() else {
                return Err(err);
            };
            if !matches!(url.scheme(), "http" | "https") || allowed_page(&url) {
                return Err(err);
            }
            let host = url.host_str().unwrap_or("");
            if loopback(host) {
                Err(Error::Other(format!(
                    "port {} on this machine is reserved for TwanAgent itself. Serve the page on another port.",
                    url.port_or_known_default().unwrap_or(0)
                )))
            } else {
                Err(Error::Other(format!(
                    "{host} cannot be opened. Use localhost or 127.0.0.1 instead."
                )))
            }
        }
    }
}

#[cfg(any(test, target_os = "macos"))]
fn is_local(url: &Url) -> bool {
    url.host_str().is_some_and(loopback)
}

/// Whether the page ended up somewhere other than asked. A trailing slash,
/// `www.`, or a move to https is the same place.
#[cfg(any(test, target_os = "macos"))]
fn moved(asked: &Url, landed: &str) -> bool {
    let Ok(landed) = landed.parse::<Url>() else {
        return false;
    };
    let place = |url: &Url| {
        let host = url.host_str().unwrap_or("");
        let port = match url.port() {
            Some(port) if port != 80 && port != 443 => format!(":{port}"),
            _ => String::new(),
        };
        format!(
            "{}{port}{}?{}",
            host.trim_start_matches("www."),
            url.path().trim_end_matches('/'),
            url.query().unwrap_or("")
        )
    };
    place(asked) != place(&landed)
}

/// What the watcher in `browser_shot.js` saw.
#[cfg(any(test, target_os = "macos"))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(default)]
struct PageState {
    url: String,
    #[serde(rename = "type")]
    kind: String,
    ready: String,
    hidden: bool,
    busy: String,
    content: bool,
    errors: Vec<String>,
    logged: Vec<String>,
    missing: Vec<String>,
}

#[cfg(target_os = "macos")]
impl PageState {
    fn is_html(&self) -> bool {
        self.kind.is_empty() || self.kind.contains("html")
    }
}

#[cfg(any(test, target_os = "macos"))]
#[derive(Clone, Debug, Default)]
struct Outcome {
    status: u16,
    blank: bool,
    unfinished: bool,
    page: PageState,
}

/// The line the model reads, then anything that went wrong on the way.
/// `src/lib/page-shot.ts` reads these lines back for the caption.
#[cfg(any(test, target_os = "macos"))]
fn shot_text(asked: &str, url: &Url, width: u32, height: u32, outcome: &Outcome) -> String {
    let mut lines = vec![format!("Captured {asked} ({width}×{height}).")];
    let page = &outcome.page;
    if moved(url, &page.url) {
        lines.push(format!("Redirected to {}", clip(&page.url, 500)));
    }
    if outcome.status >= 400 {
        lines.push(format!("The server answered HTTP {}.", outcome.status));
    }
    if outcome.unfinished {
        lines.push("The page was still loading when this was captured.".into());
    }
    if outcome.blank {
        lines.push(if page.content {
            "The screenshot is blank: the page has content, but none of it is visible.".into()
        } else {
            "The screenshot is blank: the page rendered nothing.".into()
        });
    }
    // Public sites log errors all the time. They matter there only when nothing showed.
    let local = is_local(url);
    let mut problems: Vec<&String> = Vec::new();
    if local || outcome.blank {
        problems.extend(&page.errors);
    }
    if outcome.blank || (local && problems.is_empty()) {
        problems.extend(&page.logged);
    }
    if local || outcome.blank {
        problems.extend(&page.missing);
    }
    if !problems.is_empty() {
        lines.push("Page errors:".into());
        lines.extend(
            problems
                .into_iter()
                .take(6)
                .map(|line| format!("- {}", clip(line, 300))),
        );
    }
    lines.join("\n")
}

#[cfg(any(test, target_os = "macos"))]
fn clip(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut cut: String = flat.chars().take(max).collect();
    cut.push('…');
    cut
}

/// Why a load failed, in words that say what to check.
#[cfg(any(test, target_os = "macos"))]
fn load_failure(url: &Url, code: isize, fallback: &str) -> String {
    let host = url.host_str().unwrap_or("the server");
    let place = format!("{host}:{}", url.port_or_known_default().unwrap_or(0));
    match code {
        -1004 | -1005 if is_local(url) => format!(
            "nothing answered on {place}. Check that the server is running and listening on that address."
        ),
        -1004 => format!("{place} refused the connection."),
        -1005 => format!("{place} closed the connection."),
        -1003 => format!("the host {host} was not found."),
        -1001 => format!("{place} took too long to answer."),
        -1009 => "this Mac is offline.".into(),
        -1007 => "the page redirected too many times.".into(),
        -1022 => "macOS blocks plain http to this host. Try https.".into(),
        // WebKit's "frame load interrupted" and "plug-in handled load".
        102 | 204 => "the server sent nothing to show (an empty response or a download).".into(),
        -1206..=-1200 => format!("the certificate of {host} is not trusted."),
        _ => format!("the page could not be opened: {fallback}"),
    }
}

/// True when every pixel is about the same color.
#[cfg(any(test, target_os = "macos"))]
fn uniform(pixels: &[u8], width: usize, height: usize, stride: usize, step: usize) -> bool {
    if width == 0 || height == 0 || step < 3 || pixels.len() < stride * height {
        return false;
    }
    let first = [pixels[0], pixels[1], pixels[2]];
    for y in 0..height {
        let row = &pixels[y * stride..y * stride + width * step];
        for px in row.chunks_exact(step) {
            if (0..3).any(|c| px[c].abs_diff(first[c]) > 6) {
                return false;
            }
        }
    }
    true
}

/// Open `url` in the agent browser and return one PNG, plus the line the model reads.
pub(crate) fn capture(
    app: &AppHandle,
    data_dir: &std::path::Path,
    conversation_id: &str,
    arguments: &str,
) -> Result<BrowserShot> {
    // WebKit work goes to the main queue directly.
    let _ = app;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (data_dir, conversation_id, arguments);
        return Err(Error::Other(
            "Browser screenshots are only available on macOS.".into(),
        ));
    }
    #[cfg(target_os = "macos")]
    {
        capture_mac(data_dir, conversation_id, arguments)
    }
}

#[cfg(target_os = "macos")]
fn capture_mac(
    data_dir: &std::path::Path,
    conversation_id: &str,
    arguments: &str,
) -> Result<BrowserShot> {
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// One capture at a time. Holds the last page each chat opened.
    static LAST: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

    let args: Value = serde_json::from_str(arguments).unwrap_or(Value::Null);
    let raw = args
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let (width, height) = viewport(number_arg(&args, "width"), number_arg(&args, "height"));
    let pause = settle_ms(number_arg(&args, "settle_ms").map(|ms| ms.max(0.0) as u64));
    let chat = conversation_id.trim();

    let mut guard = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let last = guard.get_or_insert_with(HashMap::new);
    let asked = if raw.is_empty() {
        last.get(chat)
            .cloned()
            .ok_or_else(|| Error::Other("Pass a url to open.".into()))?
    } else {
        raw
    };
    let url = shot_url(&asked)?;
    let (png, outcome) = mac::shoot(&url, width, height, pause)?;
    let landed = if outcome.page.url.is_empty() {
        url.to_string()
    } else {
        outcome.page.url.clone()
    };
    if last.len() > 200 {
        last.clear();
    }
    last.insert(chat.to_string(), landed);
    drop(guard);

    let image = crate::image::prepare_image(
        data_dir,
        &png,
        &format!("{}.png", url.host_str().unwrap_or("page")),
        if chat.is_empty() { None } else { Some(chat) },
    )?;
    let text = crate::credentials::redact_seen(shot_text(
        &asked,
        &url,
        image.width,
        image.height,
        &outcome,
    ));
    let images = vec![serde_json::to_value(image).unwrap_or(Value::Null)];
    Ok(BrowserShot { text, images })
}

/// A picture of an open page. `preview` is a quick JPEG that stands in for the
/// page while a menu covers it.
#[cfg(target_os = "macos")]
pub(crate) fn page_snapshot(webview: &tauri::Webview, preview: bool) -> Result<String> {
    use base64::Engine;
    use std::time::Duration;
    let (tx, rx) = std::sync::mpsc::channel();
    webview
        .with_webview(move |platform| unsafe {
            let view: &objc2_web_kit::WKWebView = &*platform.inner().cast();
            start_snapshot(view, !preview, move |image, error| {
                let _ =
                    tx.send(encode_snapshot(image, error, preview, false).map(|(bytes, _)| bytes));
            });
        })
        .map_err(|err| Error::Other(err.to_string()))?;
    let wait = Duration::from_millis(if preview { 600 } else { 10_000 });
    let bytes = rx
        .recv_timeout(wait)
        .map_err(|_| Error::Other("the screenshot timed out".into()))??;
    Ok(format!(
        "data:image/{};base64,{}",
        if preview { "jpeg" } else { "png" },
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[cfg(target_os = "macos")]
unsafe fn start_snapshot(
    view: &objc2_web_kit::WKWebView,
    fresh: bool,
    done: impl Fn(*mut objc2_app_kit::NSImage, *mut objc2_foundation::NSError) + 'static,
) {
    use objc2::MainThreadMarker;
    use objc2_foundation::NSError;
    use objc2_web_kit::WKSnapshotConfiguration;

    let Some(mtm) = MainThreadMarker::new() else {
        done(std::ptr::null_mut(), std::ptr::null_mut());
        return;
    };
    let config = WKSnapshotConfiguration::new(mtm);
    config.setAfterScreenUpdates(fresh);
    let handler = block2::RcBlock::new(
        move |image: *mut objc2_app_kit::NSImage, error: *mut NSError| done(image, error),
    );
    view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &handler);
}

/// Encoded bytes, and with `inspect` whether the picture is one flat color.
#[cfg(target_os = "macos")]
fn encode_snapshot(
    image: *mut objc2_app_kit::NSImage,
    error: *mut objc2_foundation::NSError,
    preview: bool,
    inspect: bool,
) -> Result<(Vec<u8>, bool)> {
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
    let mut blank = false;
    if inspect && rep.bitsPerSample() == 8 && !rep.isPlanar() && !rep.bitmapData().is_null() {
        let (width, height) = (
            rep.pixelsWide().max(0) as usize,
            rep.pixelsHigh().max(0) as usize,
        );
        let (stride, step) = (
            rep.bytesPerRow().max(0) as usize,
            (rep.bitsPerPixel() / 8).max(0) as usize,
        );
        if stride >= width * step {
            let pixels = unsafe { std::slice::from_raw_parts(rep.bitmapData(), stride * height) };
            blank = uniform(pixels, width, height, stride, step);
        }
    }
    let props: Retained<NSDictionary<NSBitmapImageRepPropertyKey, AnyObject>> = NSDictionary::new();
    let kind = if preview {
        NSBitmapImageFileType::JPEG
    } else {
        NSBitmapImageFileType::PNG
    };
    let Some(png) = (unsafe { rep.representationUsingType_properties(kind, &props) }) else {
        return Err(Error::Other("the page could not be captured".into()));
    };
    let bytes = png.to_vec();
    if bytes.is_empty() {
        return Err(Error::Other("the screenshot was empty".into()));
    }
    Ok((bytes, blank))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        shot_url(raw).unwrap()
    }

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

    #[test]
    fn links_take_spaces_and_refusals_explain() {
        assert_eq!(
            url("http://localhost:1499/a?q=one two").query(),
            Some("q=one%20two")
        );
        let reserved = shot_url("http://localhost:1430/x").unwrap_err().to_string();
        assert!(reserved.contains("another port"), "{reserved}");
        assert!(shot_url("file:///etc/passwd").is_err());
        assert!(shot_url("http://exa mple.com/").is_err());
        assert!(shot_url("http://tauri.localhost/").is_err());
    }

    #[test]
    fn a_clean_capture_is_one_line() {
        let outcome = Outcome {
            status: 200,
            page: PageState {
                url: "https://www.example.com/".into(),
                errors: vec!["noise".into()],
                ..Default::default()
            },
            ..Default::default()
        };
        assert_eq!(
            shot_text(
                "http://example.com",
                &url("http://example.com"),
                800,
                600,
                &outcome
            ),
            "Captured http://example.com (800×600)."
        );
    }

    #[test]
    fn problems_follow_the_first_line() {
        let outcome = Outcome {
            status: 500,
            blank: true,
            unfinished: true,
            page: PageState {
                url: "http://localhost:3000/login".into(),
                errors: vec!["TypeError: boom\n  at x".into()],
                ..Default::default()
            },
        };
        let text = shot_text(
            "http://localhost:3000/",
            &url("http://localhost:3000/"),
            800,
            600,
            &outcome,
        );
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[1], "Redirected to http://localhost:3000/login");
        assert_eq!(lines[2], "The server answered HTTP 500.");
        assert!(lines[3].contains("still loading"));
        assert!(lines[4].starts_with("The screenshot is blank"));
        assert_eq!(&lines[5..], ["Page errors:", "- TypeError: boom at x"]);
    }

    #[test]
    fn a_dead_local_server_is_named() {
        assert!(load_failure(&url("http://127.0.0.1:5199/"), -1004, "").contains("127.0.0.1:5199"));
        assert!(load_failure(&url("https://example.com/"), -1, "odd").ends_with("odd"));
    }

    #[test]
    fn flat_pixels_are_blank() {
        let mut pixels = vec![30u8; 20 * 10 * 4];
        assert!(uniform(&pixels, 20, 10, 80, 4));
        pixels[4 * 80 + 8 * 4] = 200;
        assert!(!uniform(&pixels, 20, 10, 80, 4));
        assert!(!uniform(&[], 0, 0, 0, 4));
    }
}
