mod control;
mod model;
mod store;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

use crate::appdb;
use crate::error::{Error, Result};
use crate::state::AppState;

const OPT_IN_KEY: &str = "assistant.opt_in";
const CODING_MODEL_KEY: &str = "assistant.coding_model";
const GRANTS_KEY: &str = "assistant.grants";
const PILL: &str = "assistant";
const PILL_WIDTH: f64 = 380.0;
const PILL_HEIGHT: f64 = 148.0;
const EVENT: &str = "assistant-download";

static DOWNLOADING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize)]
pub struct AssistantStatus {
    pub platform_ok: bool,
    pub opted_in: bool,
    pub model: String,
    pub received: u64,
    pub total: u64,
    pub coding_model: String,
    pub shortcut: String,
    pub folder: String,
    pub grants: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
struct DownloadEvent {
    received: u64,
    total: u64,
    done: bool,
    error: String,
}

pub fn install_shortcut(app: AppHandle) {
    #[cfg(target_os = "macos")]
    install_mac_shortcut(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn platform_ok() -> bool {
    cfg!(all(target_os = "macos", target_arch = "aarch64")) && macos_major() >= 27
}

fn macos_major() -> u32 {
    static MAJOR: OnceLock<u32> = OnceLock::new();
    *MAJOR.get_or_init(|| {
        let Ok(output) = std::process::Command::new("sw_vers").arg("-productVersion").output() else {
            return 0;
        };
        let text = String::from_utf8_lossy(&output.stdout);
        text.split('.').next().unwrap_or("0").trim().parse().unwrap_or(0)
    })
}

fn setting(data_dir: &Path, key: &str) -> String {
    let Ok(conn) = appdb::open(data_dir) else {
        return String::new();
    };
    appdb::get_setting(&conn, key)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn write_setting(data_dir: &Path, key: &str, value: &str) -> Result<()> {
    let conn = appdb::open(data_dir)?;
    appdb::set_setting(&conn, key, value)
}

fn opted_in(data_dir: &Path) -> bool {
    setting(data_dir, OPT_IN_KEY) == "1"
}

fn grants(data_dir: &Path) -> HashMap<String, String> {
    let raw = setting(data_dir, GRANTS_KEY);
    serde_json::from_str(&raw).unwrap_or_default()
}

fn status_for(data_dir: &Path) -> AssistantStatus {
    let (model, received) = model::model_progress(data_dir);
    AssistantStatus {
        platform_ok: platform_ok(),
        opted_in: opted_in(data_dir),
        model: match model {
            model::ModelFileStatus::Missing => "missing",
            model::ModelFileStatus::Partial => "partial",
            model::ModelFileStatus::Ready => "ready",
        }
        .into(),
        received,
        total: model::MODEL_BYTES,
        coding_model: setting(data_dir, CODING_MODEL_KEY),
        shortcut: "Command+Shift+Space".into(),
        folder: store::workspace_dir(data_dir).to_string_lossy().into_owned(),
        grants: grants(data_dir),
    }
}

fn show_if_enabled(app: &AppHandle) {
    let state = app.state::<AppState>();
    if !platform_ok() || !opted_in(&state.data_dir) {
        return;
    }
    let _ = show_pill(app);
}

fn show_pill(app: &AppHandle) -> Result<()> {
    if !platform_ok() {
        return Err(Error::Other(
            "The assistant only runs on an Apple silicon Mac with macOS 27 or later.".into(),
        ));
    }
    if let Some(window) = app.get_webview_window(PILL) {
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(PILL_WIDTH, PILL_HEIGHT)));
        place_pill(&window);
        let _ = window.show();
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(app, PILL, WebviewUrl::App("index.html".into()))
        .title("TwanAgent")
        .inner_size(PILL_WIDTH, PILL_HEIGHT)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .resizable(false)
        .focused(false)
        .shadow(false)
        .build()
        .map_err(|err| Error::Other(format!("Could not open the assistant: {err}")))?;
    place_pill(&window);
    Ok(())
}

fn place_pill(window: &tauri::WebviewWindow) {
    let Ok(Some(monitor)) = window.primary_monitor() else {
        return;
    };
    let size = monitor.size();
    let scale = monitor.scale_factor();
    let width = PILL_WIDTH;
    let height = PILL_HEIGHT;
    let x = (size.width as f64 / scale - width) / 2.0;
    let y = size.height as f64 / scale - height - 64.0;
    let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x.max(12.0), y.max(12.0))));
}

fn app_name_ok(name: &str) -> bool {
    let name = name.trim();
    !name.is_empty()
        && name.len() <= 80
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == ' ' || ch == '-' || ch == '.')
        && !name.contains("  ")
}

#[cfg(target_os = "macos")]
fn install_mac_shortcut(app: AppHandle) {
    use global_hotkey::hotkey::{Code, HotKey, Modifiers};
    use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
    use std::time::Duration;

    let Ok(manager) = GlobalHotKeyManager::new() else {
        eprintln!("assistant shortcut was not installed");
        return;
    };
    let hotkey = HotKey::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::Space);
    if manager.register(hotkey).is_err() {
        eprintln!("assistant shortcut was not registered");
        return;
    }
    std::thread::spawn(move || {
        let _manager = manager;
        loop {
            if let Ok(event) = GlobalHotKeyEvent::receiver().try_recv() {
                if event.state == HotKeyState::Pressed && event.id == hotkey.id() {
                    show_if_enabled(&app);
                }
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    });
}

#[tauri::command]
pub fn assistant_status(state: State<'_, AppState>) -> AssistantStatus {
    status_for(&state.data_dir)
}

#[tauri::command]
pub fn assistant_set_opt_in(state: State<'_, AppState>, enabled: bool) -> Result<AssistantStatus> {
    if enabled && !platform_ok() {
        return Err(Error::Other(
            "The assistant only runs on an Apple silicon Mac with macOS 27 or later.".into(),
        ));
    }
    write_setting(&state.data_dir, OPT_IN_KEY, if enabled { "1" } else { "0" })?;
    Ok(status_for(&state.data_dir))
}

#[tauri::command]
pub fn assistant_set_coding_model(state: State<'_, AppState>, model_id: String) -> Result<AssistantStatus> {
    let model_id = model_id.trim();
    if model_id.chars().any(|ch| ch.is_control()) || model_id.len() > 120 {
        return Err(Error::Other("That model id cannot be saved.".into()));
    }
    write_setting(&state.data_dir, CODING_MODEL_KEY, model_id)?;
    Ok(status_for(&state.data_dir))
}

#[tauri::command]
pub fn assistant_set_grant(state: State<'_, AppState>, app: String, grant: String) -> Result<AssistantStatus> {
    let app_name = app.trim();
    if !app_name_ok(app_name) && app_name != "This Mac" {
        return Err(Error::Other("That app name cannot be saved.".into()));
    }
    if grant != "always" && grant != "clear" {
        return Err(Error::Other("That permission cannot be saved.".into()));
    }
    let mut map = grants(&state.data_dir);
    if grant == "clear" {
        map.remove(app_name);
    } else {
        map.insert(app_name.to_string(), "always".into());
    }
    write_setting(&state.data_dir, GRANTS_KEY, &serde_json::to_string(&map)?)?;
    Ok(status_for(&state.data_dir))
}

#[tauri::command]
pub fn assistant_messages(state: State<'_, AppState>) -> Result<Vec<store::AssistantMessage>> {
    store::load_messages(&state.data_dir)
}

#[tauri::command]
pub fn assistant_append(
    state: State<'_, AppState>,
    id: String,
    role: String,
    text: String,
    at: u64,
) -> Result<Vec<store::AssistantMessage>> {
    store::append_message(
        &state.data_dir,
        store::AssistantMessage { id, role, text, at },
    )
}

#[tauri::command]
pub fn assistant_workspace(state: State<'_, AppState>) -> Result<String> {
    let folder = store::workspace_dir(&state.data_dir);
    let canon = state.allow_workspace_memory(&folder)?;
    Ok(canon.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn assistant_download(app: AppHandle, state: State<'_, AppState>) -> Result<()> {
    if !platform_ok() {
        return Err(Error::Other(
            "The assistant model only downloads on an Apple silicon Mac with macOS 27 or later.".into(),
        ));
    }
    if DOWNLOADING.swap(true, Ordering::Relaxed) {
        return Err(Error::Other("The assistant model is already downloading.".into()));
    }
    let data_dir = state.data_dir.clone();
    tauri::async_runtime::spawn(async move {
        let app_progress = app.clone();
        let result = model::download_model(&data_dir, |received, total| {
            let _ = app_progress.emit(
                EVENT,
                DownloadEvent {
                    received,
                    total,
                    done: false,
                    error: String::new(),
                },
            );
        })
        .await;
        DOWNLOADING.store(false, Ordering::Relaxed);
        let error = result.err().map(|err| err.to_string()).unwrap_or_default();
        let _ = app.emit(
            EVENT,
            DownloadEvent {
                received: model::MODEL_BYTES,
                total: model::MODEL_BYTES,
                done: true,
                error,
            },
        );
    });
    Ok(())
}

#[tauri::command]
pub fn assistant_show(app: AppHandle, state: State<'_, AppState>) -> Result<()> {
    if !opted_in(&state.data_dir) {
        return Err(Error::Other("Turn the assistant on in Settings first.".into()));
    }
    show_pill(&app)
}

#[tauri::command]
pub fn assistant_hide(app: AppHandle) {
    if let Some(window) = app.get_webview_window(PILL) {
        let _ = window.hide();
    }
}

#[tauri::command]
pub fn assistant_control(app: AppHandle, step: control::ControlStep) -> Result<String> {
    if !platform_ok() {
        return Err(Error::Other(
            "Computer control is only available on this Mac.".into(),
        ));
    }
    let window = app.get_webview_window(PILL);
    if let Some(window) = &window {
        let _ = window.hide();
    }
    std::thread::sleep(std::time::Duration::from_millis(160));
    let result = control::perform(&step);
    if let Some(window) = window {
        let _ = window.show();
    }
    result
}

#[tauri::command]
pub fn assistant_open_app(name: String) -> Result<()> {
    let name = name.trim();
    if !app_name_ok(name) {
        return Err(Error::Other("That app name cannot be opened.".into()));
    }
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open").arg("-a").arg(name).status()?;
        if status.success() {
            return Ok(());
        }
        return Err(Error::Other(format!("Could not open {name}.")));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = name;
        Err(Error::Other("Opening an app is only available on macOS.".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::app_name_ok;

    #[test]
    fn click_scoring_prefers_the_named_button() {
        assert!(super::control::click_score("Save", "AXButton", "save") > super::control::click_score("Save As", "AXButton", "save"));
        assert_eq!(super::control::click_score("", "AXButton", "save"), 0);
        assert!(super::control::click_score("Save", "AXButton", "save") > super::control::click_score("Save", "AXStaticText", "save"));
    }

    #[test]
    fn app_names_stay_plain() {
        assert!(app_name_ok("Safari"));
        assert!(app_name_ok("Visual Studio Code"));
        assert!(!app_name_ok("../Safari"));
        assert!(!app_name_ok(""));
        assert!(!app_name_ok("App/Name"));
    }
}
