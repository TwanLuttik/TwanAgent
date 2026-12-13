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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "default_conversation_kind")]
    pub kind: String,
    #[serde(default)]
    pub messages: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<DevChatUsage>,
    /// CLI-style compaction: one summary covering messages before `through`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<DevCompaction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub journey_id: Option<String>,
    #[serde(default)]
    pub sort_order: i64,
    /// Thinking level chosen for this chat. Empty means the app default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Model chosen for this chat. Empty means the app default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Providers that have replied, oldest first, one model id per provider.
    /// Empty means no reply stored a model, so the sidebar shows the composer model alone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models_used: Vec<String>,
    /// Context size chosen for this chat. Empty means the app default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Permission mode chosen for this chat. Empty means the app default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
    /// Hidden from the normal sidebar until the project archive is opened.
    #[serde(default)]
    pub archived: bool,
    /// Persona text for a bot. Empty on a normal chat.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instructions: String,
    /// Bot that owns this background task. Empty on a normal chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

pub(crate) fn default_conversation_kind() -> String {
    "chat".into()
}

/// JSON text stored in `models_used`. Empty becomes NULL so a save can leave the old list alone.
pub(crate) fn models_used_to_db(models: &[String]) -> Option<String> {
    let cleaned: Vec<&str> = models
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        serde_json::to_string(&cleaned).ok()
    }
}

/// A missing or broken column is no history, not a failed read.
pub(crate) fn models_used_from_db(raw: Option<String>) -> Vec<String> {
    let Some(text) = raw.filter(|value| !value.trim().is_empty()) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&text)
        .unwrap_or_default()
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "default_conversation_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub journey_id: Option<String>,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Providers that have replied, oldest first, one model id per provider.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models_used: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<String>,
    #[serde(default)]
    pub archived: bool,
    /// One flattened line from the latest user or assistant message. Empty when the chat has none.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub preview: String,
    /// Persona text for a bot. Empty on a normal chat.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instructions: String,
    /// Bot that owns this background task. Empty on a normal chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Journey {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub sort_order: i64,
    pub collapsed: bool,
    #[serde(default)]
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SidebarItem {
    pub kind: String,
    pub id: String,
}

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DevCompaction {
    pub summary: String,
    pub through: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DevChatUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    /// Claude and MiniMax cache reads and writes. Already inside `prompt_tokens`.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub cache_read_tokens: u64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub cache_creation_tokens: u64,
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
