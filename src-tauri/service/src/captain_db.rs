//! Captain profiles, memory, routines, approvals, and queued wake-ups.
//!
//! Everything lives in `app.db` inside the machine's data directory. The desktop
//! passes its own app data directory, so these tables sit beside its other tables.
//! A server keeps the same tables in its `app.db`. Conversations stay in each
//! project's `store.db` and are found through the captain's `home`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

pub const MAX_MEMORIES: usize = 80;
pub const MAX_ROUTINES: usize = 20;
const MEMORY_CHARS: usize = 1000;
const KEEP_ACTIVITY: i64 = 500;

/// `allow`, `ask`, or `deny`. Empty follows the chat's permission mode.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Rules {
    pub shell: String,
    pub edits: String,
    pub mcp: String,
    pub routines: String,
    pub handoff: String,
    /// Shell commands that start with one of these and chain nothing else run without asking.
    pub allow_commands: Vec<String>,
    pub commit: String,
    /// Shell commands containing one of these always ask.
    pub ask_commands: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Standing instructions.
    pub job: String,
    pub model: String,
    /// `None` keeps what the project enables.
    pub skills: Option<Vec<String>>,
    pub connectors: Option<Vec<String>>,
    pub rules: Rules,
    pub max_followups: Option<u32>,
    pub muted: bool,
    /// Last settings a turn used, so a background turn matches.
    pub last_model: String,
    pub last_effort: String,
    pub last_permission: String,
    /// The user's clock, minutes east of UTC.
    pub offset: Option<i32>,
    /// Model and effort per member role, for `small` work, and for `wake` turns.
    /// A missing entry inherits the captain's.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub role_models: BTreeMap<String, RoleModel>,
    /// Members that work at once.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_members: Option<u32>,
    /// Members summarize their context early, around 120k tokens.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub member_fold: bool,
    /// Small work keeps its usual effort instead of running one step lower.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub keep_small_effort: bool,
}

/// Empty fields inherit.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RoleModel {
    pub model: String,
    pub effort: String,
    pub context_window: Option<u64>,
}

pub const ROLE_MODEL_KEYS: [&str; 6] = ["scout", "builder", "tester", "reviewer", "small", "wake"];
pub const MOST_MEMBERS: u32 = 6;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Captain {
    pub id: String,
    pub name: String,
    /// Store key of the conversation. On a server this is the project folder.
    pub home: String,
    pub avatar: String,
    pub color: String,
    pub seed: i64,
    pub settings: Settings,
    /// The conversation lives on a server. This row is only the desktop's pointer.
    pub remote: bool,
    pub created_at: i64,
    pub busy: bool,
    pub needs_you: bool,
    /// Latest activity id worth reading, and the latest one the user saw.
    pub activity: i64,
    pub seen: i64,
    /// Set on a child captain. `save` leaves it alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child: Option<Child>,
}

pub const CHILD_ACTIVE: &str = "active";
pub const CHILD_PAUSED: &str = "paused";
pub const CHILD_DONE: &str = "done";
pub const CHILD_CLOSED: &str = "closed";

/// The link from a child captain to the captain that started it, and where its job stands.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Child {
    pub parent_captain_id: String,
    /// `active`, `paused`, `done`, or `closed`.
    pub phase: String,
    /// What was reported to the parent. Empty until the job is done.
    pub summary: String,
}

impl Captain {
    /// The limit the user chose. A child's job can't run on none, so it gets the default.
    fn chosen_followups(&self) -> Option<u32> {
        let working = self.child.as_ref().is_some_and(|child| child.phase == CHILD_ACTIVE);
        self.settings.max_followups.filter(|limit| !(working && *limit == 0))
    }

    /// Members that may work at once.
    pub fn members_at_once(&self) -> usize {
        self.settings.max_members.map_or(crate::captain::MAX_RUNNING_TEAMMATES, |n| n.clamp(1, MOST_MEMBERS) as usize)
    }

    pub fn followups(&self) -> u32 {
        self.chosen_followups().unwrap_or(4).min(12)
    }

    /// Follow-ups this chain may use. A limit the user chose stays exact.
    pub fn budget(&self, chain: &Chain) -> u32 {
        if self.chosen_followups().is_some() {
            return self.followups();
        }
        self.followups() + chain.credit.min(MAX_CREDIT)
    }
}

/// Enough for a long plan the user asked for to run to its end.
pub const MAX_CREDIT: u32 = 20;

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// What the current chain of automatic turns is doing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Chain {
    /// `user`, `routine`, or `handoff`.
    pub origin: String,
    /// Routine id, or the captain that handed this over.
    pub source: String,
    pub wakeups: u32,
    pub hops: u32,
    /// Permission cap set by the captain that handed this over.
    pub cap: String,
    /// Extra follow-ups earned by finishing plan steps.
    #[serde(skip_serializing_if = "is_zero")]
    pub credit: u32,
    /// Most plan steps finished so far in this chain.
    #[serde(skip_serializing_if = "is_zero")]
    pub marked: u32,
    /// Failed runs per macro in this chain.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub macro_failures: BTreeMap<String, u32>,
    /// Macro runs started in this chain.
    #[serde(skip_serializing_if = "is_zero")]
    pub macro_runs: u32,
    /// The chain that ended in a failure, so a retry carries on with the same work.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed: Option<Box<Chain>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Memory {
    pub id: String,
    pub text: String,
    pub updated_at: i64,
}

/// `every 30m`, `daily 09:00`, `weekdays 09:00`, `weekly mon 09:00`,
/// or an event: `ci_failed`, `new_issue`, `new_pr`, `new_commit`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Routine {
    pub id: String,
    pub captain_id: String,
    pub title: String,
    pub prompt: String,
    pub trigger: String,
    /// Minutes east of UTC for the clock times above.
    pub offset: i32,
    pub enabled: bool,
    pub quiet: bool,
    pub next_run: i64,
    pub last_run: i64,
    pub last_status: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub cursor: String,
    /// Shell command run before each scheduled run. Kept beside the row, like the next two.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub precheck: String,
    /// Id of a macro run before each scheduled run, instead of a command.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub precheck_macro: String,
    /// Runs read the whole chat instead of this routine's recent outcomes.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub full_context: bool,
}

/// What the app keeps about a routine beside its row.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct RoutineSide {
    pub precheck: String,
    pub precheck_macro: String,
    pub full_context: bool,
    /// The exact precheck command the user approved for unattended runs.
    pub approved: String,
    /// Digest of the precheck output behind the last good run.
    pub seen: String,
    /// Digest of the output behind the run under way.
    pub pending: String,
    /// The run under way started after its precheck failed.
    pub unchecked: bool,
    /// Failed runs in a row.
    pub failures: u32,
    /// Short digests of the lines behind `seen`, to find what changed.
    pub seen_lines: String,
    /// The same for `pending`.
    pub pending_lines: String,
}

pub(crate) fn routine_key(id: &str) -> String {
    format!("routine:{id}")
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Wake {
    pub id: i64,
    pub captain_id: String,
    /// `wake`, `routine`, `handoff`, `child_start`, or `phone`.
    pub kind: String,
    pub label: String,
    pub source: String,
    pub prompt: String,
    pub hops: u32,
    pub cap: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Approval {
    pub id: String,
    pub captain_id: String,
    pub member_id: String,
    pub who: String,
    pub action: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Activity {
    pub id: i64,
    pub captain_id: String,
    pub name: String,
    pub home: String,
    /// `update`, `needs_you`, or `error`.
    pub kind: String,
    pub text: String,
    pub at: i64,
    pub notify: bool,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS captains (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    home TEXT NOT NULL DEFAULT '',
    avatar TEXT NOT NULL DEFAULT 'wave',
    color TEXT NOT NULL DEFAULT 'blue',
    seed INTEGER NOT NULL DEFAULT 0,
    settings TEXT NOT NULL DEFAULT '{}',
    remote INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0,
    busy INTEGER NOT NULL DEFAULT 0,
    needs_you INTEGER NOT NULL DEFAULT 0,
    activity INTEGER NOT NULL DEFAULT 0,
    seen INTEGER NOT NULL DEFAULT 0,
    chain TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS captain_memories (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    captain_id TEXT NOT NULL,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS captain_memories_owner ON captain_memories(captain_id);
CREATE TABLE IF NOT EXISTS captain_routines (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger TEXT NOT NULL,
    offset INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    quiet INTEGER NOT NULL DEFAULT 1,
    next_run INTEGER NOT NULL DEFAULT 0,
    last_run INTEGER NOT NULL DEFAULT 0,
    last_status TEXT NOT NULL DEFAULT '',
    cursor TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS captain_routines_owner ON captain_routines(captain_id);
CREATE TABLE IF NOT EXISTS captain_wakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captain_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    hops INTEGER NOT NULL DEFAULT 0,
    cap TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS captain_approvals (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    member_id TEXT NOT NULL DEFAULT '',
    who TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS captain_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captain_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    notify INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS captain_members (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS captain_stops (
    captain_id TEXT NOT NULL,
    member_id TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS captain_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captain_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS captain_inbox_member ON captain_inbox(member_id);
CREATE TABLE IF NOT EXISTS captain_waiting (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id TEXT NOT NULL UNIQUE,
    captain_id TEXT NOT NULL,
    body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS captain_notes (
    captain_id TEXT NOT NULL,
    key TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (captain_id, key)
);
CREATE TABLE IF NOT EXISTS captain_phone_sent (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    captain_id TEXT NOT NULL,
    key TEXT NOT NULL,
    queued INTEGER NOT NULL DEFAULT 0,
    UNIQUE (captain_id, key)
);
CREATE TABLE IF NOT EXISTS captain_phone_made (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    captain_id TEXT NOT NULL,
    warning TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS captain_phone_marks (
    captain_id TEXT PRIMARY KEY,
    rev INTEGER NOT NULL DEFAULT 0,
    look INTEGER NOT NULL DEFAULT 0,
    made INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS captain_children (
    captain_id TEXT PRIMARY KEY,
    parent_captain_id TEXT NOT NULL,
    phase TEXT NOT NULL DEFAULT 'active',
    summary TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS captain_children_parent ON captain_children(parent_captain_id);
CREATE TABLE IF NOT EXISTS macros (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS macros_project ON macros(project);
CREATE TABLE IF NOT EXISTS macro_runs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    macro_id TEXT NOT NULL,
    project TEXT NOT NULL,
    captain_id TEXT NOT NULL DEFAULT '',
    started_by TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL DEFAULT 0,
    ended_at INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    stop INTEGER NOT NULL DEFAULT 0,
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS macro_runs_macro ON macro_runs(macro_id, seq);
CREATE INDEX IF NOT EXISTS macro_runs_captain ON macro_runs(captain_id, seq);
CREATE TABLE IF NOT EXISTS macro_proposals (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    project TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL DEFAULT 0,
    body TEXT NOT NULL
);
";

/// A member working right now. Stored so another process can list it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct LiveMember {
    pub id: String,
    pub captain_id: String,
    pub name: String,
    pub role: String,
    pub status: String,
    pub started_at: i64,
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..10].to_string()
}

fn clip(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

fn conns() -> &'static Mutex<HashMap<PathBuf, Connection>> {
    static CONNS: OnceLock<Mutex<HashMap<PathBuf, Connection>>> = OnceLock::new();
    CONNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn open(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.execute_batch(SCHEMA)?;
    // Analytics must not keep captains from working.
    let _ = conn.execute_batch(crate::captain_events::SCHEMA);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(conn)
}

/// Run `f` on this machine's captain tables. `f` must not call back into this module.
pub fn with<T>(data_dir: &Path, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
    let path = data_dir.join("app.db");
    let mut map = conns().lock().unwrap_or_else(|err| err.into_inner());
    if cfg!(test) {
        map.clear();
    }
    if !map.contains_key(&path) {
        std::fs::create_dir_all(data_dir)?;
        let conn = open(&path)?;
        map.insert(path.clone(), conn);
    }
    let conn = map
        .get(&path)
        .ok_or_else(|| Error::Other("captain database is closed".into()))?;
    f(conn)
}

const CAPTAIN_COLS: &str = "id, name, home, avatar, color, seed, settings, remote, created_at, needs_you, busy, activity, seen,
    (SELECT parent_captain_id FROM captain_children WHERE captain_id = captains.id),
    (SELECT phase FROM captain_children WHERE captain_id = captains.id),
    (SELECT summary FROM captain_children WHERE captain_id = captains.id)";

fn captain_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Captain> {
    let settings: String = row.get(6)?;
    Ok(Captain {
        id: row.get(0)?,
        name: row.get(1)?,
        home: row.get(2)?,
        avatar: row.get(3)?,
        color: row.get(4)?,
        seed: row.get(5)?,
        settings: serde_json::from_str(&settings).unwrap_or_default(),
        remote: row.get(7)?,
        created_at: row.get(8)?,
        needs_you: row.get(9)?,
        busy: row.get(10)?,
        activity: row.get(11)?,
        seen: row.get(12)?,
        child: match row.get::<_, Option<String>>(13)? {
            Some(parent_captain_id) => Some(Child { parent_captain_id, phase: row.get(14)?, summary: row.get(15)? }),
            None => None,
        },
    })
}

pub fn list(data_dir: &Path) -> Result<Vec<Captain>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(&format!(
            "SELECT {CAPTAIN_COLS} FROM captains ORDER BY created_at DESC, id"
        ))?;
        let rows = stmt.query_map([], captain_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

pub fn get(data_dir: &Path, id: &str) -> Result<Option<Captain>> {
    with(data_dir, |conn| {
        Ok(conn
            .query_row(
                &format!("SELECT {CAPTAIN_COLS} FROM captains WHERE id = ?1"),
                [id.trim()],
                captain_row,
            )
            .optional()?)
    })
}

fn rule(value: &str) -> String {
    match value.trim() {
        "allow" | "ask" | "deny" => value.trim().into(),
        _ => String::new(),
    }
}

fn clean_list(items: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let item = clip(item, 200);
        if !item.is_empty() && !out.contains(&item) && out.len() < 100 {
            out.push(item);
        }
    }
    out
}

pub fn clean_settings(mut settings: Settings) -> Settings {
    settings.job = clip(&settings.job, 6000);
    settings.model = clip(&settings.model, 120);
    settings.skills = settings.skills.map(|items| clean_list(&items));
    settings.connectors = settings.connectors.map(|items| clean_list(&items));
    let rules = &mut settings.rules;
    for value in [
        &mut rules.shell,
        &mut rules.edits,
        &mut rules.mcp,
        &mut rules.routines,
        &mut rules.handoff,
        &mut rules.commit,
    ] {
        *value = rule(value);
    }
    rules.allow_commands = clean_list(&rules.allow_commands);
    rules.ask_commands = clean_list(&rules.ask_commands);
    settings.max_followups = settings.max_followups.map(|value| value.min(12));
    settings
}

/// Insert or update identity and settings. Live status columns are left alone.
pub fn save(data_dir: &Path, captain: &Captain) -> Result<Captain> {
    let id = captain.id.trim();
    let name = clip(&captain.name, 80);
    if id.is_empty() || name.is_empty() {
        return Err(Error::Other("a captain needs an id and a name".into()));
    }
    let settings = serde_json::to_string(&clean_settings(captain.settings.clone()))?;
    let created = if captain.created_at > 0 {
        captain.created_at
    } else {
        now_ms()
    };
    let avatar = if captain.avatar.trim().is_empty() { "wave" } else { captain.avatar.trim() };
    let color = if captain.color.trim().is_empty() { "blue" } else { captain.color.trim() };
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captains (id, name, home, avatar, color, seed, settings, remote, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET name = ?2, home = ?3, avatar = ?4, color = ?5,
               seed = ?6, settings = ?7, remote = ?8",
            params![id, name, captain.home.trim(), avatar, color, captain.seed, settings, captain.remote, created],
        )?;
        Ok(())
    })?;
    get(data_dir, id)?.ok_or_else(|| Error::NotFound("captain not found".into()))
}

/// The stored captain, created from the conversation when it has no profile yet.
pub fn ensure(data_dir: &Path, id: &str, title: &str, home: &str) -> Result<Captain> {
    if let Some(row) = get(data_dir, id)? {
        return Ok(row);
    }
    let name = if title.trim().is_empty() { "Captain" } else { title.trim() };
    save(data_dir, &Captain { id: id.into(), name: name.into(), home: home.into(), ..Captain::default() })
}

pub fn remove(data_dir: &Path, id: &str) -> Result<()> {
    with(data_dir, |conn| {
        let tx = conn.unchecked_transaction()?;
        for table in [
            "captain_memories",
            "captain_routines",
            "captain_wakes",
            "captain_approvals",
            "captain_activity",
            "captain_members",
            "captain_inbox",
            "captain_waiting",
            "captain_notes",
            "captain_phone_sent",
            "captain_phone_made",
            "captain_phone_marks",
            "captain_children",
            "macro_proposals",
        ] {
            tx.execute(&format!("DELETE FROM {table} WHERE captain_id = ?1"), [id])?;
        }
        for table in ["captain_events", "captain_history"] {
            let _ = tx.execute(&format!("DELETE FROM {table} WHERE captain_id = ?1"), [id]);
        }
        tx.execute("DELETE FROM captains WHERE id = ?1", [id])?;
        tx.commit()?;
        Ok(())
    })
}

/// What phones did to a captain, so a desktop follows changes made on a server.
/// On the desktop, `look` is the latest server change it took in.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PhoneMark {
    /// Moves with every change.
    pub rev: i64,
    /// Moves when name, color, or seed changed.
    pub look: i64,
    /// A phone created this captain.
    pub made: bool,
}

pub fn phone_marks(data_dir: &Path) -> Result<BTreeMap<String, PhoneMark>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare("SELECT captain_id, rev, look, made FROM captain_phone_marks")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, PhoneMark { rev: r.get(1)?, look: r.get(2)?, made: r.get(3)? })))?;
        Ok(rows.collect::<rusqlite::Result<BTreeMap<_, _>>>()?)
    })
}

pub fn phone_mark(data_dir: &Path, id: &str) -> Result<PhoneMark> {
    with(data_dir, |conn| {
        Ok(conn
            .query_row("SELECT rev, look, made FROM captain_phone_marks WHERE captain_id = ?1", [id], |r| Ok(PhoneMark { rev: r.get(0)?, look: r.get(1)?, made: r.get(2)? }))
            .optional()?
            .unwrap_or_default())
    })
}

pub fn put_phone_mark(data_dir: &Path, id: &str, mark: PhoneMark) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_phone_marks (captain_id, rev, look, made) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(captain_id) DO UPDATE SET rev = ?2, look = ?3, made = ?4",
            params![id, mark.rev, mark.look, mark.made],
        )?;
        Ok(())
    })
}

/// Note one change a phone made.
pub(crate) fn bump_phone_mark(data_dir: &Path, id: &str, look: bool, made: bool) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_phone_marks (captain_id, rev, look, made) VALUES (?1, ?2, CASE WHEN ?3 THEN ?2 ELSE 0 END, ?4)
             ON CONFLICT(captain_id) DO UPDATE SET rev = MAX(rev + 1, ?2),
               look = CASE WHEN ?3 THEN MAX(rev + 1, ?2) ELSE look END, made = MAX(made, ?4)",
            params![id, now_ms(), look, made],
        )?;
        Ok(())
    })
}

/// Link a stored captain to its parent, or replace that link.
pub fn put_child(data_dir: &Path, id: &str, child: &Child) -> Result<()> {
    let parent = child.parent_captain_id.trim();
    if parent.is_empty() || parent == id {
        return Err(Error::Other("a child captain needs a parent".into()));
    }
    if !matches!(child.phase.as_str(), CHILD_ACTIVE | CHILD_PAUSED | CHILD_DONE | CHILD_CLOSED) {
        return Err(Error::Other(format!("unknown child captain phase {}", child.phase)));
    }
    with(data_dir, |conn| {
        conn.execute(
            "INSERT OR REPLACE INTO captain_children (captain_id, parent_captain_id, phase, summary) VALUES (?1, ?2, ?3, ?4)",
            params![id, parent, child.phase, child.summary],
        )?;
        Ok(())
    })
}

/// The children of one captain, oldest first.
pub fn children(data_dir: &Path, parent: &str) -> Result<Vec<Captain>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(&format!(
            "SELECT {CAPTAIN_COLS} FROM captains
             WHERE id IN (SELECT captain_id FROM captain_children WHERE parent_captain_id = ?1)
             ORDER BY created_at, rowid"
        ))?;
        let rows = stmt.query_map([parent], captain_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

/// Move a child from one phase to another. False when it was not in `from`.
pub(crate) fn move_child(data_dir: &Path, id: &str, from: &str, to: &str) -> Result<bool> {
    with(data_dir, |conn| {
        Ok(conn.execute(
            "UPDATE captain_children SET phase = ?3 WHERE captain_id = ?1 AND phase = ?2",
            params![id, from, to],
        )? > 0)
    })
}

/// Close an active child's job and queue its report in one step. `chain` is the
/// report receiver's next chain. False when the job was no longer active.
pub(crate) fn finish_child(data_dir: &Path, id: &str, summary: &str, report: Option<(&Wake, &Chain)>) -> Result<bool> {
    with(data_dir, |conn| {
        let tx = conn.unchecked_transaction()?;
        let moved = tx.execute(
            "UPDATE captain_children SET phase = ?3, summary = ?4 WHERE captain_id = ?1 AND phase = ?2",
            params![id, CHILD_ACTIVE, CHILD_DONE, summary],
        )? > 0;
        if !moved {
            return Ok(false);
        }
        if let Some((wake, chain)) = report {
            tx.execute(
                "INSERT INTO captain_wakes (captain_id, kind, label, source, prompt, hops, cap)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![wake.captain_id, wake.kind, wake.label, wake.source, wake.prompt, wake.hops, wake.cap],
            )?;
            tx.execute(
                "UPDATE captains SET chain = ?2 WHERE id = ?1",
                params![wake.captain_id, serde_json::to_string(chain)?],
            )?;
        }
        tx.commit()?;
        Ok(true)
    })
}

pub fn chain(data_dir: &Path, id: &str) -> Chain {
    with(data_dir, |conn| {
        Ok(conn
            .query_row("SELECT chain FROM captains WHERE id = ?1", [id], |row| {
                row.get::<_, String>(0)
            })
            .optional()?)
    })
    .ok()
    .flatten()
    .and_then(|raw| serde_json::from_str(&raw).ok())
    .unwrap_or_default()
}

pub fn set_chain(data_dir: &Path, id: &str, chain: &Chain) -> Result<()> {
    let raw = serde_json::to_string(chain)?;
    with(data_dir, |conn| {
        conn.execute("UPDATE captains SET chain = ?2 WHERE id = ?1", params![id, raw])?;
        Ok(())
    })
}

pub fn set_busy(data_dir: &Path, id: &str, busy: bool) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("UPDATE captains SET busy = ?2 WHERE id = ?1", params![id, busy])?;
        Ok(())
    })
}

pub fn set_needs_you(data_dir: &Path, id: &str, needs: bool) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("UPDATE captains SET needs_you = ?2 WHERE id = ?1", params![id, needs])?;
        Ok(())
    })
}

pub fn mark_seen(data_dir: &Path, id: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("UPDATE captains SET seen = activity WHERE id = ?1", [id])?;
        Ok(())
    })
}

/// Nothing is running when the process starts. Stale flags and waits are dropped.
pub fn reset_live(data_dir: &Path) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("UPDATE captains SET busy = 0", [])?;
        conn.execute("DELETE FROM captain_approvals", [])?;
        conn.execute("DELETE FROM captain_members", [])?;
        conn.execute("DELETE FROM captain_stops", [])?;
        conn.execute("DELETE FROM captain_inbox", [])?;
        Ok(())
    })
}

pub fn put_member(data_dir: &Path, row: &LiveMember) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "INSERT OR REPLACE INTO captain_members (id, captain_id, name, role, status, started_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![row.id, row.captain_id, row.name, row.role, clip(&row.status, 140), row.started_at],
        )?;
        Ok(())
    })
}

pub fn member_status(data_dir: &Path, id: &str, status: &str) {
    let _ = with(data_dir, |conn| {
        conn.execute(
            "UPDATE captain_members SET status = ?2 WHERE id = ?1",
            params![id, clip(status, 140)],
        )?;
        Ok(())
    });
}

pub fn drop_member(data_dir: &Path, id: &str) {
    let _ = with(data_dir, |conn| {
        conn.execute("DELETE FROM captain_members WHERE id = ?1", [id])?;
        Ok(())
    });
}

/// Live members of one captain, or of all when `id` is empty.
pub fn members(data_dir: &Path, id: &str) -> Vec<LiveMember> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(
            "SELECT id, captain_id, name, role, status, started_at FROM captain_members
             WHERE ?1 = '' OR captain_id = ?1 ORDER BY started_at",
        )?;
        let rows = stmt.query_map([id], |row| {
            Ok(LiveMember {
                id: row.get(0)?,
                captain_id: row.get(1)?,
                name: row.get(2)?,
                role: row.get(3)?,
                status: row.get(4)?,
                started_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
    .unwrap_or_default()
}

/// A message for a member who is working. `author` is empty when the user wrote it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InboxNote {
    pub author: String,
    pub text: String,
}

pub fn post_inbox(data_dir: &Path, id: &str, member: &str, author: &str, text: &str) -> Result<()> {
    with(data_dir, |conn| {
        let waiting: i64 = conn.query_row("SELECT COUNT(*) FROM captain_inbox WHERE member_id = ?1", [member], |row| row.get(0))?;
        if waiting >= 10 {
            return Err(Error::Other("this member has not read the earlier messages yet".into()));
        }
        conn.execute(
            "INSERT INTO captain_inbox (captain_id, member_id, author, text) VALUES (?1, ?2, ?3, ?4)",
            params![id, member, author, text],
        )?;
        Ok(())
    })
}

pub fn has_inbox(data_dir: &Path, member: &str) -> bool {
    with(data_dir, |conn| {
        Ok(conn.query_row("SELECT COUNT(*) FROM captain_inbox WHERE member_id = ?1", [member], |row| row.get::<_, i64>(0))?)
    })
    .unwrap_or(0)
        > 0
}

pub fn take_inbox(data_dir: &Path, member: &str) -> Vec<InboxNote> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare("DELETE FROM captain_inbox WHERE member_id = ?1 RETURNING id, author, text")?;
        let rows = stmt.query_map([member], |row| {
            Ok((row.get::<_, i64>(0)?, InboxNote { author: row.get(1)?, text: row.get(2)? }))
        })?;
        let mut rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        rows.sort_by_key(|(id, _)| *id);
        Ok(rows.into_iter().map(|(_, note)| note).collect())
    })
    .unwrap_or_default()
}

/// Keep or replace a member that waits for other work.
pub(crate) fn put_waiting(data_dir: &Path, captain: &str, member: &str, body: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_waiting (member_id, captain_id, body) VALUES (?1, ?2, ?3)
             ON CONFLICT(member_id) DO UPDATE SET body = excluded.body",
            params![member, captain, body],
        )?;
        Ok(())
    })
}

/// (captain, member, body) of waiting members, oldest first. All when `captain` is empty.
pub(crate) fn waiting(data_dir: &Path, captain: &str) -> Vec<(String, String, String)> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare("SELECT captain_id, member_id, body FROM captain_waiting WHERE ?1 = '' OR captain_id = ?1 ORDER BY seq")?;
        let rows = stmt.query_map([captain], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
    .unwrap_or_default()
}

pub(crate) fn drop_waiting(data_dir: &Path, member: &str) -> bool {
    with(data_dir, |conn| Ok(conn.execute("DELETE FROM captain_waiting WHERE member_id = ?1", [member])? > 0)).unwrap_or(false)
}

/// Side state kept for one captain under `key`. The default when there is none.
pub(crate) fn note<T: serde::de::DeserializeOwned + Default>(data_dir: &Path, captain: &str, key: &str) -> T {
    with(data_dir, |conn| {
        let body: Option<String> = conn.query_row("SELECT body FROM captain_notes WHERE captain_id = ?1 AND key = ?2", [captain, key], |r| r.get(0)).optional()?;
        Ok(body.and_then(|b| serde_json::from_str(&b).ok()).unwrap_or_default())
    })
    .unwrap_or_default()
}

pub(crate) fn put_note<T: Serialize>(data_dir: &Path, captain: &str, key: &str, body: &T) -> Result<()> {
    let body = serde_json::to_string(body)?;
    with(data_dir, |conn| {
        conn.execute("INSERT OR REPLACE INTO captain_notes (captain_id, key, body) VALUES (?1, ?2, ?3)", [captain, key, body.as_str()])?;
        Ok(())
    })
}

/// Read and change one note in a single step.
pub(crate) fn edit_note<T: serde::de::DeserializeOwned + Serialize + Default, R>(data_dir: &Path, captain: &str, key: &str, f: impl FnOnce(&mut T) -> R) -> Result<R> {
    with(data_dir, |conn| {
        let body: Option<String> = conn.query_row("SELECT body FROM captain_notes WHERE captain_id = ?1 AND key = ?2", [captain, key], |r| r.get(0)).optional()?;
        let mut value: T = body.and_then(|b| serde_json::from_str(&b).ok()).unwrap_or_default();
        let out = f(&mut value);
        conn.execute("INSERT OR REPLACE INTO captain_notes (captain_id, key, body) VALUES (?1, ?2, ?3)", [captain, key, serde_json::to_string(&value)?.as_str()])?;
        Ok(out)
    })
}

/// Stop requests wait here until the process running the work picks them up.
pub fn request_stop(data_dir: &Path, id: &str, member: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_stops (captain_id, member_id) VALUES (?1, ?2)",
            params![id, member],
        )?;
        Ok(())
    })
}

pub fn take_stops(data_dir: &Path) -> Vec<(String, String)> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare("DELETE FROM captain_stops RETURNING captain_id, member_id")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
    .unwrap_or_default()
}

pub fn memories(data_dir: &Path, id: &str) -> Result<Vec<Memory>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(
            "SELECT id, text, updated_at FROM captain_memories WHERE captain_id = ?1 ORDER BY seq",
        )?;
        let rows = stmt.query_map([id], |row| {
            Ok(Memory {
                id: row.get(0)?,
                text: row.get(1)?,
                updated_at: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

/// Add a memory, or replace the one named by `memory_id`.
pub fn remember(data_dir: &Path, id: &str, memory_id: &str, text: &str) -> Result<Memory> {
    let text = clip(text, MEMORY_CHARS);
    if text.is_empty() {
        return Err(Error::Other("there is nothing to remember".into()));
    }
    let have = memories(data_dir, id)?;
    let memory_id = memory_id.trim();
    let at = now_ms();
    if !memory_id.is_empty() {
        let changed = with(data_dir, |conn| {
            Ok(conn.execute(
                "UPDATE captain_memories SET text = ?3, updated_at = ?4 WHERE id = ?1 AND captain_id = ?2",
                params![memory_id, id, text, at],
            )?)
        })?;
        if changed == 0 {
            return Err(Error::NotFound(format!("no memory {memory_id}")));
        }
        return Ok(Memory { id: memory_id.into(), text, updated_at: at });
    }
    if let Some(same) = have.iter().find(|row| row.text.eq_ignore_ascii_case(&text)) {
        return Ok(same.clone());
    }
    if have.len() >= MAX_MEMORIES {
        return Err(Error::Other(format!(
            "memory is full ({MAX_MEMORIES}). Replace or forget an older one."
        )));
    }
    let memory = Memory { id: new_id(), text, updated_at: at };
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_memories (id, captain_id, text, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![memory.id, id, memory.text, at],
        )?;
        Ok(())
    })?;
    Ok(memory)
}

pub fn forget(data_dir: &Path, id: &str, memory_id: &str) -> Result<bool> {
    with(data_dir, |conn| {
        Ok(conn.execute(
            "DELETE FROM captain_memories WHERE id = ?1 AND captain_id = ?2",
            params![memory_id.trim(), id],
        )? > 0)
    })
}

const ROUTINE_COLS: &str = "id, captain_id, title, prompt, trigger, offset, enabled, quiet, next_run, last_run, last_status, cursor";
const ROUTINE_READ: &str = "id, captain_id, title, prompt, trigger, offset, enabled, quiet, next_run, last_run, last_status, cursor,
    (SELECT body FROM captain_notes n WHERE n.captain_id = captain_routines.captain_id AND n.key = 'routine:' || captain_routines.id)";

fn routine_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Routine> {
    let side: RoutineSide = row.get::<_, Option<String>>(12)?.and_then(|b| serde_json::from_str(&b).ok()).unwrap_or_default();
    Ok(Routine {
        precheck: side.precheck,
        precheck_macro: side.precheck_macro,
        full_context: side.full_context,
        id: row.get(0)?,
        captain_id: row.get(1)?,
        title: row.get(2)?,
        prompt: row.get(3)?,
        trigger: row.get(4)?,
        offset: row.get(5)?,
        enabled: row.get(6)?,
        quiet: row.get(7)?,
        next_run: row.get(8)?,
        last_run: row.get(9)?,
        last_status: row.get(10)?,
        cursor: row.get(11)?,
    })
}

pub fn routines(data_dir: &Path, id: &str) -> Result<Vec<Routine>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(&format!(
            "SELECT {ROUTINE_READ} FROM captain_routines WHERE captain_id = ?1 ORDER BY created_at, rowid"
        ))?;
        let rows = stmt.query_map([id], routine_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

pub fn routine(data_dir: &Path, routine_id: &str) -> Result<Option<Routine>> {
    with(data_dir, |conn| {
        Ok(conn
            .query_row(
                &format!("SELECT {ROUTINE_READ} FROM captain_routines WHERE id = ?1"),
                [routine_id],
                routine_row,
            )
            .optional()?)
    })
}

pub fn due_routines(data_dir: &Path, now: i64) -> Result<Vec<Routine>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(&format!(
            "SELECT {ROUTINE_READ} FROM captain_routines WHERE enabled = 1 AND next_run <= ?1
             AND captain_id IN (SELECT id FROM captains WHERE remote = 0)
             AND captain_id NOT IN (SELECT captain_id FROM captain_children WHERE phase = 'closed') ORDER BY next_run"
        ))?;
        let rows = stmt.query_map([now], routine_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

/// `row` is already validated and has its next run.
pub(crate) fn put_routine(data_dir: &Path, row: &mut Routine) -> Result<()> {
    if row.id.is_empty() {
        row.id = new_id();
    }
    let row = &*row;
    with(data_dir, |conn| {
        conn.execute(
            &format!(
                "INSERT INTO captain_routines ({ROUTINE_COLS}, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                 ON CONFLICT(id) DO UPDATE SET title = ?3, prompt = ?4, trigger = ?5, offset = ?6,
                   enabled = ?7, quiet = ?8, next_run = ?9, last_run = ?10, last_status = ?11, cursor = ?12"
            ),
            params![
                row.id, row.captain_id, row.title, row.prompt, row.trigger, row.offset,
                row.enabled, row.quiet, row.next_run, row.last_run, row.last_status, row.cursor, now_ms()
            ],
        )?;
        Ok(())
    })
}

/// Move a due routine forward. False when another process took this slot.
pub(crate) fn claim_routine(data_dir: &Path, id: &str, was: i64, next: i64) -> Result<bool> {
    with(data_dir, |conn| {
        Ok(conn.execute(
            "UPDATE captain_routines SET next_run = ?3 WHERE id = ?1 AND next_run = ?2 AND enabled = 1",
            params![id, was, next],
        )? > 0)
    })
}

/// Turn off a one-off routine that fired.
pub(crate) fn retire_routine(data_dir: &Path, id: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("UPDATE captain_routines SET enabled = 0 WHERE id = ?1", [id])?;
        Ok(())
    })
}

pub(crate) fn set_cursor(data_dir: &Path, id: &str, trigger: &str, cursor: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "UPDATE captain_routines SET cursor = ?3 WHERE id = ?1 AND trigger = ?2",
            params![id, trigger, cursor],
        )?;
        Ok(())
    })
}

pub(crate) fn routine_status(data_dir: &Path, id: &str, status: &str, ran: Option<i64>) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "UPDATE captain_routines SET last_status = ?2, last_run = COALESCE(?3, last_run) WHERE id = ?1",
            params![id, clip(status, 200), ran],
        )?;
        Ok(())
    })?;
    crate::captain_events::routine_moved(data_dir, id, status);
    Ok(())
}

pub fn remove_routine(data_dir: &Path, id: &str, routine_id: &str) -> Result<bool> {
    with(data_dir, |conn| {
        conn.execute(
            "DELETE FROM captain_wakes WHERE captain_id = ?1 AND kind = 'routine' AND source = ?2",
            params![id, routine_id],
        )?;
        conn.execute("DELETE FROM captain_notes WHERE captain_id = ?1 AND key = ?2", params![id, routine_key(routine_id)])?;
        Ok(conn.execute(
            "DELETE FROM captain_routines WHERE id = ?2 AND captain_id = ?1",
            params![id, routine_id],
        )? > 0)
    })
}

/// Queue a wake-up. A routine that is already queued is not queued twice.
pub fn enqueue(data_dir: &Path, wake: &Wake) -> Result<bool> {
    with(data_dir, |conn| {
        if wake.kind == "routine" {
            let queued: i64 = conn.query_row(
                "SELECT COUNT(*) FROM captain_wakes WHERE captain_id = ?1 AND kind = 'routine' AND source = ?2",
                params![wake.captain_id, wake.source],
                |row| row.get(0),
            )?;
            if queued > 0 {
                return Ok(false);
            }
        }
        conn.execute(
            "INSERT INTO captain_wakes (captain_id, kind, label, source, prompt, hops, cap)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![wake.captain_id, wake.kind, wake.label, wake.source, wake.prompt, wake.hops, wake.cap],
        )?;
        Ok(true)
    })
}

pub fn wakes(data_dir: &Path) -> Result<Vec<Wake>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(
            "SELECT id, captain_id, kind, label, source, prompt, hops, cap FROM captain_wakes ORDER BY id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Wake {
                id: row.get(0)?,
                captain_id: row.get(1)?,
                kind: row.get(2)?,
                label: row.get(3)?,
                source: row.get(4)?,
                prompt: row.get(5)?,
                hops: row.get(6)?,
                cap: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

pub fn take_wake(data_dir: &Path, id: i64) -> Result<bool> {
    with(data_dir, |conn| {
        Ok(conn.execute("DELETE FROM captain_wakes WHERE id = ?1", [id])? > 0)
    })
}

/// Drop queued follow-ups. Routines, handoffs, and handoff reports (`hops` > 0) stay.
pub fn drop_followups(data_dir: &Path, id: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "DELETE FROM captain_wakes WHERE captain_id = ?1 AND kind = 'wake' AND hops = 0",
            [id],
        )?;
        Ok(())
    })
}

pub fn has_followup(data_dir: &Path, id: &str) -> bool {
    with(data_dir, |conn| {
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM captain_wakes WHERE captain_id = ?1 AND kind = 'wake'",
            [id],
            |row| row.get::<_, i64>(0),
        )?)
    })
    .unwrap_or(0)
        > 0
}

pub(crate) fn open_approval(data_dir: &Path, approval: &mut Approval) -> Result<()> {
    approval.id = new_id();
    approval.created_at = now_ms();
    let row = &*approval;
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_approvals (id, captain_id, member_id, who, action, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![row.id, row.captain_id, row.member_id, row.who, row.action, row.created_at],
        )?;
        Ok(())
    })
}

/// `None` while pending.
pub(crate) fn approval_state(data_dir: &Path, id: &str) -> Result<Option<bool>> {
    with(data_dir, |conn| {
        let state: Option<String> = conn
            .query_row("SELECT state FROM captain_approvals WHERE id = ?1", [id], |row| row.get(0))
            .optional()?;
        Ok(match state.as_deref() {
            Some("pending") => None,
            Some("allow") => Some(true),
            _ => Some(false),
        })
    })
}

pub(crate) fn close_approval(data_dir: &Path, id: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("DELETE FROM captain_approvals WHERE id = ?1", [id])?;
        Ok(())
    })
}

pub fn answer_approval(data_dir: &Path, captain: &str, id: &str, allow: bool) -> Result<bool> {
    with(data_dir, |conn| {
        Ok(conn.execute(
            "UPDATE captain_approvals SET state = ?3 WHERE id = ?1 AND captain_id = ?2 AND state = 'pending'",
            params![id, captain, if allow { "allow" } else { "deny" }],
        )? > 0)
    })
}

pub fn approvals(data_dir: &Path) -> Result<Vec<Approval>> {
    with(data_dir, |conn| {
        let mut stmt = conn.prepare(
            "SELECT id, captain_id, member_id, who, action, created_at FROM captain_approvals
             WHERE state = 'pending' ORDER BY created_at",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Approval {
                id: row.get(0)?,
                captain_id: row.get(1)?,
                member_id: row.get(2)?,
                who: row.get(3)?,
                action: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    })
}

pub fn log(data_dir: &Path, id: &str, kind: &str, text: &str, notify: bool) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO captain_activity (captain_id, kind, text, at, notify) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, kind, clip(text, 300), now_ms(), notify],
        )?;
        let seq = conn.last_insert_rowid();
        conn.execute("UPDATE captains SET activity = ?2 WHERE id = ?1", params![id, seq])?;
        conn.execute("DELETE FROM captain_activity WHERE id <= ?1", [seq - KEEP_ACTIVITY])?;
        Ok(())
    })
}

pub fn activity_since(data_dir: &Path, since: i64) -> Result<(i64, Vec<Activity>)> {
    let muted: BTreeMap<String, bool> = list(data_dir)?
        .into_iter()
        .map(|row| (row.id, row.settings.muted))
        .collect();
    with(data_dir, |conn| {
        let latest: i64 = conn.query_row(
            "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'captain_activity'), 0)",
            [],
            |row| row.get(0),
        )?;
        let mut stmt = conn.prepare(
            "SELECT a.id, a.captain_id, c.name, c.home, a.kind, a.text, a.at, a.notify
             FROM captain_activity a JOIN captains c ON c.id = a.captain_id
             WHERE a.id > ?1 ORDER BY a.id DESC LIMIT 20",
        )?;
        let rows = stmt.query_map([since], |row| {
            let captain_id: String = row.get(1)?;
            let notify: bool = row.get(7)?;
            Ok(Activity {
                id: row.get(0)?,
                notify: notify && !muted.get(&captain_id).copied().unwrap_or(false),
                captain_id,
                name: row.get(2)?,
                home: row.get(3)?,
                kind: row.get(4)?,
                text: row.get(5)?,
                at: row.get(6)?,
            })
        })?;
        let mut rows = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        rows.reverse();
        Ok((latest, rows))
    })
}

// ---------- Macros ----------

use crate::captain_macros::{project_key, Macro, MacroProposal, MacroRun};

/// Runs kept per macro and in total.
pub const KEEP_MACRO_RUNS: i64 = 20;
const KEEP_ALL_RUNS: i64 = 200;
const KEEP_PROPOSALS: i64 = 50;

pub(crate) fn macro_id() -> String {
    new_id()
}

fn bodies<T: serde::de::DeserializeOwned>(conn: &Connection, sql: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<T>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(args, |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(value) = serde_json::from_str(&row?) {
            out.push(value);
        }
    }
    Ok(out)
}

/// Every macro on this machine, or those of one project.
pub fn macros(data_dir: &Path, project: &str) -> Result<Vec<Macro>> {
    let key = project_key(project);
    with(data_dir, |conn| {
        bodies(conn, "SELECT body FROM macros WHERE ?1 = '' OR project = ?1 ORDER BY project, name COLLATE NOCASE", &[&key])
    })
}

pub fn get_macro(data_dir: &Path, id: &str) -> Result<Option<Macro>> {
    with(data_dir, |conn| Ok(bodies(conn, "SELECT body FROM macros WHERE id = ?1", &[&id])?.pop()))
}

/// Store a validated macro. `was` is the revision it replaces, zero for a new one.
pub(crate) fn put_macro(data_dir: &Path, row: &Macro, was: u32) -> Result<()> {
    let body = serde_json::to_string(row)?;
    let key = project_key(&row.project);
    with(data_dir, |conn| {
        let changed = if was == 0 {
            conn.execute(
                "INSERT INTO macros (id, project, name, created_by, revision, created_at, updated_at, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![row.id, key, row.name, row.created_by, row.revision, row.created_at, row.updated_at, body],
            )?
        } else {
            conn.execute(
                "UPDATE macros SET project = ?2, name = ?3, revision = ?4, updated_at = ?5, body = ?6 WHERE id = ?1 AND revision = ?7",
                params![row.id, key, row.name, row.revision, row.updated_at, body, was],
            )?
        };
        if changed == 0 {
            return Err(Error::Other("this macro changed in the meantime. Open it again.".into()));
        }
        Ok(())
    })
}

pub fn remove_macro(data_dir: &Path, id: &str) -> Result<bool> {
    with(data_dir, |conn| {
        let tx = conn.unchecked_transaction()?;
        let live: i64 = tx.query_row("SELECT COUNT(*) FROM macro_runs WHERE macro_id = ?1 AND status IN ('waiting', 'running')", [id], |row| row.get(0))?;
        if live > 0 {
            return Err(Error::Other("stop this macro before deleting it".into()));
        }
        tx.execute("DELETE FROM macro_runs WHERE macro_id = ?1", [id])?;
        tx.execute("DELETE FROM macro_proposals WHERE target = ?1 AND status = 'pending'", [id])?;
        let gone = tx.execute("DELETE FROM macros WHERE id = ?1", [id])? > 0;
        tx.commit()?;
        Ok(gone)
    })
}

/// Insert a new run unless its project already has one going.
pub(crate) fn open_macro_run(data_dir: &Path, run: &MacroRun) -> Result<()> {
    let body = serde_json::to_string(run)?;
    let key = project_key(&run.project);
    with(data_dir, |conn| {
        let added = conn.execute(
            "INSERT INTO macro_runs (id, macro_id, project, captain_id, started_by, status, started_at, ended_at, tokens, body)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9
             WHERE NOT EXISTS (SELECT 1 FROM macro_runs WHERE project = ?3 AND status IN ('waiting', 'running'))",
            params![run.id, run.macro_id, key, run.captain_id, run.started_by, run.status, run.started_at, run.tokens as i64, body],
        )?;
        if added == 0 {
            return Err(Error::Other("another macro is already running in this project".into()));
        }
        conn.execute(
            "DELETE FROM macro_runs WHERE status NOT IN ('waiting', 'running') AND (
               (macro_id = ?1 AND seq NOT IN (SELECT seq FROM macro_runs WHERE macro_id = ?1 ORDER BY seq DESC LIMIT ?2))
               OR seq NOT IN (SELECT seq FROM macro_runs ORDER BY seq DESC LIMIT ?3))",
            params![run.macro_id, KEEP_MACRO_RUNS, KEEP_ALL_RUNS],
        )?;
        Ok(())
    })
}

/// Forget a finished run nobody needs to look back at.
pub(crate) fn drop_macro_run(data_dir: &Path, id: &str) {
    let _ = with(data_dir, |conn| Ok(conn.execute("DELETE FROM macro_runs WHERE id = ?1 AND status NOT IN ('waiting', 'running')", [id])?));
}

pub(crate) fn put_macro_run(data_dir: &Path, run: &MacroRun) -> Result<()> {
    let body = serde_json::to_string(run)?;
    with(data_dir, |conn| {
        conn.execute(
            "UPDATE macro_runs SET status = ?2, ended_at = ?3, tokens = ?4, body = ?5 WHERE id = ?1",
            params![run.id, run.status, run.ended_at, run.tokens as i64, body],
        )?;
        Ok(())
    })
}

pub fn macro_run(data_dir: &Path, id: &str) -> Result<Option<MacroRun>> {
    with(data_dir, |conn| Ok(bodies(conn, "SELECT body FROM macro_runs WHERE id = ?1", &[&id])?.pop()))
}

/// Runs, newest first. Empty filters match everything.
pub fn macro_runs(data_dir: &Path, project: &str, captain: &str, limit: i64) -> Result<Vec<MacroRun>> {
    let key = project_key(project);
    with(data_dir, |conn| {
        bodies(
            conn,
            "SELECT body FROM macro_runs WHERE (?1 = '' OR project = ?1) AND (?2 = '' OR captain_id = ?2) ORDER BY seq DESC LIMIT ?3",
            &[&key, &captain, &limit],
        )
    })
}

/// The latest run of every macro.
pub fn last_macro_runs(data_dir: &Path) -> Result<Vec<MacroRun>> {
    with(data_dir, |conn| {
        bodies(conn, "SELECT body FROM macro_runs WHERE seq IN (SELECT MAX(seq) FROM macro_runs GROUP BY macro_id) ORDER BY seq DESC", &[])
    })
}

pub fn live_macro_runs(data_dir: &Path) -> Result<Vec<MacroRun>> {
    with(data_dir, |conn| bodies(conn, "SELECT body FROM macro_runs WHERE status IN ('waiting', 'running') ORDER BY seq", &[]))
}

/// Changes whenever macros, proposals, or the state of a run change.
pub fn macro_stamp(data_dir: &Path) -> String {
    with(data_dir, |conn| {
        Ok(conn.query_row(
            "SELECT (SELECT COUNT(*) || '.' || COALESCE(SUM(revision), 0) || '.' || COALESCE(MAX(updated_at), 0) FROM macros) || '/' ||
                    (SELECT COUNT(*) || '.' || COALESCE(MAX(created_at), 0) FROM macro_proposals WHERE status = 'pending') || '/' ||
                    COALESCE((SELECT seq || '.' || status FROM macro_runs ORDER BY seq DESC LIMIT 1), '')",
            [],
            |row| row.get(0),
        )?)
    })
    .unwrap_or_default()
}

pub(crate) fn request_macro_stop(data_dir: &Path, id: &str) -> Result<()> {
    with(data_dir, |conn| {
        conn.execute("UPDATE macro_runs SET stop = 1 WHERE id = ?1", [id])?;
        Ok(())
    })
}

pub(crate) fn macro_stop_requested(data_dir: &Path, id: &str) -> bool {
    with(data_dir, |conn| {
        Ok(conn.query_row("SELECT stop FROM macro_runs WHERE id = ?1", [id], |row| row.get::<_, bool>(0)).optional()?.unwrap_or(false))
    })
    .unwrap_or(false)
}

pub(crate) fn put_macro_proposal(data_dir: &Path, row: &MacroProposal) -> Result<()> {
    let body = serde_json::to_string(row)?;
    let key = project_key(&row.draft.project);
    with(data_dir, |conn| {
        conn.execute(
            "INSERT INTO macro_proposals (id, captain_id, project, target, status, created_at, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET status = ?5, body = ?7",
            params![row.id, row.captain_id, key, row.draft.id, row.status, row.created_at, body],
        )?;
        conn.execute(
            "DELETE FROM macro_proposals WHERE status != 'pending' AND id NOT IN (SELECT id FROM macro_proposals ORDER BY created_at DESC LIMIT ?1)",
            [KEEP_PROPOSALS],
        )?;
        Ok(())
    })
}

pub fn macro_proposal(data_dir: &Path, id: &str) -> Result<Option<MacroProposal>> {
    with(data_dir, |conn| Ok(bodies(conn, "SELECT body FROM macro_proposals WHERE id = ?1", &[&id])?.pop()))
}

/// Proposals, newest first. Empty filters match everything.
pub fn macro_proposals(data_dir: &Path, project: &str, captain: &str, pending: bool) -> Result<Vec<MacroProposal>> {
    let key = project_key(project);
    with(data_dir, |conn| {
        bodies(
            conn,
            "SELECT body FROM macro_proposals WHERE (?1 = '' OR project = ?1) AND (?2 = '' OR captain_id = ?2)
             AND (?3 = 0 OR status = 'pending') ORDER BY created_at DESC, rowid DESC",
            &[&key, &captain, &pending],
        )
    })
}
