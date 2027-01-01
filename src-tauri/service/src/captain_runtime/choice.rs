//! The model a captain runs on. It lives on the conversation, where the composer
//! and background turns both read it.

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

pub(super) fn settle(service: &ProjectService, id: &str) {
    let choice = held().remove(id);
    if let Some(choice) = choice {
        let _ = choice.write(&service.store_dir, id);
    }
}
