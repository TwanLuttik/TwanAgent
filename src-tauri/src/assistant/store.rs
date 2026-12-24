use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

const CAP: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AssistantMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    pub at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SessionFile {
    messages: Vec<AssistantMessage>,
}

pub fn session_path(data_dir: &Path) -> PathBuf {
    data_dir.join("assistant").join("session.json")
}

pub fn workspace_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("assistant").join("workspace")
}

pub fn load_messages(data_dir: &Path) -> Result<Vec<AssistantMessage>> {
    let path = session_path(data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Ok(Vec::new());
    };
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let session: SessionFile = serde_json::from_str(&raw)?;
    Ok(session.messages)
}

pub fn append_message(data_dir: &Path, message: AssistantMessage) -> Result<Vec<AssistantMessage>> {
    let text = message.text.trim();
    if text.is_empty() {
        return load_messages(data_dir);
    }
    if message.role != "user" && message.role != "assistant" {
        return Err(Error::Other("assistant message role is invalid".into()));
    }
    let mut messages = load_messages(data_dir)?;
    messages.push(AssistantMessage {
        id: message.id,
        role: message.role,
        text: text.to_string(),
        at: message.at,
    });
    if messages.len() > CAP {
        messages = messages.split_off(messages.len() - CAP);
    }
    save_messages(data_dir, &messages)?;
    Ok(messages)
}

fn save_messages(data_dir: &Path, messages: &[AssistantMessage]) -> Result<()> {
    let path = session_path(data_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_vec_pretty(&SessionFile {
        messages: messages.to_vec(),
    })?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, body)?;
    fs::rename(tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_round_trip_and_drop_the_oldest() {
        let dir = tempfile::tempdir().unwrap();
        let saved = append_message(
            dir.path(),
            AssistantMessage {
                id: "1".into(),
                role: "user".into(),
                text: " open Safari ".into(),
                at: 1,
            },
        )
        .unwrap();
        assert_eq!(saved[0].text, "open Safari");
        for index in 0..CAP {
            append_message(
                dir.path(),
                AssistantMessage {
                    id: format!("m{index}"),
                    role: "assistant".into(),
                    text: "ok".into(),
                    at: index as u64,
                },
            )
            .unwrap();
        }
        let loaded = load_messages(dir.path()).unwrap();
        assert_eq!(loaded.len(), CAP);
        assert_eq!(loaded[0].id, "m0");
        assert!(append_message(
            dir.path(),
            AssistantMessage {
                id: "bad".into(),
                role: "system".into(),
                text: "no".into(),
                at: 1,
            },
        )
        .is_err());
    }
}
