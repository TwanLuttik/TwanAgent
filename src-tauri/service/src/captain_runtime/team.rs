//! Later messages to members: steering one at work, or continuing a finished one.

use super::*;
use captain::Early;

const NOTE_CHARS: usize = 8000;
/// Live status of a member waiting for a slot.
pub(super) const QUEUED: &str = "Queued";
/// Wake that continues a member the user wrote to.
pub(super) const RESUME: &str = "member";

/// Whether members of this captain's turn may wait for a slot.
pub(crate) fn queues(id: &str) -> bool {
    active(id).is_some_and(|scope| scope.background && scope.member.is_empty())
}

pub(super) fn reserve(service: &ProjectService, parent: &str, child_id: &str) -> Result<(Conversation, Arc<AtomicBool>)> {
    let child = service.get_conversation(child_id)?;
    let cancel = Arc::new(AtomicBool::new(false));
    sync_slots(&service.data_dir, parent);
    let queued = captain::enlist_member(parent, &child.id, &child.title, cancel.clone());
    let _ = db::put_member(
        &service.data_dir,
        &LiveMember {
            id: child.id.clone(),
            captain_id: parent.into(),
            name: child.title.clone(),
            role: captain::teammate_role(&child),
            status: if queued { QUEUED } else { "Starting" }.into(),
            started_at: db::now_ms(),
        },
    );
    changed(parent);
    Ok((child, cancel))
}

/// Wait for a slot. False when the member was stopped first.
pub(super) fn wait_for_slot(service: &ProjectService, parent: &str, child: &Conversation, cancel: &AtomicBool) -> bool {
    if !captain::is_queued(parent, &child.id) {
        return true;
    }
    while !cancel.load(Ordering::Relaxed) {
        if captain::take_slot(parent, &child.id) {
            let _ = db::put_member(
                &service.data_dir,
                &LiveMember {
                    id: child.id.clone(),
                    captain_id: parent.into(),
                    name: child.title.clone(),
                    role: captain::teammate_role(child),
                    status: "Starting".into(),
                    started_at: db::now_ms(),
                },
            );
            changed(parent);
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

/// The member named by id, or the newest one with that name.
pub(super) fn find(service: &ProjectService, parent: &str, wanted: &str) -> std::result::Result<Conversation, String> {
    if wanted.is_empty() {
        return Err("name is required".into());
    }
    let team = captain::team(service, parent);
    let live = captain::active_members(parent);
    let named = || team.iter().filter(|row| row.title.trim().eq_ignore_ascii_case(wanted));
    let row = team
        .iter()
        .find(|row| row.id == wanted)
        .or_else(|| named().find(|row| live.contains(&row.id)))
        .or_else(|| named().next())
        .ok_or_else(|| {
            let mut names: Vec<&str> = Vec::new();
            for row in &team {
                if !names.contains(&row.title.as_str()) && names.len() < 8 {
                    names.push(&row.title);
                }
            }
            format!("no member named {wanted}. Recent members: {}.", if names.is_empty() { "none".into() } else { names.join(", ") })
        })?;
    service.get_conversation(&row.id).map_err(|error| error.to_string())
}

fn sync_slots(dir: &Path, parent: &str) {
    if let Ok(Some(owner)) = db::get(dir, parent) {
        captain::set_slots(parent, owner.members_at_once());
    }
}

fn room(parent: &str, background: bool) -> bool {
    let limit = captain::slots(parent) + if background { captain::MAX_QUEUED_TEAMMATES } else { 0 };
    captain::active_members(parent).len() < limit
}

impl TurnScope {
    /// `message_member`: steer a working member, or continue a finished one.
    pub(crate) fn message_member(&self, arguments: &str) -> Early {
        let fail = |text: &str| Early::Text(format!("Error: {text}"));
        let args: Value = serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
        let note = clip(field(&args, "message"), NOTE_CHARS);
        if note.is_empty() {
            return fail("message is required");
        }
        let verify = match captain::parse_verify(&args) {
            Ok(verify) => verify,
            Err(error) => return fail(&error),
        };
        let (dir, parent) = (&self.service.data_dir, self.captain.as_str());
        let mut child = match find(&self.service, parent, field(&args, "name")) {
            Ok(child) => child,
            Err(error) => return fail(&error),
        };
        let role = captain::teammate_role(&child);
        if role == "builder" {
            if let Some(held) = self.hold_back(arguments) {
                return Early::Text(held);
            }
        }
        let mut referred = match refs::asked(&self.service, parent, &role, &args) {
            Ok(ids) => ids,
            Err(error) => return fail(&error),
        };
        referred.retain(|id| *id != child.id);
        let author = if self.who.is_empty() { "Captain" } else { self.who.as_str() };
        let _guard = chain_lock();
        if captain::active_members(parent).contains(&child.id) {
            return match db::post_inbox(dir, parent, &child.id, author, &verify::steer(&refs::steer(&note, &referred), &role, &verify)) {
                Ok(()) => Early::Text(format!("{} will read this before their next step.\nMember id: {}", child.title, child.id)),
                Err(error) => fail(&error.to_string()),
            };
        }
        if captain::member_held(parent, &child.id) {
            return fail("that member is still stopping. Try again in a moment, or assign someone new.");
        }
        if self.background && capped_out(dir, parent) {
            return fail("this chain of automatic steps is at its limit. Tell the user where things stand.");
        }
        if !room(parent, self.background) {
            return fail("too many members are already working or waiting.");
        }
        verify::reopen(&mut child, &verify);
        self.continued(&mut child, &args);
        match trim::reopen(&self.service, child, author, &note, &self.permission) {
            Ok(child) => Early::Assigned(child),
            Err(error) => fail(&error.to_string()),
        }
    }

    /// Messages that arrived for this member, as transcript rows.
    pub(crate) fn inbox(&self) -> Vec<Value> {
        if self.member.is_empty() {
            return Vec::new();
        }
        db::take_inbox(&self.service.data_dir, &self.member)
            .into_iter()
            .map(|note| captain::steer_message(&note.author, &note.text))
            .collect()
    }

    /// A message arrived while this member wrote its last reply.
    pub(crate) fn has_inbox(&self) -> bool {
        !self.member.is_empty() && db::has_inbox(&self.service.data_dir, &self.member)
    }
}

/// The user writes to a member. May run outside the process that runs members.
pub(super) fn from_user(dir: &Path, id: &str, member: &str, text: &str) -> Result<Value> {
    let note = clip(text, NOTE_CHARS);
    if member.is_empty() || note.is_empty() {
        return Err(err("say what this member should do"));
    }
    let _guard = chain_lock();
    if db::members(dir, id).iter().any(|row| row.id == member) {
        db::post_inbox(dir, id, member, "", &note)?;
        return Ok(json!({ "ok": true, "delivery": "steered" }));
    }
    db::enqueue(dir, &Wake { captain_id: id.into(), kind: RESUME.into(), source: member.into(), prompt: note, ..Wake::default() })?;
    nudge();
    Ok(json!({ "ok": true, "delivery": "resumed" }))
}

/// Continue the members the user wrote to.
pub(super) fn deliver_resumes(host: &dyn Host, dir: &Path) {
    for wake in db::wakes(dir).unwrap_or_default().into_iter().filter(|wake| wake.kind == RESUME) {
        let (id, member) = (wake.captain_id.as_str(), wake.source.as_str());
        let working = captain::active_members(id).iter().any(|row| row == member);
        // Still winding down. The next tick tries again.
        if !working && captain::member_held(id, member) {
            continue;
        }
        if !db::take_wake(dir, wake.id).unwrap_or(false) {
            continue;
        }
        if working {
            let _ = db::post_inbox(dir, id, member, "", &wake.prompt);
            continue;
        }
        if let Err(error) = resume(host, dir, &wake) {
            let _ = db::log(dir, id, "error", &format!("Couldn't continue that member: {error}"), true);
            children::strand(dir, id);
            host.changed(id);
        }
    }
}

fn resume(host: &dyn Host, dir: &Path, wake: &Wake) -> Result<()> {
    let id = wake.captain_id.as_str();
    let owner = db::get(dir, id)?.filter(|c| !c.remote).ok_or_else(|| err("this captain was removed"))?;
    let service = host.open(&owner).ok_or_else(|| err("the project folder is missing"))?;
    let parent = service.get_conversation(id)?;
    let mut child = service.get_conversation(&wake.source)?;
    if child.kind != "teammate" || child.parent_id.as_deref() != Some(id) {
        return Err(err("that member belongs to another captain"));
    }
    captain::set_slots(id, owner.members_at_once());
    if !room(id, true) {
        return Err(err("too many members are already working or waiting"));
    }
    let permission = {
        let _guard = chain_lock();
        let mut chain = db::chain(dir, id);
        // The user asked, so the captain gets a fresh budget to follow up.
        chain.wakeups = 0;
        if chain.origin.is_empty() {
            chain.origin = "user".into();
        }
        db::set_chain(dir, id, &chain)?;
        children::resume(dir, id)?;
        permission_for(&owner, &parent, &chain.cap)
    };
    verify::reopen(&mut child, "");
    captain::mark(&mut child, autopilot::MARK, false);
    refs::set(&mut child, &[]);
    flow::clear(&mut child);
    picked::mark(None, &mut child, "");
    trim::reopen(&service, child, "", &wake.prompt, &permission)?;
    let (child, cancel) = reserve(&service, id, &wake.source)?;
    if let Err(error) = host.start_member(&owner, &parent, service.clone(), child.clone(), cancel) {
        let text = format!("Failed: {error}");
        let _ = captain::close_teammate(&service, &child.id, &text);
        let _ = captain::post_channel(&service, id, &child.title, &child.id, &text);
        captain::forget_member(id, &child.id);
        db::drop_member(dir, &child.id);
        return Err(error);
    }
    Ok(())
}

/// What the user told this member directly during its latest run, so the captain knows.
pub(super) fn user_notes(service: &ProjectService, child: &str) -> String {
    let Ok(row) = service.get_conversation(child) else {
        return String::new();
    };
    let mut notes: Vec<String> = Vec::new();
    let mut ended = false;
    for message in row.messages.iter().rev() {
        let closing = field(message, "role") == "assistant"
            && !field(message, "content").is_empty()
            && message.get("tool_calls").and_then(Value::as_array).is_none_or(Vec::is_empty);
        if closing {
            if ended || !notes.is_empty() {
                break;
            }
            ended = true;
        } else if field(message, "author_kind") == captain::STEER_USER {
            notes.push(format!("- {}", clip(field(message, "content"), 1500)));
        }
    }
    notes.reverse();
    notes.join("\n")
}
