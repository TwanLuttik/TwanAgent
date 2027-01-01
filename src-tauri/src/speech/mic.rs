//! Whether macOS lets this build open the microphone.

#[derive(Debug, Clone, serde::Serialize)]
pub struct MicrophoneInfo {
    pub ready: bool,
    pub exe: String,
    pub reason: String,
}

#[tauri::command(rename_all = "snake_case")]
pub fn microphone_info() -> MicrophoneInfo {
    let exe = std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_default();
    let ready = microphone_usage_declared();
    let reason = if ready {
        "NSMicrophoneUsageDescription is present.".into()
    } else {
        "NSMicrophoneUsageDescription is missing. macOS aborts microphone access.".into()
    };
    let info = MicrophoneInfo { ready, exe, reason };
    if !info.ready {
        log_microphone(&info);
    }
    info
}

fn log_microphone(info: &MicrophoneInfo) {
    if let Some(dir) = app_log_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let line = format!(
            "{} ready={} exe={} {}\n",
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            info.ready,
            info.exe,
            info.reason
        );
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("crash.log"))
            .and_then(|mut file| {
                use std::io::Write;
                file.write_all(line.as_bytes())
            });
    }
}

fn app_log_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME")?;
    let base = std::path::PathBuf::from(home).join("Library/Logs/TwanAgent");
    Some(base)
}

#[tauri::command(rename_all = "snake_case")]
pub fn microphone_ready() -> bool {
    microphone_info().ready
}

fn microphone_usage_declared() -> bool {
    // Only macOS needs the declaration.
    if !cfg!(target_os = "macos") {
        return true;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    if let Some(info) = bundle_info_plist(&exe) {
        if let Ok(text) = std::fs::read_to_string(info) {
            return text.contains("NSMicrophoneUsageDescription");
        }
    }
    embedded_plist_has_microphone(&exe)
}

fn bundle_info_plist(exe: &std::path::Path) -> Option<std::path::PathBuf> {
    let mut info = exe.to_path_buf();
    if !info.components().any(|part| part.as_os_str() == "Contents") {
        return None;
    }
    while info.file_name().is_some_and(|name| name != "Contents") {
        if !info.pop() {
            return None;
        }
    }
    info.push("Info.plist");
    Some(info)
}

pub(super) fn embedded_plist_has_microphone(path: &std::path::Path) -> bool {
    let Ok(data) = std::fs::read(path) else {
        return false;
    };
    if data.len() < 32 || u32::from_le_bytes(data[0..4].try_into().unwrap_or([0; 4])) != 0xFEEDFACF
    {
        return false;
    }
    let ncmds = u32::from_le_bytes(data[16..20].try_into().unwrap_or([0; 4])) as usize;
    let mut offset = 32usize;
    for _ in 0..ncmds {
        if offset + 8 > data.len() {
            return false;
        }
        let cmd = u32::from_le_bytes(data[offset..offset + 4].try_into().unwrap());
        let cmdsize = u32::from_le_bytes(data[offset + 4..offset + 8].try_into().unwrap()) as usize;
        if cmd == 0x19 && data.get(offset + 8..offset + 14) == Some(b"__TEXT") {
            let nsects =
                u32::from_le_bytes(data[offset + 64..offset + 68].try_into().unwrap_or([0; 4]))
                    as usize;
            let mut sect = offset + 72;
            for _ in 0..nsects {
                let name = data.get(sect..sect + 16).unwrap_or_default();
                if name.starts_with(b"__info_plist") {
                    let size =
                        u64::from_le_bytes(data[sect + 40..sect + 48].try_into().unwrap_or([0; 8]))
                            as usize;
                    let fileoff =
                        u32::from_le_bytes(data[sect + 48..sect + 52].try_into().unwrap_or([0; 4]))
                            as usize;
                    let blob = data.get(fileoff..fileoff + size).unwrap_or_default();
                    return blob
                        .windows(b"NSMicrophoneUsageDescription".len())
                        .any(|w| w == b"NSMicrophoneUsageDescription");
                }
                sect += 80;
            }
        }
        offset += cmdsize;
    }
    false
}
