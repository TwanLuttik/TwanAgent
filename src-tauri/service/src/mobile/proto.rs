//! Wire types and the closed set of methods a phone may call.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: String,
    pub message: String,
}

pub type RpcResult<T> = Result<T, RpcError>;

impl RpcError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
    pub fn forbidden(m: &str) -> Self { Self::new("forbidden", m) }
    pub fn not_found(m: &str) -> Self { Self::new("not_found", m) }
    pub fn invalid(m: &str) -> Self { Self::new("invalid", m) }
    pub fn conflict(m: &str) -> Self { Self::new("conflict", m) }
    pub fn unavailable(m: &str) -> Self { Self::new("unavailable", m) }
    pub fn internal() -> Self { Self::new("internal", "Something went wrong on this host.") }
}

impl From<crate::Error> for RpcError {
    /// Engine errors can name paths, so they stay on the host.
    fn from(err: crate::Error) -> Self {
        match err {
            crate::Error::NotFound(_) => Self::not_found("Not found."),
            other => {
                eprintln!("mobile gateway: {other}");
                Self::internal()
            }
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Host {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub endpoints: Vec<String>,
    pub relay: bool,
    /// The host key a phone pins for this host.
    pub key: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Captain {
    pub id: String,
    pub name: String,
    pub project: String,
    pub avatar: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_id: Option<String>,
    pub seed: i64,
    pub status: String,
    pub status_text: String,
    pub preview: String,
    pub updated_at: i64,
    pub unread: bool,
    pub approvals: usize,
    pub members_active: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub news: Option<News>,
}

/// What a phone may notify about. `id` is empty when there is nothing yet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct News {
    pub id: String,
    /// `reply`, `finished`, `findings`, or `error`.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub kind: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub text: String,
    #[serde(skip_serializing_if = "is_zero")]
    pub at: i64,
    /// Already read somewhere.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub seen: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<Ask>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub muted: bool,
    /// Queued work will carry on by itself.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
}

/// The newest thing waiting for the user.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Ask {
    pub id: String,
    /// `question`, `approval`, or `desktop`.
    pub kind: String,
    pub text: String,
}

fn is_zero(n: &i64) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    pub label: String,
    pub status: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Card {
    pub kind: String,
    pub title: String,
    pub data: Value,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub role: String,
    pub author: String,
    pub text: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<Tool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<Card>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggestions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<Image>,
    /// How the desktop captain chat draws this item. `kind` names the shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed: Option<Value>,
    /// Markdown files this message refers to that `captain.doc` serves.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub docs: Vec<Doc>,
}

/// A markdown file a phone may read. `id` is opaque and only resolves inside its conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Doc {
    pub id: String,
    /// The reference exactly as the text around it shows it.
    #[serde(rename = "ref")]
    pub reference: String,
    pub name: String,
    /// Relative to the project. Empty for attachments and scratch files.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub member_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocData {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub path: String,
    pub text: String,
    /// Size on disk.
    pub bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub docs: Vec<Doc>,
}

/// A picture in a transcript. `id` is opaque and only resolves inside its captain.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Image {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// The member whose transcript holds it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub member_id: String,
    /// Address of a page screenshot.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    /// An attached file that isn't a picture. It can't be fetched as one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub file: bool,
    /// The document an attached markdown file opens.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub doc_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageData {
    pub mime: String,
    /// Standard base64, ready for a data URL.
    pub data: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Live {
    pub running: bool,
    pub status: String,
    pub text: String,
    pub tools: Vec<Tool>,
    /// The desktop captain chat's status line.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub activity: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Member {
    pub id: String,
    pub name: String,
    pub role: String,
    pub status: String,
    pub goal: String,
    pub activity: String,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Step {
    pub text: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    pub title: String,
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Approval {
    pub id: String,
    pub who: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_id: Option<String>,
    pub title: String,
    pub detail: String,
    pub at: i64,
    /// `detail` isn't the whole action, so the phone may only deny it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub desktop_only: bool,
}

pub(crate) fn review_on_desktop() -> RpcError {
    RpcError::forbidden("This can't be shown in full on your phone. Review it on your desktop.")
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChoiceOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub id: String,
    pub question: String,
    pub options: Vec<ChoiceOption>,
    pub multiple: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<String>,
}

/// The model one captain runs on. Empty `model` means none was chosen yet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSettings {
    pub model: String,
    pub effort: String,
    pub context_window: Option<u64>,
    #[serde(default)]
    pub provider: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Effort {
    pub id: String,
    pub label: String,
}

/// One model a captain may be given. Only what the picker draws.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelOption {
    pub id: String,
    pub name: String,
    pub efforts: Vec<Effort>,
    /// The level used when the one carried over isn't offered.
    pub default_effort: String,
    pub context_window: Option<u64>,
    /// Sizes to pick from. Empty when there is only one.
    pub context_windows: Vec<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelGroup {
    pub id: String,
    pub label: String,
    /// False when this host can't run the provider's models.
    pub available: bool,
    pub models: Vec<ModelOption>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Models {
    pub groups: Vec<ModelGroup>,
    pub current: ModelSettings,
}

/// Everything about one captain, with its whole mapped transcript. The gateway
/// cuts snapshots and deltas from this.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct View {
    pub captain: Captain,
    pub messages: Vec<Message>,
    pub live: Live,
    pub members: Vec<Member>,
    pub plan: Option<Plan>,
    pub approvals: Vec<Approval>,
    pub choice: Option<Choice>,
    /// Absent on hosts that can't change the model from a phone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelSettings>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MemberView {
    pub member: Member,
    pub messages: Vec<Message>,
    pub live: Live,
}

pub const MAX_TEXT: usize = 20_000;

/// What a backend is asked. There is no way to express anything else.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Call {
    Captains,
    View { captain_id: String },
    Live { captain_id: String },
    Send { captain_id: String, text: String },
    Stop { captain_id: String, member_id: Option<String> },
    Approve { captain_id: String, approval_id: String, allow: bool },
    Choose { captain_id: String, choice_id: String, text: String },
    Seen { captain_id: String },
    Member { captain_id: String, member_id: String },
    Image { captain_id: String, image_id: String, member_id: Option<String>, full: bool },
    Doc { captain_id: String, doc_id: String, member_id: Option<String> },
    Models { captain_id: String },
    SetModel { captain_id: String, model: String, effort: Option<String>, context_window: Option<u64> },
    Settings { ask: super::settings::Ask },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "body", rename_all = "snake_case")]
pub enum Reply {
    Captains(Vec<Captain>),
    View(Box<View>),
    Live(Live),
    Sent { queued: bool },
    Done,
    Member(Box<MemberView>),
    Image(ImageData),
    Doc(Box<DocData>),
    Models(Box<Models>),
    Model(ModelSettings),
    Settings(Box<super::settings::Answer>),
}

/// One host's captains. Calls block and run off the async threads.
/// Every implementation resolves ids to captain conversations and checks that
/// members and approvals belong to that captain.
pub trait Backend: Send + Sync + 'static {
    fn call(&self, call: Call) -> RpcResult<Reply>;

    /// `Call::Send` that runs once per `key`, across restarts where the backend can.
    fn send(&self, captain_id: String, text: String, key: &str) -> RpcResult<Reply> {
        let _ = key;
        self.call(Call::Send { captain_id, text })
    }

    /// Changes whenever something worth re-reading may have happened.
    /// `None` means the backend can't tell, so it is polled.
    fn revision(&self) -> Option<u64> {
        None
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Empty {}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Target {
    pub captain_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Open {
    pub captain_id: String,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct History {
    pub captain_id: String,
    pub before: String,
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SendText {
    pub captain_id: String,
    pub text: String,
    pub client_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Stop {
    pub captain_id: String,
    pub member_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Approve {
    pub captain_id: String,
    pub approval_id: String,
    pub allow: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Choose {
    pub captain_id: String,
    pub choice_id: String,
    pub answers: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OpenMember {
    pub captain_id: String,
    pub member_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GetImage {
    pub captain_id: String,
    pub image_id: String,
    pub member_id: Option<String>,
    pub size: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GetDoc {
    pub captain_id: String,
    pub doc_id: String,
    pub member_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SetModel {
    pub captain_id: String,
    pub model: String,
    pub effort: Option<String>,
    pub context_window: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UsageAccounts {
    pub refresh: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UsageHistory {
    pub refresh: Option<bool>,
    pub utc_offset_minutes: Option<i64>,
}

pub(crate) fn is_usage(name: &str) -> bool {
    matches!(name, "usage.accounts" | "usage.history")
}

/// The allowlist. A method missing here is refused.
#[derive(Debug)]
pub(crate) enum Method {
    Ping,
    Hosts,
    Leave,
    Captains,
    Open(Open),
    History(History),
    Close(Target),
    Send(SendText),
    Stop(Stop),
    Approve(Approve),
    Choose(Choose),
    Seen(Target),
    Member(OpenMember),
    Image(GetImage),
    Doc(GetDoc),
    Models(Target),
    SetModel(SetModel),
    UsageAccounts(UsageAccounts),
    UsageHistory(UsageHistory),
    Settings(Box<super::settings::Ask>),
}

pub(crate) fn params<T: serde::de::DeserializeOwned>(value: Value) -> RpcResult<T> {
    let value = if value.is_null() { Value::Object(Default::default()) } else { value };
    if !value.is_object() {
        return Err(RpcError::invalid("params must be an object."));
    }
    serde_json::from_value(value).map_err(|_| RpcError::invalid("Unexpected or missing parameters."))
}

pub(crate) fn id_ok(id: &str) -> RpcResult<()> {
    if id.trim().is_empty() || id.len() > 256 || id != id.trim() {
        return Err(RpcError::invalid("Invalid id."));
    }
    Ok(())
}

pub(crate) fn text_ok(text: &str) -> RpcResult<String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(RpcError::invalid("The message is empty."));
    }
    if text.chars().count() > MAX_TEXT {
        return Err(RpcError::invalid("The message is too long."));
    }
    Ok(text.to_string())
}

impl Method {
    pub fn parse(name: &str, p: Value) -> RpcResult<Self> {
        let empty = |p: Value, m: Method| params::<Empty>(p).map(|_| m);
        let method = match name {
            "ping" => empty(p, Method::Ping)?,
            "hosts.list" => empty(p, Method::Hosts)?,
            "device.leave" => empty(p, Method::Leave)?,
            "captains.list" => empty(p, Method::Captains)?,
            "captain.open" => Method::Open(params(p)?),
            "captain.history" => Method::History(params(p)?),
            "captain.close" => Method::Close(params(p)?),
            "captain.send" => Method::Send(params(p)?),
            "captain.stop" => Method::Stop(params(p)?),
            "captain.approve" => Method::Approve(params(p)?),
            "captain.choose" => Method::Choose(params(p)?),
            "captain.seen" => Method::Seen(params(p)?),
            "member.open" => Method::Member(params(p)?),
            "captain.image" => Method::Image(params(p)?),
            "captain.doc" => Method::Doc(params(p)?),
            "captain.models" => Method::Models(params(p)?),
            "captain.set_model" => Method::SetModel(params(p)?),
            "usage.accounts" => Method::UsageAccounts(params(p)?),
            "usage.history" => Method::UsageHistory(params(p)?),
            _ if super::settings::Ask::knows(name) => Method::Settings(Box::new(super::settings::Ask::parse(name, p)?)),
            _ => return Err(RpcError::forbidden("This method is not available on mobile.")),
        };
        match &method {
            Method::Ping | Method::Hosts | Method::Leave | Method::Captains | Method::UsageAccounts(_) | Method::Settings(_) => {}
            Method::UsageHistory(h) => {
                if h.utc_offset_minutes.is_some_and(|m| !(-840..=840).contains(&m)) {
                    return Err(RpcError::invalid("utc_offset_minutes must be between -840 and 840."));
                }
            }
            Method::Open(o) => {
                id_ok(&o.captain_id)?;
                if o.cursor.as_ref().is_some_and(|c| c.len() > 16_384) {
                    return Err(RpcError::invalid("Invalid cursor."));
                }
            }
            Method::History(h) => {
                id_ok(&h.captain_id)?;
                id_ok(&h.before)?;
            }
            Method::Close(t) | Method::Seen(t) | Method::Models(t) => id_ok(&t.captain_id)?,
            Method::Send(s) => {
                id_ok(&s.captain_id)?;
                text_ok(&s.text)?;
                if s.client_id.is_empty() || s.client_id.len() > 128 {
                    return Err(RpcError::invalid("Invalid client_id."));
                }
            }
            Method::Stop(s) => {
                id_ok(&s.captain_id)?;
                if let Some(m) = &s.member_id {
                    id_ok(m)?;
                }
            }
            Method::Approve(a) => {
                id_ok(&a.captain_id)?;
                id_ok(&a.approval_id)?;
            }
            Method::Choose(c) => {
                id_ok(&c.captain_id)?;
                id_ok(&c.choice_id)?;
                if c.answers.is_empty() || c.answers.len() > 20 {
                    return Err(RpcError::invalid("Give at least one answer."));
                }
                text_ok(&c.answers.join("\n"))?;
            }
            Method::Member(m) => {
                id_ok(&m.captain_id)?;
                id_ok(&m.member_id)?;
            }
            Method::SetModel(m) => {
                id_ok(&m.captain_id)?;
                id_ok(&m.model)?;
                if let Some(e) = &m.effort {
                    id_ok(e)?;
                }
                if m.context_window == Some(0) {
                    return Err(RpcError::invalid("Invalid context size."));
                }
            }
            Method::Doc(d) => {
                id_ok(&d.captain_id)?;
                id_ok(&d.doc_id)?;
                if let Some(m) = &d.member_id {
                    id_ok(m)?;
                }
            }
            Method::Image(i) => {
                id_ok(&i.captain_id)?;
                id_ok(&i.image_id)?;
                if let Some(m) = &i.member_id {
                    id_ok(m)?;
                }
                if !matches!(i.size.as_deref(), None | Some("thumb" | "full")) {
                    return Err(RpcError::invalid("Invalid size."));
                }
            }
        }
        Ok(method)
    }

    pub fn routable(&self) -> bool {
        !matches!(self, Method::Ping | Method::Hosts | Method::Leave | Method::UsageAccounts(_) | Method::UsageHistory(_))
    }
}

/// The text an answer sends, after checking it fits the open question.
pub(crate) fn answer_text(choice: Option<&Choice>, id: &str, answers: &[String]) -> RpcResult<String> {
    let choice = choice.filter(|c| c.id == id).ok_or_else(|| RpcError::conflict("This question was already answered."))?;
    let picked: Vec<&str> = answers.iter().map(|a| a.trim()).filter(|a| !a.is_empty()).collect();
    if picked.len() > 1 && !choice.multiple {
        return Err(RpcError::invalid("Pick one answer."));
    }
    text_ok(&picked.join("\n"))
}
