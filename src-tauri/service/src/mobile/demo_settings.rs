//! Sample captain settings for both demo gateways. Debug builds only.

use std::collections::HashMap;

use serde_json::Value;

use super::clean::Cleaner;
use super::crypto::random_id;
use super::models::{self, Catalog, Start};
use super::proto::{Captain, RpcError, RpcResult};
use super::settings::{Change, Desk, Fresh, Held, Place};
use crate::captain_db as db;
use crate::captain_macros::{Macro, MacroRun, Step};
use crate::captain_routines as routines;
use crate::captain_runtime::ModelChoice;

const HOUR: i64 = 3_600_000;

pub(crate) fn tools() -> (Vec<String>, Vec<String>) {
    let list = |l: &[&str]| l.iter().map(|s| s.to_string()).collect();
    (list(&["code-review", "release-notes", "test-driven-development"]), list(&["github", "linear"]))
}

pub(crate) fn start() -> Start {
    Start { models: vec!["grok-4.7".into()], effort: "high".into(), context_window: None }
}

pub(crate) fn settings() -> db::Settings {
    let mut s = db::Settings {
        job: "Keep this project healthy. Watch for slow pages and failing builds, and fix small problems yourself.".into(),
        skills: Some(vec!["code-review".into(), "release-notes".into()]),
        max_members: Some(3),
        offset: Some(routines::local_offset()),
        ..Default::default()
    };
    s.rules.shell = "ask".into();
    s.rules.commit = "ask".into();
    s.rules.allow_commands = vec!["git status".into(), "npm test".into()];
    s.rules.ask_commands = vec!["deploy".into()];
    s.role_models.insert("scout".into(), db::RoleModel { model: "claude-haiku-5-5".into(), effort: "low".into(), context_window: Some(200_000) });
    s.role_models.insert("reviewer".into(), db::RoleModel { effort: "high".into(), ..Default::default() });
    s
}

pub(crate) fn memories() -> Vec<String> {
    vec![
        "Prefers short updates with the outcome first.".into(),
        "Staging is rebuilt every Monday morning.".into(),
        // Scrubbing hides the value, so this one is locked.
        format!("The staging login uses password={}", "example-only"),
    ]
}

pub(crate) fn routine_rows(id: &str) -> Vec<db::Routine> {
    let now = db::now_ms();
    let offset = routines::local_offset();
    let row = |title: &str, prompt: &str, trigger: &str| db::Routine {
        captain_id: id.into(),
        title: title.into(),
        prompt: prompt.into(),
        trigger: trigger.into(),
        offset,
        enabled: true,
        next_run: routines::parse(trigger).map_or(0, |t| routines::next_run(&t, offset, now)),
        ..Default::default()
    };
    vec![
        db::Routine { last_run: now - 20 * HOUR, last_status: "Reported".into(), ..row("Morning check", "Look over yesterday's changes and report anything risky.", "weekdays 09:00") },
        db::Routine { quiet: true, last_run: now - 50 * HOUR, last_status: "Nothing to report".into(), ..row("Broken builds", "Find out why CI failed and propose a fix.", "ci_failed") },
        db::Routine { enabled: false, ..row("Weekly summary", "Summarize what shipped this week.", "weekly fri 16:00") },
    ]
}

pub(crate) fn sample_macro(id: &str, project: &str) -> (Macro, MacroRun) {
    let now = db::now_ms();
    let step = |kind: &str, title: &str| Step { kind: kind.into(), title: title.into(), ..Default::default() };
    let m = Macro {
        id: format!("macro-{id}"),
        name: "Deploy to staging".into(),
        description: "Builds the app and deploys it to staging.".into(),
        project: project.into(),
        steps: vec![
            Step { command: "npm run build".into(), ..step("shell", "Build the app") },
            Step { path: "scripts/deploy.sh".into(), ..step("script", "Deploy") },
            Step { prompt: "Write a one-line release note.".into(), output: "note".into(), ..step("ai", "Write release note") },
        ],
        created_by: id.into(),
        ask_first: true,
        created_at: now - 72 * HOUR,
        updated_at: now - 72 * HOUR,
        revision: 1,
        ..Default::default()
    };
    let run = MacroRun {
        id: format!("run-{id}"),
        macro_id: m.id.clone(),
        name: m.name.clone(),
        project: project.into(),
        revision: 1,
        status: crate::captain_macros::DONE.into(),
        started_by: "user".into(),
        started_at: now - 26 * HOUR,
        ended_at: now - 26 * HOUR + 90_000,
        ..Default::default()
    };
    (m, run)
}

/// The in-memory demo's captains, as far as settings touch them.
pub(crate) trait Rooms {
    fn get(&self, id: &str) -> Option<(Captain, ModelChoice)>;
    fn add(&mut self, captain: Captain, model: Option<ModelChoice>);
    fn look(&mut self, id: &str, name: Option<String>, color: Option<String>, seed: Option<i64>);
    fn run(&mut self, id: &str, title: &str, prompt: &str);
}

#[derive(Default)]
struct Kept {
    settings: db::Settings,
    memories: Vec<db::Memory>,
    routines: Vec<db::Routine>,
    macros: Vec<(Macro, MacroRun)>,
}

/// Settings held in memory.
pub(crate) struct Book {
    projects: Vec<String>,
    kept: HashMap<String, Kept>,
    made: HashMap<String, String>,
}

impl Book {
    pub fn new(projects: &[&str], seeded: &str) -> Self {
        let now = db::now_ms();
        let kept = Kept {
            settings: settings(),
            memories: memories().into_iter().enumerate().map(|(i, text)| db::Memory { id: format!("{seeded}-mem{}", i + 1), text, updated_at: now - (40 - i as i64) * HOUR }).collect(),
            routines: routine_rows(seeded).into_iter().enumerate().map(|(i, r)| db::Routine { id: format!("{seeded}-rt{}", i + 1), ..r }).collect(),
            macros: vec![sample_macro(seeded, projects[0])],
        };
        Self { projects: projects.iter().map(|p| p.to_string()).collect(), kept: HashMap::from([(seeded.to_string(), kept)]), made: HashMap::new() }
    }

    pub fn desk<'a>(&'a mut self, rooms: &'a mut dyn Rooms) -> impl Desk + 'a {
        Open { book: self, rooms }
    }
}

struct Open<'a> {
    book: &'a mut Book,
    rooms: &'a mut dyn Rooms,
}

fn gone(what: &str) -> crate::Error {
    crate::Error::NotFound(format!("no {what}"))
}

fn missing() -> RpcError {
    RpcError::not_found("Captain not found.")
}

fn apply(s: &db::Settings, change: serde_json::Map<String, Value>) -> crate::Result<db::Settings> {
    let mut merged = serde_json::to_value(s)?;
    for (k, v) in change {
        merged[k] = v;
    }
    Ok(db::clean_settings(serde_json::from_value(merged)?))
}

impl Open<'_> {
    fn kept(&mut self, id: &str) -> &mut Kept {
        self.book.kept.entry(id.into()).or_default()
    }
}

impl Desk for Open<'_> {
    fn host_cleaner(&self) -> Cleaner {
        Cleaner::default()
    }
    fn places(&mut self) -> RpcResult<Vec<(String, Place)>> {
        Ok(self.book.projects.iter().map(|p| (format!("prj_{p}"), Place { home: p.clone(), name: p.clone() })).collect())
    }
    fn catalog(&mut self) -> RpcResult<Option<Catalog>> {
        Ok(Some(models::demo()))
    }
    fn start(&mut self) -> Start {
        start()
    }
    fn made(&mut self, key: &str) -> RpcResult<Option<(String, String)>> {
        Ok(self.book.made.get(key).map(|id| (id.clone(), String::new())))
    }
    fn create(&mut self, key: &str, f: Fresh) -> RpcResult<(String, String)> {
        let id = random_id("demo");
        let settings = apply(&db::Settings::default(), f.settings())?;
        let mut rows = Vec::new();
        if let Some(r) = f.routine {
            rows.push(db::Routine { id: random_id("rt"), ..routines::prepare(db::Routine { captain_id: id.clone(), ..r }, Vec::new())? });
        }
        self.rooms.add(Captain { id: id.clone(), name: f.name, project: f.place.name, avatar: "wave".into(), color: super::map::color(&f.color), color_id: super::map::color_id(&f.color), seed: f.seed, status: "idle".into(), updated_at: db::now_ms(), ..Default::default() }, f.model);
        self.book.kept.insert(id.clone(), Kept { settings, routines: rows, ..Default::default() });
        if !key.is_empty() {
            self.book.made.insert(key.into(), id.clone());
        }
        Ok((id, String::new()))
    }
    fn cleaner(&mut self, id: &str) -> RpcResult<Cleaner> {
        self.rooms.get(id).map(|_| Cleaner::default()).ok_or_else(missing)
    }
    fn held(&mut self, id: &str) -> RpcResult<Held> {
        let (c, model) = self.rooms.get(id).ok_or_else(missing)?;
        let k = self.kept(id);
        let owner = db::Captain { id: c.id, name: c.name, home: c.project, avatar: c.avatar, color: c.color_id.unwrap_or_default(), seed: c.seed, settings: k.settings.clone(), ..Default::default() };
        Ok(Held { owner, model, memories: k.memories.clone(), routines: k.routines.clone() })
    }
    fn summary(&mut self, id: &str) -> RpcResult<Captain> {
        self.rooms.get(id).map(|r| r.0).ok_or_else(missing)
    }
    fn tools(&mut self, _: &str) -> RpcResult<(Vec<String>, Vec<String>)> {
        Ok(tools())
    }
    fn macros(&mut self, id: &str) -> (Vec<Macro>, Vec<MacroRun>) {
        self.kept(id).macros.iter().cloned().unzip()
    }
    fn save(&mut self, id: &str, c: Change) -> crate::Result<()> {
        let k = self.kept(id);
        k.settings = apply(&k.settings, c.settings)?;
        self.rooms.look(id, c.name, c.color, c.seed);
        Ok(())
    }
    fn save_memory(&mut self, id: &str, memory: &str, text: &str) -> crate::Result<()> {
        let list = &mut self.kept(id).memories;
        let now = db::now_ms();
        if memory.is_empty() {
            if !list.iter().any(|m| m.text.eq_ignore_ascii_case(text)) {
                list.push(db::Memory { id: random_id("mem"), text: text.into(), updated_at: now });
            }
            return Ok(());
        }
        let m = list.iter_mut().find(|m| m.id == memory).ok_or_else(|| gone("memory"))?;
        (m.text, m.updated_at) = (text.into(), now);
        Ok(())
    }
    fn drop_memory(&mut self, id: &str, memory: &str) -> crate::Result<()> {
        self.kept(id).memories.retain(|m| m.id != memory);
        Ok(())
    }
    fn save_routine(&mut self, id: &str, row: db::Routine) -> crate::Result<()> {
        let list = &mut self.kept(id).routines;
        let mut row = routines::prepare(row, list.clone())?;
        match list.iter_mut().find(|r| r.id == row.id) {
            Some(old) => *old = row,
            None => {
                row.id = random_id("rt");
                list.push(row);
            }
        }
        Ok(())
    }
    fn drop_routine(&mut self, id: &str, routine: &str) -> crate::Result<()> {
        self.kept(id).routines.retain(|r| r.id != routine);
        Ok(())
    }
    fn run_routine(&mut self, id: &str, routine: &str) -> crate::Result<()> {
        let r = self.kept(id).routines.iter_mut().find(|r| r.id == routine).ok_or_else(|| gone("routine"))?;
        r.last_run = db::now_ms();
        r.last_status = "Running".into();
        if routines::is_once(&r.trigger) {
            r.enabled = false;
        }
        let (title, prompt) = (r.title.clone(), r.prompt.clone());
        self.rooms.run(id, &title, &prompt);
        Ok(())
    }
}
