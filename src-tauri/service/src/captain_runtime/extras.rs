//! Optional arguments on the tools that start work, and what one turn keeps for them.

use super::*;

#[derive(Default)]
pub(super) struct Extras {
    /// The captain's own model when this wake-up runs on another.
    pub(super) base: Option<ModelChoice>,
    /// Earlier turns of this conversation may have run on another model.
    pub(super) mixed: bool,
    /// The model this turn really runs on.
    pub(super) route: Mutex<Option<Fallback>>,
    pub(super) edits: Mutex<tiny::Spent>,
    /// Findings the user picked for this work.
    pub(super) pick: Option<picked::Pick>,
    /// The batch this turn's `wait_all` members share.
    pub(super) batch: OnceLock<String>,
    /// This member was handed others' work.
    pub(super) referred: bool,
    /// The part of the chat a routine run reads.
    pub(super) lean: Option<upkeep::Lean>,
}

pub(super) fn flag(args: &Value, key: &str) -> bool {
    match &args[key] {
        Value::Bool(on) => *on,
        Value::String(text) => text.trim().eq_ignore_ascii_case("true"),
        _ => false,
    }
}

pub(super) fn switch(description: &str) -> Value {
    json!({ "type": "boolean", "description": description })
}

pub(super) const SMALL_HELP: &str = "Optional. True for small, simple work, which then runs cheaper.";
pub(super) const SMALL_AGAIN: &str = "Optional. True when this pass is small and simple. The member keeps its model.";

impl Turn {
    /// The captain's own model, when this wake-up runs on another one.
    pub fn base_model(&self) -> Option<&ModelChoice> {
        self.scope.extras.base.as_ref()
    }
}

impl TurnScope {
    /// A wake-up on another model leaves the captain's own on the conversation.
    pub(crate) fn borrowed_model(&self) -> bool {
        self.extras.base.is_some()
    }

    pub(crate) fn mixed_models(&self) -> bool {
        self.extras.mixed
    }

    /// Marks from the `assign` call that created `child`.
    pub(crate) fn assigned(&self, child: &mut Conversation, args: &Value) -> Result<()> {
        let small = flag(args, "small");
        if small {
            captain::mark(child, choice::SMALL, true);
        }
        let last = autopilot::may_finish(self, args);
        if last {
            captain::mark(child, autopilot::MARK, true);
        }
        let picked = picked::mark(self.extras.pick.as_ref(), child, field(args, "task"));
        let ids = refs::asked(&self.service, &self.captain, &captain::teammate_role(child), args).unwrap_or_default();
        let referred = refs::set(child, &ids);
        let batched = self.flow_marks(child, args);
        let mut marked = changes::mark(child, args) || small || last || picked || referred || batched;
        if !refs::names(args, flow::AFTER).is_empty() {
            let deps = refs::resolve(&self.service, &self.captain, args, flow::AFTER).unwrap_or_default();
            marked |= flow::inherit(child, &deps);
        }
        if marked {
            self.service.save_conversation(child)?;
        }
        Ok(())
    }

    /// Marks for the next pass of a continued member. The caller saves it.
    pub(super) fn continued(&self, child: &mut Conversation, args: &Value) {
        changes::mark(child, args);
        let ids = refs::asked(&self.service, &self.captain, &captain::teammate_role(child), args).unwrap_or_default();
        refs::set(child, &ids);
        self.flow_marks(child, args);
        picked::mark(self.extras.pick.as_ref(), child, field(args, "message"));
        captain::mark(child, choice::SMALL, flag(args, "small"));
        captain::mark(child, autopilot::MARK, autopilot::may_finish(self, args));
    }
}
