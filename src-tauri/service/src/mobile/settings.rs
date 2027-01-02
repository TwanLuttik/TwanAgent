//! Creating captains and editing their settings from a phone. Every request is
//! checked here and rebuilt from known fields before it reaches the runtime.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};

use super::clean::{base_name, Cleaner, Editable};
use super::map;
use super::models::{self, Catalog, Start};
use super::proto::{id_ok, params, Captain, Empty, ModelGroup, RpcError, RpcResult, Target};
use crate::captain_db as db;
use crate::captain_macros as macros;
use crate::captain_routines::{self as routines, Trigger};
use crate::captain_runtime::ModelChoice;

const NAME: usize = 48;
/// The runtime keeps names this long, and `Captain.name` shows them whole.
const STORED_NAME: usize = 80;
const JOB: usize = 6000;
const MEMORY: usize = 1000;
const TITLE: usize = 80;
const PROMPT: usize = 4000;
const COMMANDS: usize = 50;
const COMMAND: usize = 200;
const TOOLS: usize = 100;
const TOOL: usize = 200;

// ---------- Wire types ----------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rules {
    pub shell: String,
    pub edits: String,
    pub commit: String,
    pub mcp: String,
    pub routines: String,
    pub handoff: String,
    pub allow_commands: Vec<String>,
    pub ask_commands: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoleModel {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Memory {
    pub id: String,
    pub text: String,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub locked: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Routine {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub trigger: String,
    pub utc_offset_minutes: i32,
    pub enabled: bool,
    pub quiet: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<i64>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub last_status: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub locked: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacroStep {
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MacroLast {
    pub status: String,
    pub at: i64,
}

/// What a macro is called and how it last went. Never what it runs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Macro {
    pub id: String,
    pub name: String,
    pub description: String,
    pub ask_first: bool,
    pub steps: Vec<MacroStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<MacroLast>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub captain: Captain,
    pub job: String,
    pub skills: Option<Vec<String>>,
    pub connectors: Option<Vec<String>>,
    pub rules: Rules,
    pub max_followups: Option<u32>,
    pub muted: bool,
    pub max_members: Option<u32>,
    pub role_models: BTreeMap<String, RoleModel>,
    pub memories: Vec<Memory>,
    pub routines: Vec<Routine>,
    pub macros: Vec<Macro>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub locked: Vec<String>,
}

/// A present field, even when it is `null`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewRoutine {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub prompt: String,
    pub trigger: String,
    #[serde(default)]
    pub quiet: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Create {
    pub client_id: String,
    pub name: String,
    pub project_id: String,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub color_id: Option<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub seed: Option<i64>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub job: Option<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub routine: Option<NewRoutine>,
    #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub utc_offset_minutes: Option<i64>,
}

macro_rules! patch {
    ($name:ident { $($field:ident: $ty:ty),* $(,)? }) => {
        #[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(deny_unknown_fields, default)]
        pub struct $name {
            $(
                #[serde(deserialize_with = "present", skip_serializing_if = "Option::is_none")]
                pub $field: Option<$ty>,
            )*
        }
    };
}

patch!(RulesPatch {
    shell: String,
    edits: String,
    commit: String,
    mcp: String,
    routines: String,
    handoff: String,
    allow_commands: Vec<String>,
    ask_commands: Vec<String>,
});

patch!(Patch {
    name: String,
    color_id: String,
    seed: i64,
    job: String,
    skills: Option<Vec<String>>,
    connectors: Option<Vec<String>>,
    rules: RulesPatch,
    max_followups: Option<i64>,
    muted: bool,
    max_members: Option<i64>,
    role_models: BTreeMap<String, Option<RoleModel>>,
});

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub captain_id: String,
    pub patch: Patch,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utc_offset_minutes: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemorySave {
    pub captain_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_id: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryRef {
    pub captain_id: String,
    pub memory_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoutineSave {
    pub captain_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utc_offset_minutes: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoutineRef {
    pub captain_id: String,
    pub routine_id: String,
}

/// One settings request, as the gateway checked it and the relay carries it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", content = "with", rename_all = "snake_case", deny_unknown_fields)]
pub enum Ask {
    Setup,
    /// `key` replaces `client_id` and names the device too.
    Create { key: String, captain: Create },
    Get { captain_id: String },
    Tools { captain_id: String },
    Update(Update),
    MemorySave(MemorySave),
    MemoryDelete(MemoryRef),
    RoutineSave(RoutineSave),
    RoutineDelete(RoutineRef),
    RoutineRun(RoutineRef),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "body", rename_all = "snake_case")]
pub enum Answer {
    Setup { projects: Vec<Project>, groups: Vec<ModelGroup>, default_model: String },
    Created {
        captain: Captain,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        warning: String,
    },
    Config(Box<Config>),
    Tools { skills: Vec<String>, connectors: Vec<String> },
    Memories { memories: Vec<Memory> },
    Routines { routines: Vec<Routine> },
}

impl Answer {
    pub(crate) fn body(self) -> Value {
        serde_json::to_value(self).map(|mut v| v["body"].take()).unwrap_or_default()
    }
}

impl Ask {
    pub(crate) fn knows(method: &str) -> bool {
        matches!(
            method,
            "captain.setup" | "captain.create" | "captain.settings" | "captain.tools" | "captain.update_settings"
                | "captain.memory_save" | "captain.memory_delete" | "captain.routine_save" | "captain.routine_delete" | "captain.routine_run"
        )
    }

    pub(crate) fn parse(method: &str, p: Value) -> RpcResult<Self> {
        let ask = match method {
            "captain.setup" => params::<Empty>(p).map(|_| Ask::Setup)?,
            "captain.create" => {
                if p.get("routine").is_some_and(|v| !v.is_null() && !v.is_object()) {
                    return Err(RpcError::invalid("Unexpected or missing parameters."));
                }
                let captain: Create = params(p)?;
                if captain.client_id.is_empty() || captain.client_id.chars().count() > 128 {
                    return Err(RpcError::invalid("Invalid client_id."));
                }
                Ask::Create { key: String::new(), captain }
            }
            "captain.settings" => Ask::Get { captain_id: params::<Target>(p)?.captain_id },
            "captain.tools" => Ask::Tools { captain_id: params::<Target>(p)?.captain_id },
            "captain.update_settings" => {
                let patch = &p["patch"];
                let roles = patch["role_models"].as_object().is_none_or(|m| m.values().all(|v| v.is_null() || v.is_object()));
                if !patch.is_object() || patch.get("rules").is_some_and(|v| !v.is_object()) || !roles {
                    return Err(RpcError::invalid("Unexpected or missing parameters."));
                }
                Ask::Update(params(p)?)
            }
            "captain.memory_save" => Ask::MemorySave(params(p)?),
            "captain.memory_delete" => Ask::MemoryDelete(params(p)?),
            "captain.routine_save" => Ask::RoutineSave(params(p)?),
            "captain.routine_delete" => Ask::RoutineDelete(params(p)?),
            "captain.routine_run" => Ask::RoutineRun(params(p)?),
            _ => return Err(RpcError::forbidden("This method is not available on mobile.")),
        };
        ask.check()?;
        Ok(ask)
    }

    pub fn reads(&self) -> bool {
        matches!(self, Ask::Setup | Ask::Get { .. } | Ask::Tools { .. })
    }

    /// Safe to send again after a lost reply.
    pub fn repeatable(&self) -> bool {
        self.reads() || matches!(self, Ask::Create { key, .. } if !key.is_empty())
    }

    /// Starts work, so it shares the limit on sending messages.
    pub(crate) fn costly(&self) -> bool {
        matches!(self, Ask::Create { .. } | Ask::RoutineRun(_))
    }

    pub(crate) fn captain(&self) -> &str {
        match self {
            Ask::Setup | Ask::Create { .. } => "",
            Ask::Get { captain_id } | Ask::Tools { captain_id } => captain_id,
            Ask::Update(u) => &u.captain_id,
            Ask::MemorySave(m) => &m.captain_id,
            Ask::MemoryDelete(m) => &m.captain_id,
            Ask::RoutineSave(r) => &r.captain_id,
            Ask::RoutineDelete(r) | Ask::RoutineRun(r) => &r.captain_id,
        }
    }

    /// Everything that can be judged without the stored captain.
    fn check(&self) -> RpcResult<()> {
        if !matches!(self, Ask::Setup | Ask::Create { .. }) {
            id_ok(self.captain())?;
        }
        match self {
            Ask::Setup | Ask::Get { .. } | Ask::Tools { .. } => {}
            Ask::Create { key, captain: n } => {
                if key.len() > 128 {
                    return Err(RpcError::invalid("Invalid client_id."));
                }
                name_ok(&n.name)?;
                id_ok(&n.project_id)?;
                look_ok(n.color_id.as_deref(), n.seed)?;
                if let Some(j) = &n.job {
                    text(j, "The job", 0, JOB)?;
                }
                if n.model.as_ref().is_some_and(|m| m.len() > 256) {
                    return Err(RpcError::invalid("Invalid model."));
                }
                let offset = offset_ok(n.utc_offset_minutes)?;
                if let Some(r) = &n.routine {
                    text(r.title.as_deref().unwrap_or(""), "The routine title", 0, TITLE)?;
                    text(&r.prompt, "The routine prompt", 1, PROMPT)?;
                    upcoming(&trigger_ok(&r.trigger)?, offset.unwrap_or_else(routines::local_offset))?;
                }
            }
            Ask::Update(u) => {
                offset_ok(u.utc_offset_minutes)?;
                let p = &u.patch;
                if let Some(n) = &p.name {
                    name_ok(n)?;
                }
                look_ok(p.color_id.as_deref(), p.seed)?;
                if let Some(j) = &p.job {
                    text(j, "The job", 0, JOB)?;
                }
                for list in [&p.skills, &p.connectors].into_iter().flatten().flatten() {
                    if list.len() > TOOLS {
                        return Err(RpcError::invalid("Choose at most 100 skills or connectors."));
                    }
                }
                if let Some(r) = &p.rules {
                    for v in [&r.shell, &r.edits, &r.commit, &r.mcp, &r.routines, &r.handoff].into_iter().flatten() {
                        if !matches!(v.as_str(), "" | "allow" | "ask" | "deny") {
                            return Err(RpcError::invalid("An approval rule must be allow, ask, deny, or the default."));
                        }
                    }
                    for list in [&r.allow_commands, &r.ask_commands].into_iter().flatten() {
                        commands_ok(list)?;
                    }
                }
                if p.max_followups.flatten().is_some_and(|n| !(0..=12).contains(&n)) {
                    return Err(RpcError::invalid("Follow-ups must be between 0 and 12."));
                }
                if p.max_members.flatten().is_some_and(|n| !(1..=i64::from(db::MOST_MEMBERS)).contains(&n)) {
                    return Err(RpcError::invalid("Members at once must be between 1 and 6."));
                }
                for (key, row) in p.role_models.iter().flatten() {
                    if !db::ROLE_MODEL_KEYS.contains(&key.as_str()) {
                        return Err(RpcError::invalid("Unknown team role."));
                    }
                    if row.as_ref().is_some_and(|r| r.model.len() > 256 || r.effort.len() > 256) {
                        return Err(RpcError::invalid("Invalid model."));
                    }
                }
            }
            Ask::MemorySave(m) => {
                if let Some(id) = &m.memory_id {
                    id_ok(id)?;
                }
                text(&m.text, "The memory", 1, MEMORY)?;
            }
            Ask::MemoryDelete(m) => id_ok(&m.memory_id)?,
            Ask::RoutineSave(r) => {
                offset_ok(r.utc_offset_minutes)?;
                match &r.routine_id {
                    Some(id) => id_ok(id)?,
                    None if r.prompt.is_none() => return Err(RpcError::invalid("Say what the routine should do.")),
                    None if r.trigger.is_none() => return Err(RpcError::invalid("Choose when the routine runs.")),
                    None => {}
                }
                if let Some(t) = &r.title {
                    text(t, "The routine title", 0, TITLE)?;
                }
                if let Some(t) = &r.prompt {
                    text(t, "The routine prompt", 1, PROMPT)?;
                }
                if let Some(t) = &r.trigger {
                    trigger_ok(t)?;
                }
            }
            Ask::RoutineDelete(r) | Ask::RoutineRun(r) => id_ok(&r.routine_id)?,
        }
        Ok(())
    }
}

// ---------- Checks ----------

fn text(raw: &str, what: &str, min: usize, max: usize) -> RpcResult<String> {
    let t = raw.trim();
    let n = t.chars().count();
    if n < min {
        return Err(RpcError::invalid(&format!("{what} can't be empty.")));
    }
    if n > max {
        return Err(RpcError::invalid(&format!("{what} can be at most {max} characters.")));
    }
    Ok(t.to_string())
}

fn name_ok(raw: &str) -> RpcResult<String> {
    let name = text(raw, "The name", 1, NAME)?;
    if name.chars().any(char::is_control) {
        return Err(RpcError::invalid("The name must be one line."));
    }
    Ok(name)
}

fn look_ok(color: Option<&str>, seed: Option<i64>) -> RpcResult<()> {
    if color.is_some_and(|c| map::color_id(c).is_none()) {
        return Err(RpcError::invalid("Unknown color."));
    }
    if seed.is_some_and(|s| !(0..=i64::from(i32::MAX)).contains(&s)) {
        return Err(RpcError::invalid("Invalid avatar seed."));
    }
    Ok(())
}

fn offset_ok(offset: Option<i64>) -> RpcResult<Option<i32>> {
    match offset {
        Some(m) if !(-840..=840).contains(&m) => Err(RpcError::invalid("utc_offset_minutes must be between -840 and 840.")),
        other => Ok(other.map(|m| m as i32)),
    }
}

fn commands_ok(list: &[String]) -> RpcResult<Vec<String>> {
    if list.len() > COMMANDS {
        return Err(RpcError::invalid("A command list holds at most 50 commands."));
    }
    let mut out: Vec<String> = Vec::new();
    for item in list {
        let item = text(item, "A command", 0, COMMAND)?;
        if item.chars().any(char::is_control) {
            return Err(RpcError::invalid("Each command must be one line."));
        }
        if !item.is_empty() && !out.contains(&item) {
            out.push(item);
        }
    }
    Ok(out)
}

fn trigger_ok(raw: &str) -> RpcResult<Trigger> {
    if raw.len() > 80 {
        return Err(bad_trigger());
    }
    routines::parse(raw).map_err(|e| if e.to_string().starts_with("an interval") { explain(&Cleaner::default(), e) } else { bad_trigger() })
}

fn bad_trigger() -> RpcError {
    RpcError::invalid("That schedule isn't valid. Try \"every 2h\" or \"daily 09:00\".")
}

fn upcoming(trigger: &Trigger, offset: i32) -> RpcResult<()> {
    if matches!(trigger, Trigger::Once(_)) && routines::next_run(trigger, offset, db::now_ms()) <= db::now_ms() {
        return Err(RpcError::invalid("That time has passed."));
    }
    Ok(())
}

fn locked() -> RpcError {
    RpcError::forbidden("This can't be edited on your phone. Edit it on your desktop.")
}

/// An edit of `was`, ready to store.
fn edit(was: &Editable, raw: &str, what: &str, min: usize, max: usize) -> RpcResult<String> {
    if was.locked {
        return Err(locked());
    }
    text(&was.restore(raw.trim()), what, min, max)
}

/// A runtime error in words safe to show.
pub(crate) fn explain(c: &Cleaner, err: crate::Error) -> RpcError {
    let raw = err.to_string();
    let low = raw.to_lowercase();
    if matches!(err, crate::Error::NotFound(_)) || low.contains("captain not found") {
        return RpcError::not_found(if low.contains("memory") {
            "That memory no longer exists."
        } else if low.contains("routine") {
            "That routine no longer exists."
        } else {
            "Captain not found."
        });
    }
    let known = [
        ("memory is full", "conflict", "This captain's memory is full. Forget an older memory first."),
        ("a captain can have", "conflict", "A captain can have at most 20 routines."),
        ("that time has passed", "invalid", "That time has passed."),
        ("an interval must be", "invalid", "An interval must be between 5 minutes and 7 days."),
        ("unknown trigger", "invalid", "That schedule isn't valid. Try \"every 2h\" or \"daily 09:00\"."),
        ("say what the routine", "invalid", "Say what the routine should do."),
        ("nothing to remember", "invalid", "The memory can't be empty."),
        ("needs an id and a name", "invalid", "The name can't be empty."),
        ("choose a model", "invalid", "Choose a model."),
        ("is busy", "conflict", "The captain is busy. Try again."),
        ("provider keys", "unavailable", "This server has no model access. Set it up from the desktop."),
        ("folder is missing", "unavailable", "The project folder is missing."),
        ("not an opened workspace", "unavailable", "Open this project on your desktop first."),
    ];
    if let Some((_, code, message)) = known.iter().find(|(k, ..)| low.contains(k)) {
        return RpcError::new(code, *message);
    }
    eprintln!("mobile gateway: captain settings: {}", c.line(&raw, 300));
    RpcError::unavailable("That change couldn't be saved. Try again.")
}

// ---------- Reading ----------

fn name_field(c: &Cleaner, name: &str) -> Editable {
    c.editable_one(name, STORED_NAME)
}

/// `Captain.name`, in the form an edit starts from.
pub(crate) fn shown_name(c: &Cleaner, name: &str) -> String {
    let e = name_field(c, name);
    if e.locked { c.line(name, STORED_NAME) } else { e.text().split_whitespace().collect::<Vec<_>>().join(" ") }
}

fn list_field(c: &Cleaner, list: &[String]) -> Editable {
    let mut e = c.editable(&list.iter().map(String::as_str).collect::<Vec<_>>(), COMMAND);
    // The desktop keeps up to 100, more than a phone may send back.
    e.locked |= list.len() > COMMANDS;
    e
}

fn tool_ok(c: &Cleaner, name: &str) -> bool {
    c.exact(name, TOOL)
}

fn tools_shown(c: &Cleaner, list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for n in list {
        if tool_ok(c, n) && !out.contains(n) && out.len() < 300 {
            out.push(n.clone());
        }
    }
    out
}

fn memory(c: &Cleaner, m: &db::Memory) -> Memory {
    let e = c.editable_one(&m.text, MEMORY);
    Memory { id: m.id.clone(), text: e.text(), updated_at: m.updated_at, locked: e.locked }
}

fn routine_fields(c: &Cleaner, r: &db::Routine) -> (Editable, Editable) {
    let prompt = c.editable_one(&r.prompt, PROMPT);
    let mut title = c.editable_one(&r.title, TITLE);
    // A title cut from a hidden prompt may hold half of what was hidden.
    let first = r.prompt.trim().lines().next().unwrap_or("");
    let derived: String = first.chars().take(48).collect();
    if prompt.locked && !title.locked && derived.len() < first.len() && derived.trim() == r.title.trim() {
        title = Editable::hidden("Routine");
    }
    (title, prompt)
}

fn routine(c: &Cleaner, r: &db::Routine) -> Routine {
    let (title, prompt) = routine_fields(c, r);
    let trigger = routines::parse(&r.trigger).ok();
    let clocked = matches!(trigger, Some(Trigger::Every(_) | Trigger::At(..) | Trigger::Once(_)));
    let mut locked = Vec::new();
    if title.locked {
        locked.push("title".to_string());
    }
    if prompt.locked {
        locked.push("prompt".to_string());
    }
    Routine {
        id: r.id.clone(),
        title: title.text(),
        prompt: prompt.text(),
        trigger: trigger.as_ref().map_or_else(|| c.line(&r.trigger, 80), routines::canonical),
        utc_offset_minutes: r.offset,
        enabled: r.enabled,
        quiet: r.quiet,
        next_run: (r.enabled && clocked && r.next_run > 0).then_some(r.next_run),
        last_run: (r.last_run > 0).then_some(r.last_run),
        last_status: c.line(&r.last_status, 200),
        locked,
    }
}

fn step(c: &Cleaner, s: &macros::Step) -> Option<MacroStep> {
    let plain = match s.kind.as_str() {
        "shell" => "Shell command",
        "script" => "Run script",
        "edit" => "Edit files",
        "commit" => "Commit",
        "ai" => "AI step",
        _ => return None,
    };
    let title = s.title.trim();
    // Untitled steps are named after their command or script path.
    let first = s.command.lines().next().unwrap_or("").trim();
    let derived = match s.kind.as_str() {
        "shell" => !first.is_empty() && (first.starts_with(title) || title.contains(first)),
        "script" => !s.path.is_empty() && (format!("Run {}", s.path).starts_with(title) || title.contains(s.path.as_str())),
        _ => false,
    };
    let shown = if derived { String::new() } else { c.line(title, 80) };
    Some(MacroStep { title: if shown.is_empty() { plain.into() } else { shown }, kind: s.kind.clone() })
}

fn summary(c: &Cleaner, m: &macros::Macro, runs: &[macros::MacroRun]) -> Macro {
    let last = runs
        .iter()
        .filter(|r| r.macro_id == m.id && [macros::WAITING, macros::RUNNING, macros::DONE, macros::FAILED, macros::STOPPED, macros::INTERRUPTED, macros::DECLINED].contains(&r.status.as_str()))
        .fold(None::<&macros::MacroRun>, |best, r| if best.is_some_and(|b| b.started_at >= r.started_at) { best } else { Some(r) });
    Macro {
        id: m.id.clone(),
        name: c.line(&m.name, 80),
        description: c.cut(&m.description, 600),
        ask_first: m.ask_first,
        steps: m.steps.iter().filter_map(|s| step(c, s)).collect(),
        last_run: last.map(|r| MacroLast { status: r.status.clone(), at: r.started_at }),
    }
}

/// One captain as the host stores it.
#[derive(Clone)]
pub(crate) struct Held {
    pub owner: db::Captain,
    pub model: ModelChoice,
    pub memories: Vec<db::Memory>,
    pub routines: Vec<db::Routine>,
}

fn config(desk: &mut dyn Desk, id: &str) -> RpcResult<Config> {
    let c = desk.cleaner(id)?;
    let h = desk.held(id)?;
    let captain = desk.summary(id)?;
    let (all, runs) = desk.macros(id);
    let s = db::clean_settings(h.owner.settings.clone());
    let (job, allow, ask) = (c.editable_one(&s.job, JOB), list_field(&c, &s.rules.allow_commands), list_field(&c, &s.rules.ask_commands));
    let locked = [("name", name_field(&c, &h.owner.name).locked), ("job", job.locked), ("rules.allow_commands", allow.locked), ("rules.ask_commands", ask.locked)]
        .into_iter()
        .filter(|(_, l)| *l)
        .map(|(k, _)| k.to_string())
        .collect();
    Ok(Config {
        captain,
        job: job.text(),
        skills: s.skills.as_ref().map(|l| tools_shown(&c, l)),
        connectors: s.connectors.as_ref().map(|l| tools_shown(&c, l)),
        rules: Rules {
            shell: s.rules.shell,
            edits: s.rules.edits,
            commit: s.rules.commit,
            mcp: s.rules.mcp,
            routines: s.rules.routines,
            handoff: s.rules.handoff,
            allow_commands: allow.shown,
            ask_commands: ask.shown,
        },
        max_followups: s.max_followups,
        muted: s.muted,
        max_members: s.max_members.map(|n| n.clamp(1, db::MOST_MEMBERS)),
        role_models: s
            .role_models
            .iter()
            .filter(|(k, r)| db::ROLE_MODEL_KEYS.contains(&k.as_str()) && !(r.model.trim().is_empty() && r.effort.trim().is_empty()))
            .map(|(k, r)| {
                let (model, effort) = models::role_shown(&c, r);
                (k.clone(), RoleModel { model, effort })
            })
            .collect(),
        memories: h.memories.iter().map(|m| memory(&c, m)).collect(),
        routines: h.routines.iter().map(|r| routine(&c, r)).collect(),
        // What the desktop's Macros tab for this captain lists.
        macros: all.iter().filter(|m| m.created_by == id).map(|m| summary(&c, m, &runs)).collect(),
        locked,
    })
}

// ---------- Projects ----------

/// What a desktop tells a server about creating captains there.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Offer {
    pub projects: Vec<Place>,
    pub start: Start,
}

/// A project a captain may be created in. `home` never leaves the host.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Place {
    pub home: String,
    pub name: String,
}

pub(crate) fn place_id(salt: &[u8], home: &str) -> String {
    format!("prj_{}", super::crypto::hex(&super::crypto::sha256(&[b"project", salt, &[0], home.as_bytes()])[..12]))
}

/// Display names, told apart where two match.
fn place_names(c: &Cleaner, places: &[Place]) -> Vec<String> {
    let clean = |raw: &str| c.label(raw, 60);
    let is_home = |path: &str| c.text(path.trim().trim_end_matches(['/', '\\'])) == "~";
    let names: Vec<String> = places
        .iter()
        .map(|p| {
            let (given, leaf) = (p.name.trim(), base_name(&p.home));
            let plain = given.is_empty() || given == p.home.trim();
            if (plain || given == leaf) && is_home(&p.home) {
                return "Home".to_string();
            }
            let n = clean(if plain { &leaf } else { given });
            if n.is_empty() || n == "~" { "Project".to_string() } else { n }
        })
        .collect();
    let count = |list: &[String], n: &str| list.iter().filter(|o| o.to_lowercase() == n.to_lowercase()).count();
    // The parent folder's name helps, unless that folder is someone's home.
    let parent = |home: &str| -> String {
        let path = home.trim().trim_end_matches(['/', '\\']);
        let Some(at) = path.rfind(['/', '\\']) else { return String::new() };
        let up = &path[..at];
        let leaf = base_name(up);
        if is_home(up) || matches!(leaf.to_lowercase().as_str(), "users" | "home" | "root") {
            return String::new();
        }
        clean(&leaf)
    };
    let mut out: Vec<String> = names
        .iter()
        .zip(places)
        .map(|(n, p)| {
            if count(&names, n) < 2 {
                return n.clone();
            }
            let up = parent(&p.home);
            if up.is_empty() { n.clone() } else { format!("{n} ({up})") }
        })
        .collect();
    let tried = out.clone();
    for (i, n) in tried.iter().enumerate() {
        if count(&tried, n) > 1 {
            let nth = tried[..=i].iter().filter(|o| o.to_lowercase() == n.to_lowercase()).count();
            if nth > 1 {
                out[i] = format!("{n} {nth}");
            }
        }
    }
    out
}

// ---------- Writing ----------

/// A checked new captain.
pub(crate) struct Fresh {
    pub place: Place,
    pub name: String,
    pub color: String,
    pub seed: i64,
    pub job: String,
    pub offset: Option<i32>,
    pub model: Option<ModelChoice>,
    pub routine: Option<db::Routine>,
}

impl Fresh {
    pub fn settings(&self) -> Map<String, Value> {
        let mut s = Map::new();
        if !self.job.is_empty() {
            s.insert("job".into(), json!(self.job));
        }
        if let Some(o) = self.offset {
            s.insert("offset".into(), json!(o));
        }
        s
    }
}

/// A checked change. `settings` holds only keys built here.
#[derive(Default)]
pub(crate) struct Change {
    pub name: Option<String>,
    pub color: Option<String>,
    pub seed: Option<i64>,
    pub settings: Map<String, Value>,
}

impl Change {
    pub fn looks(&self) -> bool {
        self.name.is_some() || self.color.is_some() || self.seed.is_some()
    }

    pub fn is_empty(&self) -> bool {
        !self.looks() && self.settings.is_empty()
    }

    pub fn request(&self, id: &str) -> Value {
        let mut req = json!({ "op": "save", "id": id });
        if let Some(v) = &self.name {
            req["name"] = json!(v);
        }
        if let Some(v) = &self.color {
            req["color"] = json!(v);
        }
        if let Some(v) = self.seed {
            req["seed"] = json!(v);
        }
        if !self.settings.is_empty() {
            req["settings"] = Value::Object(self.settings.clone());
        }
        req
    }
}

/// Where one host keeps its captains. Lookups refuse anything but a reachable captain.
pub(crate) trait Desk {
    fn host_cleaner(&self) -> Cleaner;
    /// (opaque id, place)
    fn places(&mut self) -> RpcResult<Vec<(String, Place)>>;
    /// None when this host offers no models.
    fn catalog(&mut self) -> RpcResult<Option<Catalog>>;
    fn start(&mut self) -> Start;
    fn made(&mut self, key: &str) -> RpcResult<Option<(String, String)>>;
    /// The new id and any warning.
    fn create(&mut self, key: &str, fresh: Fresh) -> RpcResult<(String, String)>;

    fn cleaner(&mut self, id: &str) -> RpcResult<Cleaner>;
    fn held(&mut self, id: &str) -> RpcResult<Held>;
    fn summary(&mut self, id: &str) -> RpcResult<Captain>;
    fn tools(&mut self, id: &str) -> RpcResult<(Vec<String>, Vec<String>)>;
    fn macros(&mut self, id: &str) -> (Vec<macros::Macro>, Vec<macros::MacroRun>);
    fn save(&mut self, id: &str, change: Change) -> crate::Result<()>;
    fn save_memory(&mut self, id: &str, memory: &str, text: &str) -> crate::Result<()>;
    fn drop_memory(&mut self, id: &str, memory: &str) -> crate::Result<()>;
    fn save_routine(&mut self, id: &str, row: db::Routine) -> crate::Result<()>;
    fn drop_routine(&mut self, id: &str, routine: &str) -> crate::Result<()>;
    fn run_routine(&mut self, id: &str, routine: &str) -> crate::Result<()>;
}

pub(crate) fn warning(model: bool, routine: bool) -> String {
    match (model, routine) {
        (true, true) => "The captain was created, but its model and routine weren't saved.",
        (true, false) => "The captain was created, but its model wasn't saved.",
        (false, true) => "The captain was created, but its routine wasn't saved.",
        _ => "",
    }
    .into()
}

pub(crate) fn handle(desk: &mut dyn Desk, ask: Ask) -> RpcResult<Answer> {
    ask.check()?;
    match ask {
        Ask::Setup => {
            let c = desk.host_cleaner();
            let (ids, places): (Vec<String>, Vec<Place>) = desk.places()?.into_iter().unzip();
            let projects = ids.into_iter().zip(place_names(&c, &places)).map(|(id, name)| Project { id, name }).collect();
            let mut groups = desk.catalog()?.map(|cat| models::groups(&c, &cat)).unwrap_or_default();
            let default_model = models::default_model(&groups, &desk.start());
            if default_model.is_empty() {
                groups.clear();
            }
            Ok(Answer::Setup { projects, groups, default_model })
        }
        Ask::Create { key, captain } => create(desk, &key, captain),
        Ask::Get { captain_id } => Ok(Answer::Config(Box::new(config(desk, &captain_id)?))),
        Ask::Tools { captain_id } => {
            let c = desk.cleaner(&captain_id)?;
            let (skills, connectors) = desk.tools(&captain_id)?;
            Ok(Answer::Tools { skills: tools_shown(&c, &skills), connectors: tools_shown(&c, &connectors) })
        }
        Ask::Update(u) => {
            let id = u.captain_id;
            let c = desk.cleaner(&id)?;
            let h = desk.held(&id)?;
            let change = change(desk, &c, &h, u.patch, offset_ok(u.utc_offset_minutes)?)?;
            if !change.is_empty() {
                desk.save(&id, change).map_err(|e| explain(&c, e))?;
            }
            Ok(Answer::Config(Box::new(config(desk, &id)?)))
        }
        Ask::MemorySave(m) => {
            let id = m.captain_id;
            let (c, h) = (desk.cleaner(&id)?, desk.held(&id)?);
            let target = m.memory_id.unwrap_or_default();
            let body = if target.is_empty() {
                let body = text(&m.text, "The memory", 1, MEMORY)?;
                if h.memories.len() >= db::MAX_MEMORIES && !h.memories.iter().any(|o| o.text.eq_ignore_ascii_case(&body)) {
                    return Err(explain(&c, crate::Error::Other("memory is full".into())));
                }
                body
            } else {
                let old = own_memory(&h, &target)?;
                edit(&c.editable_one(&old.text, MEMORY), &m.text, "The memory", 1, MEMORY)?
            };
            desk.save_memory(&id, &target, &body).map_err(|e| explain(&c, e))?;
            memories(desk, &c, &id)
        }
        Ask::MemoryDelete(m) => {
            let id = m.captain_id;
            let (c, h) = (desk.cleaner(&id)?, desk.held(&id)?);
            own_memory(&h, &m.memory_id)?;
            desk.drop_memory(&id, &m.memory_id).map_err(|e| explain(&c, e))?;
            memories(desk, &c, &id)
        }
        Ask::RoutineSave(r) => {
            let id = r.captain_id.clone();
            let (c, h) = (desk.cleaner(&id)?, desk.held(&id)?);
            let offset = offset_ok(r.utc_offset_minutes)?;
            let row = routine_change(&c, &h, r, offset)?;
            desk.save_routine(&id, row).map_err(|e| explain(&c, e))?;
            if let Some(o) = offset.filter(|o| h.owner.settings.offset != Some(*o)) {
                let mut change = Change::default();
                change.settings.insert("offset".into(), json!(o));
                // The routine is saved; the clock is a nicety.
                let _ = desk.save(&id, change);
            }
            routines_of(desk, &c, &id)
        }
        Ask::RoutineDelete(r) => {
            let id = r.captain_id;
            let (c, h) = (desk.cleaner(&id)?, desk.held(&id)?);
            own_routine(&h, &r.routine_id)?;
            desk.drop_routine(&id, &r.routine_id).map_err(|e| explain(&c, e))?;
            routines_of(desk, &c, &id)
        }
        Ask::RoutineRun(r) => {
            let id = r.captain_id;
            let (c, h) = (desk.cleaner(&id)?, desk.held(&id)?);
            own_routine(&h, &r.routine_id)?;
            desk.run_routine(&id, &r.routine_id).map_err(|e| explain(&c, e))?;
            routines_of(desk, &c, &id)
        }
    }
}

fn memories(desk: &mut dyn Desk, c: &Cleaner, id: &str) -> RpcResult<Answer> {
    Ok(Answer::Memories { memories: desk.held(id)?.memories.iter().map(|m| memory(c, m)).collect() })
}

fn routines_of(desk: &mut dyn Desk, c: &Cleaner, id: &str) -> RpcResult<Answer> {
    Ok(Answer::Routines { routines: desk.held(id)?.routines.iter().map(|r| routine(c, r)).collect() })
}

fn own_memory<'a>(h: &'a Held, id: &str) -> RpcResult<&'a db::Memory> {
    h.memories.iter().find(|m| m.id == id).ok_or_else(|| RpcError::not_found("That memory no longer exists."))
}

fn own_routine<'a>(h: &'a Held, id: &str) -> RpcResult<&'a db::Routine> {
    h.routines.iter().find(|r| r.id == id && r.captain_id == h.owner.id).ok_or_else(|| RpcError::not_found("That routine no longer exists."))
}

fn create(desk: &mut dyn Desk, key: &str, n: Create) -> RpcResult<Answer> {
    if let Some((id, warning)) = desk.made(key)? {
        return Ok(Answer::Created { captain: desk.summary(&id)?, warning });
    }
    let place = desk.places()?.into_iter().find(|(id, _)| *id == n.project_id).map(|(_, p)| p).ok_or_else(|| RpcError::not_found("That project is no longer available."))?;
    let asked = n.model.as_deref().unwrap_or("").trim();
    let model = match desk.catalog()? {
        Some(cat) => models::starting(&desk.host_cleaner(), &cat, &desk.start(), asked)?,
        None if asked.is_empty() => None,
        None => return Err(RpcError::not_found("That model is no longer available.")),
    };
    let offset = offset_ok(n.utc_offset_minutes)?;
    let routine = n.routine.map(|r| db::Routine {
        title: r.title.unwrap_or_default().trim().into(),
        prompt: r.prompt.trim().into(),
        trigger: r.trigger.trim().into(),
        offset: offset.unwrap_or_else(routines::local_offset),
        enabled: true,
        quiet: r.quiet,
        ..Default::default()
    });
    let fresh = Fresh {
        place,
        name: name_ok(&n.name)?,
        color: n.color_id.unwrap_or_else(|| "blue".into()),
        seed: n.seed.unwrap_or_else(|| 1 + i64::from(u32::from_be_bytes(super::crypto::random::<4>()) % 1_000_000)),
        job: n.job.unwrap_or_default().trim().into(),
        offset,
        model,
        routine,
    };
    let (id, warning) = desk.create(key, fresh)?;
    Ok(Answer::Created { captain: desk.summary(&id)?, warning })
}

fn pick_tools(c: &Cleaner, wanted: &[String], stored: Option<&Vec<String>>, offered: &[String], what: &str) -> RpcResult<Vec<String>> {
    let stored: &[String] = stored.map_or(&[], Vec::as_slice);
    // Entries the phone was never shown stay.
    let mut out: Vec<String> = stored.iter().filter(|s| !tool_ok(c, s)).cloned().collect();
    for w in wanted {
        if !tool_ok(c, w) || !(offered.contains(w) || stored.contains(w)) {
            return Err(RpcError::invalid(&format!("One of those {what} isn't available in this project.")));
        }
        if !out.contains(w) {
            out.push(w.clone());
        }
    }
    if out.len() > TOOLS {
        return Err(RpcError::invalid("Choose at most 100 skills or connectors."));
    }
    Ok(out)
}

fn change(desk: &mut dyn Desk, c: &Cleaner, h: &Held, p: Patch, offset: Option<i32>) -> RpcResult<Change> {
    let s = db::clean_settings(h.owner.settings.clone());
    let mut out = Change { color: p.color_id, seed: p.seed, ..Default::default() };
    if let Some(n) = &p.name {
        out.name = Some(edit(&name_field(c, &h.owner.name), n, "The name", 1, NAME)?);
    }
    let set = &mut out.settings;
    if let Some(j) = &p.job {
        set.insert("job".into(), json!(edit(&c.editable_one(&s.job, JOB), j, "The job", 0, JOB)?));
    }
    if p.skills.is_some() || p.connectors.is_some() {
        let needs = [&p.skills, &p.connectors].iter().any(|l| matches!(l, Some(Some(v)) if !v.is_empty()));
        let (skills, connectors) = if needs { desk.tools(&h.owner.id)? } else { Default::default() };
        for (key, wanted, stored, offered) in [("skills", p.skills, &s.skills, skills), ("connectors", p.connectors, &s.connectors, connectors)] {
            match wanted {
                Some(Some(list)) => {
                    set.insert(key.into(), json!(pick_tools(c, &list, stored.as_ref(), &offered, key)?));
                }
                Some(None) => {
                    set.insert(key.into(), Value::Null);
                }
                None => {}
            }
        }
    }
    if let Some(r) = p.rules {
        let mut rules = s.rules.clone();
        for (slot, v) in [(&mut rules.shell, r.shell), (&mut rules.edits, r.edits), (&mut rules.commit, r.commit), (&mut rules.mcp, r.mcp), (&mut rules.routines, r.routines), (&mut rules.handoff, r.handoff)] {
            if let Some(v) = v {
                *slot = v;
            }
        }
        for (slot, v) in [(&mut rules.allow_commands, r.allow_commands), (&mut rules.ask_commands, r.ask_commands)] {
            if let Some(list) = v {
                let was = list_field(c, slot);
                if was.locked {
                    return Err(locked());
                }
                *slot = commands_ok(&list)?.iter().map(|i| text(&was.restore(i), "A command", 1, COMMAND)).collect::<RpcResult<_>>()?;
            }
        }
        set.insert("rules".into(), json!(rules));
    }
    if let Some(n) = p.max_followups {
        set.insert("max_followups".into(), json!(n));
    }
    if let Some(m) = p.muted {
        set.insert("muted".into(), json!(m));
    }
    if let Some(n) = p.max_members {
        set.insert("max_members".into(), json!(n));
    }
    if let Some(roles) = p.role_models {
        let catalog = if roles.values().any(Option::is_some) { desk.catalog()?.unwrap_or_default() } else { Catalog::default() };
        let mut next = s.role_models.clone();
        for (key, row) in roles {
            let row = match row {
                Some(r) => models::role(c, &catalog, s.role_models.get(&key), &h.model, &r.model, &r.effort)?,
                None => None,
            };
            match row {
                Some(r) => next.insert(key, r),
                None => next.remove(&key),
            };
        }
        set.insert("role_models".into(), json!(next));
    }
    if let Some(o) = offset.filter(|o| s.offset != Some(*o)) {
        set.insert("offset".into(), json!(o));
    }
    Ok(out)
}

fn routine_change(c: &Cleaner, h: &Held, r: RoutineSave, offset: Option<i32>) -> RpcResult<db::Routine> {
    let mut row = match &r.routine_id {
        Some(id) => {
            let mut row = own_routine(h, id)?.clone();
            let (title, prompt) = routine_fields(c, &row);
            if let Some(t) = &r.prompt {
                row.prompt = edit(&prompt, t, "The routine prompt", 1, PROMPT)?;
            }
            if let Some(t) = &r.title {
                row.title = edit(&title, t, "The routine title", 0, TITLE)?;
                if row.title.is_empty() && prompt.locked {
                    // The runtime would copy the start of the hidden prompt.
                    return Err(RpcError::invalid("Give this routine a title."));
                }
            }
            if r.trigger.is_some() {
                row.offset = offset.unwrap_or(row.offset);
            }
            row
        }
        None => {
            if routines::full(&h.routines) {
                return Err(explain(c, crate::Error::Other("a captain can have".into())));
            }
            db::Routine {
                captain_id: h.owner.id.clone(),
                title: r.title.as_deref().unwrap_or("").trim().into(),
                prompt: r.prompt.as_deref().unwrap_or("").trim().into(),
                offset: offset.or(h.owner.settings.offset).unwrap_or_else(routines::local_offset),
                enabled: true,
                ..Default::default()
            }
        }
    };
    if let Some(t) = r.trigger {
        row.trigger = routines::canonical(&trigger_ok(&t)?);
    }
    row.enabled = r.enabled.unwrap_or(row.enabled);
    row.quiet = r.quiet.unwrap_or(row.quiet);
    Ok(row)
}
