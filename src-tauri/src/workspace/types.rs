use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeSnapshot {
    pub signature: String,
    pub dirs: Vec<String>,
    /// Workspace-relative file paths from the same walk. Omitted by older snapshots.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
    /// The client already has this signature. The file list was not walked again.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unchanged: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DevEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub size: Option<u64>,
    /// File mtime in milliseconds. Absent for folders. The sidebar uses it so a
    /// replaced icon is not served from the webview cache.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FilePreview {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitChange {
    pub path: String,
    /// Source path of a rename or copy. Empty for every other status.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original: Option<String>,
    pub status: String,
    pub staged: bool,
    /// True when the worktree side still differs from the index.
    #[serde(default)]
    pub unstaged: bool,
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitBranches {
    pub current: Option<String>,
    pub branches: Vec<String>,
    /// False when the folder is not a git repository. An empty repo still has a branch.
    #[serde(default = "git_repo_present")]
    pub repo: bool,
}

fn git_repo_present() -> bool {
    true
}

pub use twanagent_service::store::ChatUsage as DevChatUsage;
pub use twanagent_service::store::Compaction as DevCompaction;
pub(crate) use twanagent_service::store::{models_used_from_db, models_used_to_db};
pub use twanagent_service::store::{Conversation, ConversationSummary, Journey, SidebarItem};

#[cfg(test)]
pub(crate) use twanagent_service::store::default_conversation_kind;

/// One project as the sidebar paints it on launch. `remote` is the cloud flag on the index row.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SidebarProject {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub remote: bool,
    pub conversations: Vec<ConversationSummary>,
    pub journeys: Vec<Journey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyStatus {
    pub saved: bool,
    pub env: bool,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DevChatEvent {
    pub stream_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<DevToolCall>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<DevChatUsage>,
    /// Signed Claude thinking blocks for the next request. Not used by Grok.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Vec<crate::model_providers::ThinkingBlock>>,
    /// OpenAI reasoning items with encrypted_content. Replay them unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_items: Option<Vec<serde_json::Value>>,
    /// Claude's reply in the order it arrived. Saved on the message and replayed as is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_blocks: Option<Vec<serde_json::Value>>,
    /// The conversation the paired server saved. Absent for a local model stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<serde_json::Value>,
    /// Which turn produced this frame. Zero for a local stream. A new prompt
    /// ignores frames from the turn that was already painting.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub epoch: u64,
}

/// One chunk of a shell command the agent is running now.
#[derive(Debug, Clone, Serialize)]
pub struct DevCommandEvent {
    pub stream_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

/// One raw text frame from the cloud live socket, before it is turned into a chat event.
#[derive(Debug, Clone, Serialize)]
pub struct DevLiveSocketEvent {
    pub stream_id: String,
    pub conversation_id: String,
    pub port: u16,
    pub direction: String,
    pub text: String,
}

/// One website found while a web search is still running.
#[derive(Debug, Clone, Serialize)]
pub struct DevWebSearchEvent {
    pub stream_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DevToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}
