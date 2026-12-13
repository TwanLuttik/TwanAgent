use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::keys::ProviderKeys;
use crate::store::{Conversation, ConversationSummary};
use crate::turn::TurnRequest;

pub const PROTOCOL_VERSION: u32 = 1;

/// The same number, written into the binary so a status check can read it without starting the program.
pub const PROTOCOL_MARK: &str = "protocol-version 1\0";

/// Frames the GUI sends. A turn is a prompt. Tool calls are not a frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientFrame {
    Hello {
        version: u32,
    },
    ListConversations,
    GetConversation {
        id: String,
    },
    /// Frames written since `cursor` for a turn that is still running.
    Follow {
        id: String,
        cursor: u64,
    },
    SaveConversation(Conversation),
    DeleteConversation {
        id: String,
    },
    ReorderConversations {
        ids: Vec<String>,
    },
    SetArchived {
        id: String,
        archived: bool,
    },
    SubmitPrompt(TurnRequest),
    /// The user's answer to a shell prompt the server is waiting on.
    ShellAnswer {
        id: String,
        allow: bool,
    },
    /// Stop the turn for this conversation. A command it started is killed.
    CancelTurn {
        id: String,
    },
    CopyKeys(ProviderKeys),
    RemoveKeys,
    /// Usage rows written after `since_id`. Zero reads the whole log.
    UsageSince {
        since_id: i64,
    },
    /// Bots stored on this machine. Not a project store call.
    ListBots,
    /// Copies that are not the home yet. A list uses these only to finish a move that stopped.
    ListPlacing,
    GetBot {
        id: String,
    },
    SaveBot(crate::bots::BotRecord),
    DeleteBot {
        id: String,
        /// Task ids already removed on another machine. This machine deletes the rest.
        #[serde(default)]
        cleared: Vec<String>,
    },
    /// A bot turn. The catalog is the projects this bot may start work in.
    SubmitBotPrompt {
        id: String,
        prompt: String,
        #[serde(default)]
        model: String,
        #[serde(default)]
        effort: String,
        #[serde(default)]
        permission: String,
        #[serde(default)]
        context_window: Option<u64>,
        #[serde(default)]
        catalog: Vec<crate::bots::CatalogProject>,
    },
    /// One file inside `bots/<id>/`. `bytes` is base64. `..` and an absolute path are refused.
    PutBotFile {
        id: String,
        path: String,
        bytes: String,
    },
    ListBotFiles {
        id: String,
    },
    /// One notes file. `..` and an absolute path are refused. Bytes come back base64.
    GetBotFile {
        id: String,
        path: String,
    },
    /// Remove the record and the notes only. Task conversations stay where they are.
    DeleteBotHome {
        id: String,
    },
    /// The desktop finished starting a task the bot asked for.
    StartTaskResult {
        id: String,
        /// The nonce from `StartTask`. A late result for an older wait is ignored.
        #[serde(default)]
        nonce: u64,
        ok: bool,
        #[serde(default)]
        conversation_id: String,
        #[serde(default)]
        title: String,
        #[serde(default)]
        error: String,
    },
    /// Stored CPU, memory, and disk. Not a project call. The resident process writes the rows.
    HostStats,
    /// A task finished. Append the hidden note and run one bot turn when the bot is idle.
    AppendBotStatus {
        id: String,
        task_id: String,
        status: String,
        #[serde(default)]
        catalog: Vec<crate::bots::CatalogProject>,
    },
}

/// Frames the server sends. `status` is display text. The tool already ran on the server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    Hello {
        version: u32,
    },
    Conversations {
        rows: Vec<ConversationSummary>,
    },
    Conversation(Conversation),
    /// `active` is true while the turn has not written done or error.
    Live {
        cursor: u64,
        active: bool,
        frames: Vec<crate::live::LiveFrame>,
    },
    Ok,
    Status {
        text: String,
    },
    Delta {
        text: String,
    },
    Done {
        conversation: Conversation,
    },
    Keys {
        present: bool,
    },
    /// Ask mode is waiting. The command has not run.
    ShellApproval {
        conversation_id: String,
        command: String,
        description: String,
    },
    Error {
        message: String,
    },
    Usage {
        rows: Vec<crate::usage_log::UsageRow>,
    },
    Bots {
        rows: Vec<crate::bots::BotSummary>,
    },
    Bot(crate::bots::BotRecord),
    BotFiles {
        files: Vec<crate::bots::BotFile>,
    },
    /// `bytes` is base64. The path is the one the desktop asked to read.
    BotFileBytes {
        path: String,
        bytes: String,
    },
    /// The bot is waiting. The project is not on this machine.
    StartTask {
        bot_id: String,
        /// Echoed on `StartTaskResult`. A mismatch is not this wait.
        #[serde(default)]
        nonce: u64,
        title: String,
        prompt: String,
        project: String,
    },
    /// The latest sample, plus a thinned day of history. Empty until the server has recorded one.
    HostStats {
        latest: Option<crate::host::HostSample>,
        history: Vec<crate::host::HostSample>,
    },
    /// A task was created on this machine.
    TaskStarted {
        bot_id: String,
        conversation_id: String,
        title: String,
        project: String,
    },
}

pub fn encode_frame<T: Serialize>(frame: &T) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(frame)?;
    if body.len() > u32::MAX as usize {
        return Err(Error::Other("frame is too large".into()));
    }
    let mut out = (body.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&body);
    Ok(out)
}

pub fn decode_frame<T: for<'de> Deserialize<'de>>(bytes: &[u8]) -> Result<(T, usize)> {
    if bytes.len() < 4 {
        return Err(Error::Other("frame header is short".into()));
    }
    let len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if bytes.len() < 4 + len {
        return Err(Error::Other("frame body is short".into()));
    }
    Ok((serde_json::from_slice(&bytes[4..4 + len])?, 4 + len))
}

pub fn version_ok(version: u32) -> Result<()> {
    if version == PROTOCOL_VERSION {
        Ok(())
    } else {
        Err(Error::Other(format!(
            "TwanAgent server speaks protocol {PROTOCOL_VERSION}, not {version}"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_frame_roundtrips_without_a_tool_call() {
        let frame = ClientFrame::SubmitPrompt(TurnRequest {
            conversation_id: "c1".into(),
            prompt: "read the note".into(),
            model: "grok-4".into(),
            effort: "low".into(),
            permission: "ask".into(),
            project: String::new(),
            context_window: None,
            service_tier: String::new(),
            models_used: Vec::new(),
            already_prompted: false,
        });
        let bytes = encode_frame(&frame).unwrap();
        let (decoded, used): (ClientFrame, usize) = decode_frame(&bytes).unwrap();
        assert_eq!(used, bytes.len());
        assert_eq!(decoded, frame);
        let text = String::from_utf8(bytes[4..].to_vec()).unwrap();
        assert!(!text.contains("read_file"));
        assert!(text.contains("read the note"));
        assert_eq!(PROTOCOL_VERSION, 1);
    }

    #[test]
    fn a_bot_frame_roundtrips_without_a_new_protocol_version() {
        let frame = ClientFrame::ListBots;
        let bytes = encode_frame(&frame).unwrap();
        let (decoded, _): (ClientFrame, _) = decode_frame(&bytes).unwrap();
        assert_eq!(decoded, frame);
        assert_eq!(PROTOCOL_VERSION, 1);
        let server = ServerFrame::StartTask {
            bot_id: "bot-1".into(),
            nonce: 4,
            title: "Fix".into(),
            prompt: "do it".into(),
            project: "/work/app".into(),
        };
        let bytes = encode_frame(&server).unwrap();
        let (decoded, _): (ServerFrame, _) = decode_frame(&bytes).unwrap();
        assert_eq!(decoded, server);
    }

    #[test]
    fn a_host_stats_frame_roundtrips_without_a_new_protocol_version() {
        let frame = ClientFrame::HostStats;
        let bytes = encode_frame(&frame).unwrap();
        let (decoded, _): (ClientFrame, _) = decode_frame(&bytes).unwrap();
        assert_eq!(decoded, frame);
        assert_eq!(PROTOCOL_VERSION, 1);
        let server = ServerFrame::HostStats {
            latest: Some(crate::host::HostSample {
                at: 10,
                cpu_pct: 12,
                mem_used: 4,
                mem_total: 16,
                disk_used: 8,
                disk_total: 32,
            }),
            history: Vec::new(),
        };
        let bytes = encode_frame(&server).unwrap();
        let (decoded, _): (ServerFrame, _) = decode_frame(&bytes).unwrap();
        assert_eq!(decoded, server);
    }

    #[test]
    fn a_version_mismatch_is_not_a_turn() {
        assert!(version_ok(99).unwrap_err().to_string().contains("protocol"));
    }
}
