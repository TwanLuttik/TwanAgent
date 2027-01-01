//! WebKit controls Tauri does not expose.

use std::ptr::NonNull;
use std::sync::mpsc;
use std::time::Duration;

use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_foundation::{NSArray, NSDate, NSProcessInfo, NSString, NSUUID};
use objc2_web_kit::{WKFindConfiguration, WKFindResult, WKWebView, WKWebsiteDataRecord, WKWebsiteDataStore};

use super::BrowserPageState;
use crate::error::{Error, Result};

fn no_answer() -> Error {
    Error::Other("the page did not respond".into())
}

fn with_view(webview: &tauri::Webview, work: impl FnOnce(&WKWebView) + Send + 'static) -> Result<()> {
    webview
        .with_webview(move |platform| {
            if let Some(view) = unsafe { platform.inner().cast::<WKWebView>().as_ref() } {
                work(view);
            }
        })
        .map_err(super::tauri_err)
}

fn os_major() -> isize {
    NSProcessInfo::processInfo().operatingSystemVersion().majorVersion
}

/// WKWebView leaves Safari out of its name, and some sites then serve a cut-down page.
pub(super) fn user_agent() -> String {
    let major = os_major();
    // Safari 26 shipped with macOS 26. Before that Safari ran three ahead.
    let safari = if major >= 26 { major } else { (major + 3).max(15) };
    format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{safari}.0 Safari/605.1.15"
    )
}

pub(super) fn set_gestures(webview: &tauri::Webview, on: bool) {
    let _ = with_view(webview, move |view| unsafe {
        view.setAllowsBackForwardNavigationGestures(on);
        view.setAllowsMagnification(true);
    });
}

pub(super) fn state(webview: &tauri::Webview) -> Result<BrowserPageState> {
    let (tx, rx) = mpsc::channel();
    with_view(webview, move |view| unsafe {
        let _ = tx.send(BrowserPageState {
            // Tauri's own getter panics while a page has no address.
            url: view
                .URL()
                .and_then(|url| url.absoluteString())
                .map(|url| url.to_string())
                .unwrap_or_default(),
            title: view.title().map(|title| title.to_string()).unwrap_or_default(),
            loading: view.isLoading(),
            progress: view.estimatedProgress(),
            back: view.canGoBack(),
            forward: view.canGoForward(),
            failed: false,
        });
    })?;
    rx.recv_timeout(Duration::from_secs(3)).map_err(|_| no_answer())
}

pub(super) fn act(webview: &tauri::Webview, action: &str) -> Result<()> {
    let action = action.to_string();
    with_view(webview, move |view| unsafe {
        match action.as_str() {
            "back" => drop(view.goBack()),
            "forward" => drop(view.goForward()),
            "stop" => view.stopLoading(),
            "hard-reload" => drop(view.reloadFromOrigin()),
            _ => {}
        }
    })
}

pub(super) fn find(webview: &tauri::Webview, query: &str, back: bool) -> Result<bool> {
    let (tx, rx) = mpsc::channel();
    let query = query.to_string();
    with_view(webview, move |view| unsafe {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let config = WKFindConfiguration::new(mtm);
        config.setBackwards(back);
        config.setWraps(true);
        let done = block2::RcBlock::new(move |result: NonNull<WKFindResult>| {
            let _ = tx.send(result.as_ref().matchFound());
        });
        view.findString_withConfiguration_completionHandler(
            &NSString::from_str(&query),
            Some(&config),
            &done,
        );
    })?;
    rx.recv_timeout(Duration::from_secs(5)).map_err(|_| no_answer())
}

/// Gives the keyboard back to the app when this page holds it.
pub(super) fn hand_back_focus(webview: &tauri::Webview, main: tauri::Webview) {
    let _ = with_view(webview, move |view| {
        let Some(window) = view.window() else {
            return;
        };
        let Some(responder) = window.firstResponder() else {
            return;
        };
        let inside = responder
            .downcast_ref::<objc2_app_kit::NSView>()
            .is_some_and(|held| held.isDescendantOf(view));
        if inside {
            let _ = main.set_focus();
        }
    });
}

pub(super) fn clear_data(app: &tauri::AppHandle, store: [u8; 16]) -> Result<()> {
    let (tx, rx) = mpsc::channel::<()>();
    app.run_on_main_thread(move || unsafe {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let types = WKWebsiteDataStore::allWebsiteDataTypes(mtm);
        let done = block2::RcBlock::new(move || {
            let _ = tx.send(());
        });
        if os_major() >= 14 {
            let store = WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(store), mtm);
            store.removeDataOfTypes_modifiedSince_completionHandler(
                &types,
                &NSDate::dateWithTimeIntervalSince1970(0.0),
                &done,
            );
            return;
        }
        // Older systems share one store, where the app's own data is filed under `localhost`.
        let store = WKWebsiteDataStore::defaultDataStore(mtm);
        let (held, kinds) = (store.clone(), types.clone());
        let fetched = block2::RcBlock::new(move |records: NonNull<NSArray<WKWebsiteDataRecord>>| {
            let sites: Vec<Retained<WKWebsiteDataRecord>> = records
                .as_ref()
                .to_vec()
                .into_iter()
                .filter(|record| !record.displayName().to_string().eq_ignore_ascii_case("localhost"))
                .collect();
            held.removeDataOfTypes_forDataRecords_completionHandler(
                &kinds,
                &NSArray::from_retained_slice(&sites),
                &done,
            );
        });
        store.fetchDataRecordsOfTypes_completionHandler(&types, &fetched);
    })
    .map_err(super::tauri_err)?;
    rx.recv_timeout(Duration::from_secs(20))
        .map_err(|_| Error::Other("clearing site data took too long".into()))
}
