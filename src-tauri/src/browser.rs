//! In-app pages. A chat link opens a child webview over the center pane.
//! The main webview stays on the app. Only http(s) is loaded, and a page
//! cannot target the main webview by label.

use std::sync::Mutex;

use tauri::webview::{NewWindowResponse, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

use crate::error::{Error, Result};
use crate::workspace::off_main;

#[derive(Clone, serde::Serialize)]
struct BrowserLocation {
    id: String,
    url: String,
}

#[derive(Clone, serde::Serialize)]
struct BrowserTitle {
    id: String,
    title: String,
}

#[derive(Clone, serde::Serialize)]
struct BrowserPopup {
    url: String,
}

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

/// `page-` plus a hex id. `main` and path tricks never match.
fn page_label(id: &str) -> Result<String> {
    let ok = (8..=80).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    if !ok {
        return Err(Error::Other("that page cannot be opened".into()));
    }
    Ok(format!("page-{id}"))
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
    if host.ends_with(".localhost") {
        return false;
    }
    let port = url.port_or_known_default().unwrap_or(0);
    let loopback = host == "localhost" || host == "127.0.0.1" || host == "::1";
    !(loopback && port == 1430)
}

fn tauri_err(err: tauri::Error) -> Error {
    Error::Other(err.to_string())
}

fn page_for(app: &AppHandle, id: &str) -> Result<tauri::Webview> {
    let label = page_label(id)?;
    app.get_webview(&label)
        .ok_or_else(|| Error::NotFound("that page is not open".into()))
}

fn open_page(app: &AppHandle, id: &str, raw: &str) -> Result<()> {
    let url = page_url(raw)?;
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
    let parsed: Url = url
        .parse()
        .map_err(|_| Error::Other("that link cannot be opened".into()))?;
    let location_app = app.clone();
    let title_app = app.clone();
    let popup_app = app.clone();
    let location_id = id.to_string();
    let title_id = location_id.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
        .on_navigation(|url| allowed_page(url))
        .on_page_load(move |_webview, payload| {
            let url = payload.url();
            if !allowed_page(url) {
                return;
            }
            let _ = location_app.emit(
                "browser-location",
                BrowserLocation {
                    id: location_id.clone(),
                    url: url.to_string(),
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
        .on_new_window(move |url, _features| {
            if allowed_page(&url) {
                let _ = popup_app.emit(
                    "browser-popup",
                    BrowserPopup {
                        url: url.to_string(),
                    },
                );
            }
            NewWindowResponse::Deny
        });
    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(tauri_err)?;
    webview.hide().map_err(tauri_err)?;
    Ok(())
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
        .set_position(LogicalPosition::new(x, y))
        .map_err(tauri_err)?;
    webview
        .set_size(LogicalSize::new(width, height))
        .map_err(tauri_err)?;
    webview.show().map_err(tauri_err)
}

fn go_page(app: &AppHandle, id: &str, raw: &str) -> Result<()> {
    let url = page_url(raw)?;
    let parsed: Url = url
        .parse()
        .map_err(|_| Error::Other("that link cannot be opened".into()))?;
    page_for(app, id)?.navigate(parsed).map_err(tauri_err)
}

fn run_page(app: &AppHandle, id: &str, script: &'static str) -> Result<()> {
    page_for(app, id)?.eval(script).map_err(tauri_err)
}

fn close_page(app: &AppHandle, id: &str) -> Result<()> {
    let label = page_label(id)?;
    let Some(webview) = app.get_webview(&label) else {
        return Ok(());
    };
    webview.close().map_err(tauri_err)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_open(app: AppHandle, id: String, url: String) -> Result<()> {
    off_main(move || open_page(&app, &id, &url)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_close(app: AppHandle, id: String) -> Result<()> {
    off_main(move || close_page(&app, &id)).await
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
    off_main(move || run_page(&app, &id, "history.back()")).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_forward(app: AppHandle, id: String) -> Result<()> {
    off_main(move || run_page(&app, &id, "history.forward()")).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_reload(app: AppHandle, id: String) -> Result<()> {
    off_main(move || page_for(&app, &id)?.reload().map_err(tauri_err)).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn browser_go(app: AppHandle, id: String, url: String) -> Result<()> {
    off_main(move || go_page(&app, &id, &url)).await
}

#[cfg(test)]
mod tests {
    use super::{page_label, page_url};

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
}
