//! The model a captain runs on. It lives on the conversation, where the composer
//! and background turns both read it. Settings may name another one per member
//! role, for small work, and for automatic wake-ups.

use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelChoice {
    pub model: String,
    pub effort: String,
    pub context_window: Option<u64>,
}

impl ModelChoice {
    pub fn read(req: &Value) -> Result<Self> {
        let model = clip(field(req, "model"), 120);
        if model.is_empty() {
            return Err(err("choose a model"));
        }
        Ok(Self { model, effort: clip(field(req, "effort"), 40), context_window: req["context_window"].as_u64().filter(|v| *v > 0) })
    }

    pub fn of(row: &Conversation) -> Self {
        Self {
            model: row.model.clone().unwrap_or_default().trim().into(),
            effort: row.effort.clone().unwrap_or_default(),
            context_window: row.context_window,
        }
    }

    pub fn put(&self, row: &mut Conversation) {
        row.model = Some(self.model.clone());
        row.effort = Some(self.effort.clone()).filter(|v| !v.is_empty());
        row.context_window = self.context_window;
    }

    pub fn reply(&self) -> Value {
        json!({ "ok": true, "model": self.model, "effort": self.effort, "context_window": self.context_window })
    }

    fn write(&self, store: &Path, id: &str) -> Result<()> {
        crate::store::with_conn(store, |conn| crate::store::set_conversation_model(conn, id, &self.model, &self.effort, self.context_window))
    }
}

/// Choices made while a turn runs. That turn saves the model it started with.
fn held() -> MutexGuard<'static, HashMap<String, ModelChoice>> {
    static HELD: OnceLock<Mutex<HashMap<String, ModelChoice>>> = OnceLock::new();
    lock(HELD.get_or_init(Default::default))
}

/// The model this captain already has. A model fixed in older settings wins, as it does in a turn.
pub fn current_model(owner: &Captain, row: &Conversation) -> ModelChoice {
    let mut now = ModelChoice::of(row);
    let fixed = owner.settings.model.trim();
    if !fixed.is_empty() {
        now.model = fixed.into();
    } else if now.model.is_empty() {
        now.model = owner.settings.last_model.trim().into();
    }
    now
}

/// The choice made during the running turn, which that turn may have written over.
pub(crate) fn held_model(id: &str) -> Option<ModelChoice> {
    held().get(id).cloned()
}

/// Give a captain one model for its messages and its background work.
/// `if_missing` leaves a captain that already has one alone.
pub fn choose_model(dir: &Path, store: &Path, id: &str, req: &Value) -> Result<Value> {
    let choice = ModelChoice::read(req)?;
    let mut owner = db::get(dir, id)?.ok_or_else(|| Error::NotFound("captain not found".into()))?;
    let row = crate::store::with_conn(store, |conn| crate::store::get_conversation_head(conn, id))?;
    if req["if_missing"].as_bool() == Some(true) {
        let now = current_model(&owner, &row);
        if !now.model.is_empty() {
            return Ok(now.reply());
        }
    }
    choice.write(store, id)?;
    if scoped(id) {
        held().insert(id.into(), choice.clone());
    }
    owner.settings.model.clear();
    owner.settings.last_model = choice.model.clone();
    owner.settings.last_effort = choice.effort.clone();
    db::save(dir, &owner)?;
    changed(id);
    Ok(choice.reply())
}

impl ModelChoice {
    pub fn from_request(request: &TurnRequest) -> Self {
        Self { model: request.model.trim().into(), effort: request.effort.clone(), context_window: request.context_window.filter(|v| *v > 0) }
    }

    pub fn apply(&self, request: &mut TurnRequest) {
        if self.model != request.model.trim() {
            request.service_tier.clear();
        }
        request.model = self.model.clone();
        request.effort = self.effort.clone();
        request.context_window = self.context_window;
    }

    fn window(&self) -> u64 {
        crate::providers::registry::budget_window(self.context_window.unwrap_or(0), &self.model)
    }
}

/// Unknown ids would be sent to xAI, so only ids some provider claims count.
fn known(model: &str) -> bool {
    use crate::providers::registry::{custom_route, find_by_prefix, ProviderId};
    custom_route(model).is_some() || find_by_prefix(model) != ProviderId::Xai || model.to_ascii_lowercase().starts_with("grok")
}

/// Keep only usable entries.
pub(super) fn tidy(settings: &mut db::Settings) {
    settings.role_models.retain(|key, row| {
        row.model = clip(&row.model, 120);
        row.effort = clip(&row.effort, 40);
        row.context_window = row.context_window.filter(|v| *v > 0 && !row.model.is_empty());
        db::ROLE_MODEL_KEYS.contains(&key.as_str()) && !(row.model.is_empty() && row.effort.is_empty())
    });
    settings.max_members = settings.max_members.map(|n| n.clamp(1, db::MOST_MEMBERS));
}

/// `base` changed by the setting `key`. None when nothing changes or the model is unknown.
fn over(owner: &Captain, key: &str, base: &ModelChoice) -> Option<ModelChoice> {
    let row = owner.settings.role_models.get(key)?;
    let (model, effort) = (row.model.trim(), row.effort.trim());
    let mut next = base.clone();
    if !model.is_empty() && model != base.model {
        if !known(model) {
            return None;
        }
        next = ModelChoice { model: model.into(), effort: effort.into(), context_window: row.context_window.filter(|v| *v > 0) };
    } else if !effort.is_empty() {
        next.effort = effort.into();
    }
    (next != *base).then_some(next)
}

/// Whether `next` has room for a prompt of `used` tokens.
fn fits(next: &ModelChoice, base: &ModelChoice, used: u64) -> bool {
    let window = next.window();
    next.model == base.model || window == 0 || used < window / 10 * 7
}

pub(super) const SMALL: &str = "small";

fn configured<'a>(owner: &'a Captain, key: &str) -> Option<&'a db::RoleModel> {
    owner.settings.role_models.get(key).filter(|row| !(row.model.trim().is_empty() && row.effort.trim().is_empty()))
}

/// `under` one effort step lower, for small work nobody configured.
fn lighter(owner: &Captain, under: &ModelChoice) -> Option<ModelChoice> {
    if owner.settings.keep_small_effort {
        return None;
    }
    let effort = crate::providers::registry::lower_effort(&under.model, &under.effort)?;
    Some(ModelChoice { effort: effort.into(), ..under.clone() })
}

fn for_member(owner: &Captain, child: &Conversation, base: &ModelChoice) -> Option<ModelChoice> {
    let role = over(owner, &captain::teammate_role(child), base);
    let under = role.clone().unwrap_or_else(|| base.clone());
    let small = match configured(owner, SMALL) {
        _ if !captain::marked(child, SMALL) => None,
        Some(_) => over(owner, SMALL, &under),
        None => lighter(owner, &under),
    };
    small.or(role)
}

/// What a member that already answered ran on.
fn ran_on(child: &Conversation) -> Option<ModelChoice> {
    let model = child.messages.iter().rev().filter(|row| field(row, "role") == "assistant").map(|row| field(row, "model")).find(|m| !m.is_empty())?;
    let mut was = ModelChoice::of(child);
    if was.model != model {
        was = ModelChoice { model: model.into(), effort: String::new(), context_window: None };
    }
    Some(was)
}

/// The models the user chose that bear on this member. Effort is left out,
/// because it follows each pass anyway.
fn chosen_models(owner: &Captain, child: &Conversation, base: &ModelChoice) -> String {
    let named = |key: &str| configured(owner, key).map_or(String::new(), |row| row.model.trim().to_string());
    json!([base.model.trim(), named(&captain::teammate_role(child)), named(SMALL)]).to_string()
}

fn route_key(child: &Conversation) -> String {
    format!("route:{}", child.id)
}

/// A continued member stays on its model, so its history and cache carry over.
/// Only the effort follows this pass.
fn kept(owner: &Captain, child: &Conversation, base: &ModelChoice, was: ModelChoice) -> Option<ModelChoice> {
    let next = for_member(owner, child, base);
    if next.as_ref().unwrap_or(base).model == was.model {
        return next;
    }
    let role = captain::teammate_role(child);
    let small = captain::marked(child, SMALL);
    let names = |key: &str| configured(owner, key).filter(|row| row.model.trim() == was.model);
    let effort_only = |key: &str| configured(owner, key).filter(|row| row.model.trim().is_empty()).map(|row| row.effort.trim().to_string());
    let mut now = if was.model == base.model {
        ModelChoice { effort: effort_only(&role).unwrap_or_else(|| base.effort.clone()), ..base.clone() }
    } else {
        match names(&role).or_else(|| names(SMALL)) {
            Some(row) => ModelChoice { model: was.model.clone(), effort: row.effort.trim().into(), context_window: row.context_window.filter(|v| *v > 0).or(was.context_window) },
            None => was.clone(),
        }
    };
    if small {
        match configured(owner, SMALL) {
            Some(_) => {
                if let Some(effort) = effort_only(SMALL).or_else(|| names(SMALL).map(|row| row.effort.trim().to_string()).filter(|e| !e.is_empty())) {
                    now.effort = effort;
                }
            }
            // An effort left over from an earlier pass may be lowered already.
            None if was.model == base.model || names(&role).is_some() => now = lighter(owner, &now).unwrap_or(now),
            None => {}
        }
    }
    (now != *base).then_some(now)
}

/// The model a member runs on instead of `base`, the captain's. None inherits.
/// A continued member keeps its model only while the user's choices stand.
pub fn member_model(service: &ProjectService, child: &Conversation, base: &ModelChoice) -> Option<ModelChoice> {
    let owner = db::get(&service.data_dir, child.parent_id.as_deref()?).ok()??;
    let used = child.context_usage.as_ref().map_or(0, |u| u.prompt_tokens);
    let unchanged = || db::note::<String>(&service.data_dir, &owner.id, &route_key(child)) == chosen_models(&owner, child, base);
    if let Some(was) = ran_on(child).filter(|was| (was.model == base.model || known(&was.model)) && unchanged()) {
        let next = kept(&owner, child, base, was);
        if next.as_ref().is_none_or(|next| fits(next, base, used)) {
            return next;
        }
    }
    over_checked(for_member(&owner, child, base), base, used)
}

fn over_checked(next: Option<ModelChoice>, base: &ModelChoice, used: u64) -> Option<ModelChoice> {
    next.filter(|next| fits(next, base, used))
}

/// Remember on the member which model it really runs on.
pub(crate) fn record_member_model(service: &ProjectService, child: &mut Conversation, choice: &ModelChoice) {
    if ModelChoice::of(child) != *choice {
        choice.put(child);
        let _ = choice.write(&service.store_dir, &child.id);
    }
}

/// The model a member's next run uses. `base` is the captain's. An earlier run
/// may have left another model on the member, so this one is always recorded.
pub fn member_route(service: &ProjectService, child: &mut Conversation, mut base: ModelChoice, usable: impl Fn(&str) -> bool) -> Fallback {
    if base.model.trim().is_empty() {
        base.model = crate::providers::xai::DEFAULT_MODEL.into();
    }
    if base.context_window.is_none() {
        // A turn that names no window runs in the one stored on the captain.
        let parent = child.parent_id.as_deref().and_then(|id| crate::store::with_conn(&service.store_dir, |conn| crate::store::get_conversation_head(conn, id)).ok());
        base.context_window = parent.and_then(|row| row.context_window).filter(|v| *v > 0);
    }
    let chosen = member_model(service, child, &base).filter(|c| usable(&c.model));
    if let Some(owner) = child.parent_id.as_deref().and_then(|id| db::get(&service.data_dir, id).ok().flatten()) {
        let _ = db::put_note(&service.data_dir, &owner.id, &route_key(child), &chosen_models(&owner, child, &base));
    }
    let route = Fallback::new(base, chosen);
    record_member_model(service, child, &route.now());
    route
}

/// The model for an automatic wake-up. Off unless the user set one. A retry
/// and a context too large for that model stay on the captain's own.
pub(super) fn for_wake(owner: &Captain, row: &Conversation, base: &ModelChoice) -> Option<ModelChoice> {
    let asked = last_prompt(&row.messages);
    if field(asked, "author_kind") != "wake" || field(asked, "content").starts_with(retry::HEAD) {
        return None;
    }
    let used = row.context_usage.as_ref().map_or(0, |u| u.prompt_tokens);
    over_checked(over(owner, "wake", base), base, used)
}

/// The model one turn really runs on, shared by the turn loop and the model
/// call. A chosen model gives way to the inherited one when its first call
/// fails, for example because that provider is signed out. The loop makes that
/// switch, so it can build the prompt again for the other model.
#[derive(Clone)]
pub struct Fallback(Arc<Mutex<Route>>);

struct Route {
    now: ModelChoice,
    /// Only until the first call has shown whether the chosen model works.
    spare: Option<ModelChoice>,
}

impl Fallback {
    pub fn new(base: ModelChoice, chosen: Option<ModelChoice>) -> Self {
        let route = match chosen.filter(|c| *c != base) {
            Some(chosen) => Route { now: chosen, spare: Some(base) },
            None => Route { now: base, spare: None },
        };
        Fallback(Arc::new(Mutex::new(route)))
    }

    pub fn now(&self) -> ModelChoice {
        lock(&self.0).now.clone()
    }

    pub(crate) fn trying(&self) -> bool {
        lock(&self.0).spare.is_some()
    }

    /// Judge the first call. Returns the model to go on with when it changed.
    pub(crate) fn settle(&self, out: &Result<crate::model::Round>, spoke: bool, cancelled: bool) -> Option<ModelChoice> {
        let mut route = lock(&self.0);
        let spare = route.spare.take()?;
        let failed = out.as_ref().map_or(true, |round| round.error.is_some());
        if !failed || spoke || cancelled {
            return None;
        }
        route.now = spare.clone();
        Some(spare)
    }
}

impl Turn {
    /// The model this captain turn runs on. `own` is what the caller would use
    /// when the wake-up has no model of its own.
    pub fn route(&self, request: &TurnRequest, own: ModelChoice, usable: impl Fn(&str) -> bool) -> Fallback {
        let Some(base) = self.base_model() else { return Fallback::new(own, None) };
        let chosen = ModelChoice::from_request(request);
        let mut base = base.clone();
        if base.model.is_empty() {
            base.model = if own.model.is_empty() { crate::providers::xai::DEFAULT_MODEL.into() } else { own.model };
        }
        if base.context_window.is_none() {
            base.context_window = self.scope.service.get_conversation(&self.id).ok().and_then(|row| row.context_window).filter(|v| *v > 0);
        }
        let route = Fallback::new(base, Some(chosen).filter(|c| usable(&c.model)));
        self.follow(&route);
        route
    }

    /// Let the turn loop read and switch this route.
    pub fn follow(&self, route: &Fallback) {
        *lock(&self.scope.extras.route) = Some(route.clone());
    }
}

impl TurnScope {
    pub(crate) fn route(&self) -> Option<Fallback> {
        lock(&self.extras.route).clone()
    }
}

/// Reasoning one model stored can't be replayed to another. Only touched when
/// wake-ups may run on a different model.
pub(crate) fn own_reasoning(rows: &[Value], model: &str) -> Option<Vec<Value>> {
    let foreign = |row: &Value| {
        let by = field(row, "model");
        !by.is_empty() && by != model && row.get("reasoning_items").and_then(Value::as_array).is_some_and(|r| !r.is_empty())
    };
    if !rows.iter().any(foreign) {
        return None;
    }
    Some(rows.iter().cloned().map(|mut row| {
        if foreign(&row) {
            if let Some(map) = row.as_object_mut() {
                map.remove("reasoning_items");
            }
        }
        row
    }).collect())
}

/// Names given while a turn runs, for the same reason.
fn held_titles() -> MutexGuard<'static, HashMap<String, String>> {
    static HELD: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    lock(HELD.get_or_init(Default::default))
}

/// Rename a captain's conversation without touching what a turn writes.
pub(crate) fn retitle(service: &ProjectService, id: &str, title: &str) -> Result<()> {
    crate::store::with_conn(&service.store_dir, |conn| crate::store::set_conversation_title(conn, id, title))?;
    if scoped(id) {
        held_titles().insert(id.into(), title.into());
    } else {
        held_titles().remove(id);
    }
    Ok(())
}

pub(super) fn settle(service: &ProjectService, id: &str) {
    let title = held_titles().remove(id);
    if let Some(title) = title {
        // The profile knows best, in case the desktop renamed it since.
        let owner = db::get(&service.data_dir, id).ok().flatten();
        let title = owner.as_ref().map_or(title, |o| o.name.clone());
        let _ = crate::store::with_conn(&service.store_dir, |conn| crate::store::set_conversation_title(conn, id, &title));
        if let (Some(owner), Some(host)) = (owner, HOST.get().filter(|host| host.data_dir() == service.data_dir)) {
            host.created(&owner);
        }
    }
    let choice = held().remove(id);
    if let Some(choice) = choice {
        let _ = choice.write(&service.store_dir, id);
    }
}
