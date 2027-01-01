//! A screenshot to draw on while dictating.

use crate::error::{Error, Result};

/// Lets the user pick a region of the screen. `None` when they press Escape.
#[cfg(target_os = "macos")]
pub(super) fn screenshot() -> Result<Option<String>> {
    use base64::Engine;
    let path = std::env::temp_dir().join(format!("twanagent-shot-{}.png", uuid::Uuid::new_v4()));
    let status = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-i", "-x", "-t", "png"])
        .arg(&path)
        .status()
        .map_err(|err| Error::Other(format!("Could not take a screenshot: {err}")))?;
    let bytes = std::fs::read(&path).ok();
    let _ = std::fs::remove_file(&path);
    match bytes {
        Some(bytes) if status.success() && !bytes.is_empty() => Ok(Some(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))),
        _ => Ok(None),
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn screenshot() -> Result<Option<String>> {
    Err(Error::Other("Screenshots are only available on macOS.".into()))
}
