//! A demo gateway with seeded captains and a scripted model. Debug builds only.

use std::collections::HashSet;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::json;

use super::clean::Cleaner;
use super::models;
use crate::captain_runtime::ModelChoice;
use super::crypto::{self, DeviceGrant, HostCert, Signed, SigningKey};
use super::gateway::{lock, now_ms, Authority, Credentials, Gateway};
use super::net::{Bind, DEFAULT_PORT};
use super::proto::*;

struct Room {
    view: View,
    turn: u64,
    queue: Vec<String>,
}

pub(crate) struct Demo {
    rooms: Arc<Mutex<Vec<Room>>>,
    pace: Duration,
    /// Extra steps a turn spends on its command.
    hold: u32,
    book: Arc<Mutex<super::demo_settings::Book>>,
}

struct Shelf<'a> {
    demo: &'a Demo,
    rooms: &'a mut Vec<Room>,
}

impl Shelf<'_> {
    fn room(&mut self, id: &str) -> Option<&mut Room> {
        self.rooms.iter_mut().find(|r| r.view.captain.id == id)
    }
}

impl super::demo_settings::Rooms for Shelf<'_> {
    fn get(&self, id: &str) -> Option<(Captain, ModelChoice)> {
        self.rooms.iter().find(|r| r.view.captain.id == id).map(|r| (r.view.captain.clone(), chosen(&r.view)))
    }
    fn add(&mut self, captain: Captain, model: Option<ModelChoice>) {
        let model = model.map(|m| models::shown(&Cleaner::default(), &m));
        self.rooms.push(Room { view: View { captain, model, ..Default::default() }, turn: 0, queue: Vec::new() });
    }
    fn look(&mut self, id: &str, name: Option<String>, color: Option<String>, seed: Option<i64>) {
        let Some(r) = self.room(id) else { return };
        let c = &mut r.view.captain;
        if let Some(n) = name {
            c.name = n;
        }
        if let Some(k) = color {
            c.color = super::map::color(&k);
            c.color_id = super::map::color_id(&k);
        }
        if let Some(s) = seed {
            c.seed = s;
        }
    }
    fn run(&mut self, id: &str, title: &str, prompt: &str) {
        let demo = self.demo;
        let Some(r) = self.room(id) else { return };
        if r.view.live.running {
            r.queue.push(prompt.into());
            return;
        }
        demo.start(r, prompt);
        if let Some(m) = r.view.messages.last_mut() {
            *m = msg("system", "TwanAgent", &format!("**Routine: {title}**\n\n{prompt}"), now_ms());
        }
        settle(&mut r.view);
    }
}

fn msg(role: &str, author: &str, text: &str, at: i64) -> Message {
    Message { id: crypto::random_id("m"), role: role.into(), author: author.into(), text: text.into(), at, ..Default::default() }
}

fn tool(name: &str, label: &str, status: &str) -> Tool {
    Tool { name: name.into(), label: label.into(), status: status.into() }
}

fn room(id: &str, name: &str, project: &str, color: &str, seed: i64) -> Room {
    let captain = Captain { id: id.into(), name: name.into(), project: project.into(), avatar: "wave".into(), color: color.into(), seed, status: "idle".into(), updated_at: now_ms() - seed * 60_000, ..Default::default() };
    let model = models::shown(&Cleaner::default(), &ModelChoice { model: "grok-4.7".into(), effort: "high".into(), context_window: Some(256_000) });
    Room { view: View { captain, model: Some(model), ..Default::default() }, turn: 0, queue: Vec::new() }
}

fn chosen(v: &View) -> ModelChoice {
    let m = v.model.clone().unwrap_or_default();
    ModelChoice { model: m.model, effort: m.effort, context_window: m.context_window }
}

fn settle(v: &mut View) {
    let active = v.members.iter().filter(|m| m.status == "working" || m.status == "queued").count();
    let c = &mut v.captain;
    c.approvals = v.approvals.len();
    c.members_active = active;
    let (s, t) = if !v.approvals.is_empty() {
        ("needs_you", "Needs your approval".to_string())
    } else if v.choice.is_some() {
        ("needs_you", "Has a question for you".into())
    } else if v.live.running {
        ("working", v.live.status.clone())
    } else if active > 0 {
        ("working", format!("{active} member working"))
    } else {
        ("idle", String::new())
    };
    c.status = s.into();
    c.status_text = t;
    if let Some(m) = v.messages.iter().rev().find(|m| !m.text.is_empty()) {
        c.preview = crate::captain_plan::cut(&m.text.replace(['*', '`', '#'], "").replace('\n', " "), 140);
        c.updated_at = m.at;
    }
}

impl Demo {
    pub fn new(pace: Duration) -> Self {
        let now = now_ms();
        let ago = |min: i64| now - min * 60_000;
        let mut a = room("demo-atlas", "Atlas", "storefront", "#346bf1", 11);
        let plan = Plan {
            title: "Speed up checkout".into(),
            steps: [("Find the slow query", "done", Some("Scout")), ("Add an index", "active", Some("Index fix")), ("Measure again", "todo", None)]
                .into_iter()
                .map(|(t, s, m)| Step { text: t.into(), status: s.into(), member: m.map(Into::into) })
                .collect(),
        };
        a.view.messages = (0..60).map(|i| msg(if i % 2 == 0 { "user" } else { "captain" }, if i % 2 == 0 { "You" } else { "Atlas" }, &format!("Earlier note {}", i + 1), ago(600 - i))).collect();
        a.view.messages.extend([
            Message { images: vec![Image { id: "demo-brief".into(), name: "brief.md".into(), file: true, doc_id: "demo-doc-brief".into(), ..Default::default() }], ..msg("user", "You", "Checkout feels slow. Can you look into it?", ago(20)) },
            Message { tools: vec![tool("run_command", "Check recent deploys", "done"), tool("assign", "Assign Scout", "done")], ..msg("captain", "Atlas", "I sent a scout to profile the checkout path. Background is in `docs/checkout.md` and the [index plan](docs/plans/index.md#rollout).", ago(19)) },
            Message { card: Some(Card { kind: "plan".into(), title: plan.title.clone(), data: json!(plan) }), ..msg("captain", "Atlas", "", ago(18)) },
            msg("member", "Scout", "The orders lookup scans the whole table.\n\n- `orders.customer_id` has no index\n- p95 is **1.8s**", ago(12)),
            Message { card: Some(Card { kind: "stats".into(), title: "Checkout today".into(), data: json!({"kind":"stats","title":"Checkout today","stats":[{"label":"p95","value":"1.8s","change":"+40%","tone":"bad"},{"label":"Orders","value":"2,340","tone":"neutral"}]}) }), ..msg("captain", "Atlas", "", ago(11)) },
            Message { card: Some(Card { kind: "chart".into(), title: "p95 latency".into(), data: json!({"kind":"chart","title":"p95 latency","chart":"line","unit":"ms","points":[{"label":"Mon","value":900},{"label":"Tue","value":1100},{"label":"Wed","value":1500},{"label":"Thu","value":1800}]}) }), ..msg("captain", "Atlas", "", ago(11)) },
            Message { card: Some(Card { kind: "files".into(), title: "Worth reading".into(), data: json!({"kind":"files","title":"Worth reading","files":[{"path":"README.md","note":"How to run the shop"},{"path":"docs/checkout.md"}]}) }), ..msg("captain", "Atlas", "", ago(10)) },
        ]);
        super::demo_docs::fill("demo-atlas", "", &mut a.view.messages);
        a.view.plan = Some(plan);
        a.view.members = vec![
            Member { id: "mem-2".into(), name: "Index fix".into(), role: "builder".into(), status: "working".into(), goal: "Speed up checkout".into(), activity: "Waiting for approval".into(), started_at: ago(8), ended_at: None },
            Member { id: "mem-1".into(), name: "Scout".into(), role: "scout".into(), status: "done".into(), goal: "Speed up checkout".into(), activity: "The orders lookup scans the whole table.".into(), started_at: ago(19), ended_at: Some(ago(12)) },
        ];
        a.view.approvals = vec![Approval { id: "ap-1".into(), who: "Index fix".into(), member_id: Some("mem-2".into()), title: "Run a command".into(), detail: "npm run migrate -- --env staging".into(), at: ago(3), desktop_only: false }];
        a.view.captain.unread = true;

        let mut b = room("demo-nova", "Nova", "website", "#e8548a", 27);
        b.view.messages = vec![
            Message { images: vec![Image { id: "demo-shot".into(), name: "landing.png".into(), width: 960, height: 600, ..Default::default() }], ..msg("user", "You", "Review the new landing page.", ago(90)) },
            Message { card: Some(Card { kind: "findings".into(), title: "Review findings".into(), data: json!({"kind":"findings","title":"Review findings","action":"Fix","findings":[{"title":"Hero image has no alt text","severity":"medium","path":"src/Hero.tsx:14"},{"title":"Footer links fail contrast","detail":"Ratio is 3.1:1 in dark mode.","severity":"high"}]}) }), ..msg("captain", "Nova", "", ago(80)) },
            Message { card: Some(Card { kind: "files".into(), title: "Files to touch".into(), data: json!({"kind":"files","title":"Files to touch","files":[{"path":"src/Hero.tsx","note":"Add alt text"},{"path":"src/theme.css"}]}) }), ..msg("captain", "Nova", "", ago(80)) },
            msg("captain", "Nova", "Which fix should go first?", ago(79)),
        ];
        b.view.choice = Some(Choice {
            id: "q-1".into(),
            question: "Which fix should go first?".into(),
            options: vec![ChoiceOption { label: "Contrast".into(), detail: Some("Affects every page".into()) }, ChoiceOption { label: "Alt text".into(), detail: None }],
            multiple: false,
            recommended: Some("Contrast".into()),
        });

        let mut c = room("demo-juno", "Juno", "api", "#2ea870", 5);
        c.view.messages = vec![
            msg("system", "TwanAgent", "**Routine: Nightly check**\n\nRun the smoke tests.", ago(300)),
            Message { suggestions: vec!["Show the details".into(), "Run it again".into()], ..msg("captain", "Juno", "All 48 smoke tests passed.", ago(290)) },
        ];
        c.view.captain.color = super::map::color("tide");
        c.view.captain.color_id = super::map::color_id("tide");
        let mut d = room("demo-juno-child", "Flaky login test", "api", "#26b0c4", 8);
        d.view.captain.parent_id = Some("demo-juno".into());
        d.view.captain.child_phase = Some("active".into());
        d.view.messages = vec![msg("system", "TwanAgent", "A credential is needed. Provide it in TwanAgent on your desktop.", ago(200))];

        let mut rooms = vec![a, b, c, d];
        for r in &mut rooms {
            settle(&mut r.view);
        }
        let book = super::demo_settings::Book::new(&["storefront", "website", "api"], "demo-atlas");
        Self { rooms: Arc::new(Mutex::new(rooms)), pace, hold: 0, book: Arc::new(Mutex::new(book)) }
    }

    /// Other captains for the relayed server. The phone shows each id once.
    #[cfg(debug_assertions)]
    fn remote(pace: Duration) -> Self {
        let mut r = room("demo-orion", "Orion", "release", &super::map::color("aurora"), 3);
        r.view.captain.color_id = super::map::color_id("aurora");
        r.view.messages = vec![msg("captain", "Orion", "The nightly build on the server is green. Details are in `docs/nightly.md`.", now_ms() - 45 * 60_000)];
        super::demo_docs::fill("demo-orion", "", &mut r.view.messages);
        settle(&mut r.view);
        let book = super::demo_settings::Book::new(&["release", "infra"], "demo-orion");
        Self { rooms: Arc::new(Mutex::new(vec![r])), pace, hold: 0, book: Arc::new(Mutex::new(book)) }
    }

    /// Rewrite the oldest message, which forces a reset on open clients.
    #[cfg(debug_assertions)]
    fn rewrite(&self) {
        for r in lock(&self.rooms).iter_mut() {
            if let Some(m) = r.view.messages.first_mut() {
                m.text.push_str(" (edited)");
            }
        }
    }

    fn start(&self, r: &mut Room, text: &str) {
        r.turn += 1;
        r.view.choice = None;
        r.view.messages.push(msg("user", "You", text, now_ms()));
        r.view.live = Live { running: true, status: "Thinking".into(), ..Default::default() };
        let (rooms, id, turn, pace, hold, book) = (self.rooms.clone(), r.view.captain.id.clone(), r.turn, self.pace, self.hold, self.book.clone());
        let reply = format!("This is a scripted reply to **{}**.\n\nI checked the project and everything looks ready. Ask me anything else to see another live turn.", text.chars().take(80).collect::<String>());
        std::thread::spawn(move || {
            let step = |f: &mut dyn FnMut(&mut Room)| -> bool {
                std::thread::sleep(pace);
                let mut all = lock(&rooms);
                match all.iter_mut().find(|r| r.view.captain.id == id && r.turn == turn) {
                    Some(r) => {
                        f(r);
                        settle(&mut r.view);
                        true
                    }
                    None => false,
                }
            };
            let t = tool("run_command", "Check the project", "running");
            if !step(&mut |r| r.view.live = Live { running: true, status: "Running a command".into(), text: String::new(), tools: vec![t.clone()], ..Default::default() }) {
                return;
            }
            for _ in 0..hold {
                if !step(&mut |_| {}) {
                    return;
                }
            }
            for word in reply.split_inclusive(' ') {
                if !step(&mut |r| {
                    r.view.live.status = "Writing a reply".into();
                    r.view.live.tools.clear();
                    r.view.live.text.push_str(word);
                }) {
                    return;
                }
            }
            let mut next = String::new();
            step(&mut |r| {
                let name = r.view.captain.name.clone();
                r.view.messages.push(Message { tools: vec![tool("run_command", "Check the project", "done")], suggestions: vec!["Thanks".into(), "Tell me more".into()], ..msg("captain", &name, &reply, now_ms()) });
                r.view.live = Live::default();
                r.view.captain.unread = true;
                next = std::mem::take(&mut r.queue).join("\n\n");
            });
            if !next.is_empty() {
                let demo = Demo { rooms: rooms.clone(), pace, hold, book };
                let mut all = lock(&rooms);
                if let Some(r) = all.iter_mut().find(|r| r.view.captain.id == id) {
                    demo.start(r, &next);
                    settle(&mut r.view);
                }
            }
        });
    }
}

fn finish(m: &mut Member, status: &str, activity: &str) {
    m.status = status.into();
    m.activity = activity.into();
    m.ended_at = Some(now_ms());
}

impl Backend for Demo {
    fn call(&self, call: Call) -> RpcResult<Reply> {
        let mut all = lock(&self.rooms);
        if let Call::Settings { ask } = call {
            let mut book = lock(&self.book);
            let mut shelf = Shelf { demo: self, rooms: &mut all };
            return Ok(Reply::Settings(Box::new(super::settings::handle(&mut book.desk(&mut shelf), ask)?)));
        }
        let id = match &call {
            Call::Settings { .. } => unreachable!(),
            Call::Captains => {
                let mut list: Vec<Captain> = all.iter().map(|r| r.view.captain.clone()).collect();
                list.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
                return Ok(Reply::Captains(list));
            }
            Call::View { captain_id } | Call::Live { captain_id } | Call::Send { captain_id, .. } | Call::Stop { captain_id, .. }
            | Call::Approve { captain_id, .. } | Call::Choose { captain_id, .. } | Call::Seen { captain_id } | Call::Member { captain_id, .. } | Call::Image { captain_id, .. } | Call::Doc { captain_id, .. } | Call::Models { captain_id } | Call::SetModel { captain_id, .. } => captain_id.clone(),
        };
        let r = all.iter_mut().find(|r| r.view.captain.id == id).ok_or_else(|| RpcError::not_found("Captain not found."))?;
        let reply = match call {
            Call::Captains | Call::Settings { .. } => unreachable!(),
            Call::View { .. } => Reply::View(Box::new(r.view.clone())),
            Call::Live { .. } => Reply::Live(r.view.live.clone()),
            Call::Image { image_id, full, .. } => {
                if !r.view.messages.iter().any(|m| m.images.iter().any(|i| i.id == image_id && !i.file)) {
                    return Err(RpcError::not_found("This image is no longer available."));
                }
                use base64::Engine;
                let data = base64::engine::general_purpose::STANDARD.encode(super::images::sample(960, 600));
                return Ok(Reply::Image(super::images::load(std::path::Path::new(""), &json!({"dataUrl": format!("data:image/png;base64,{data}")}), &[], full)?));
            }
            Call::Doc { doc_id, member_id, .. } => {
                let member = member_id.unwrap_or_default();
                if !member.is_empty() && !r.view.members.iter().any(|m| m.id == member) {
                    return Err(super::docs::missing());
                }
                return Ok(Reply::Doc(Box::new(super::demo_docs::open(&id, &doc_id, &member, now_ms() - 3_600_000)?)));
            }
            Call::Models { .. } => return Ok(Reply::Models(Box::new(models::listing(&Cleaner::default(), &models::demo(), &chosen(&r.view))))),
            Call::SetModel { model, effort, context_window, .. } => {
                let c = Cleaner::default();
                let now = models::shown(&c, &models::resolve(&c, &models::demo(), &chosen(&r.view), &model, effort.as_deref(), context_window)?);
                r.view.model = Some(now.clone());
                Reply::Model(now)
            }
            Call::Send { text, .. } => {
                let queued = r.view.live.running;
                if queued { r.queue.push(text) } else { self.start(r, &text) }
                Reply::Sent { queued }
            }
            Call::Choose { choice_id, text, .. } => {
                if r.view.choice.as_ref().is_none_or(|c| c.id != choice_id) {
                    return Err(RpcError::conflict("This question was already answered."));
                }
                self.start(r, &text);
                Reply::Done
            }
            Call::Stop { member_id, .. } => {
                if let Some(m) = &member_id {
                    if !r.view.members.iter().any(|x| x.id == *m) {
                        return Err(RpcError::not_found("Member not found."));
                    }
                } else {
                    r.turn += 1;
                    r.queue.clear();
                    r.view.live = Live::default();
                }
                for m in r.view.members.iter_mut().filter(|m| m.ended_at.is_none() && member_id.as_ref().is_none_or(|id| *id == m.id)) {
                    finish(m, "stopped", "Stopped");
                }
                r.view.approvals.retain(|a| member_id.is_some() && a.member_id != member_id);
                Reply::Done
            }
            Call::Approve { approval_id, allow, .. } => {
                let at = r.view.approvals.iter().position(|a| a.id == approval_id).ok_or_else(|| RpcError::conflict("This approval is no longer waiting."))?;
                if allow && r.view.approvals[at].desktop_only {
                    return Err(review_on_desktop());
                }
                let a = r.view.approvals.remove(at);
                r.view.messages.push(msg("system", &a.who, &format!("{}: {}: {}", a.who, if allow { "Approved" } else { "Denied" }, a.detail), now_ms()));
                if let Some(m) = r.view.members.iter_mut().find(|m| Some(&m.id) == a.member_id.as_ref()) {
                    finish(m, "done", if allow { "Index added." } else { "Left the database unchanged." });
                }
                Reply::Done
            }
            Call::Seen { .. } => {
                r.view.captain.unread = false;
                Reply::Done
            }
            Call::Member { member_id, .. } => {
                let m = r.view.members.iter().find(|m| m.id == member_id).cloned().ok_or_else(|| RpcError::not_found("Member not found."))?;
                let mut messages = vec![msg("captain", &r.view.captain.name, &format!("Please help with: {}. Start from `docs/checkout.md`.", m.goal), m.started_at)];
                super::demo_docs::fill(&id, &member_id, &mut messages);
                messages.push(Message { tools: vec![tool("read_file", "Read orders.sql", "done")], ..msg("member", &m.name, "", m.started_at) });
                let live = match m.ended_at {
                    Some(end) => {
                        messages.push(msg("member", &m.name, &m.activity, end));
                        Live::default()
                    }
                    None => Live { running: true, status: m.activity.clone(), ..Default::default() },
                };
                Reply::Member(Box::new(MemberView { member: m, messages, live }))
            }
        };
        settle(&mut r.view);
        Ok(reply)
    }
}

/// In-memory trust for the demo and for tests.
pub(crate) struct MemoryTrust {
    pub owner: SigningKey,
    owner_seed: [u8; 32],
    seed: [u8; 32],
    cert: Signed,
    pub id: String,
    pub pairs: bool,
    pub revoked: Mutex<HashSet<String>>,
    pub gateway: OnceLock<Gateway>,
    pub relay: Option<Arc<dyn Backend>>,
    pub devices: Mutex<Vec<String>>,
    pub extra: Mutex<Vec<Host>>,
    /// Endpoints this host claims to have learned.
    learned: Mutex<Vec<String>>,
    pub usage: Option<Arc<dyn super::usage::Usage>>,
}

impl MemoryTrust {
    pub fn new(pairs: bool, relay: Option<Arc<dyn Backend>>) -> Self {
        Self::under(crypto::random::<32>(), pairs, relay)
    }

    fn under(owner_seed: [u8; 32], pairs: bool, relay: Option<Arc<dyn Backend>>) -> Self {
        let owner = SigningKey::from_seed(&owner_seed).expect("key");
        let seed = crypto::random::<32>();
        let key = SigningKey::from_seed(&seed).expect("key");
        let id = crypto::random_id("host");
        let (kind, name) = if pairs { ("desktop", "Demo desktop") } else { ("server", "Direct server") };
        let cert = Signed::seal("host", &HostCert { v: 1, host_id: id.clone(), name: name.into(), kind: kind.into(), key: key.public_b64(), issued_at: now_ms() }, &owner);
        Self { owner, owner_seed, seed, cert, id, pairs, revoked: Mutex::default(), gateway: OnceLock::new(), relay, devices: Mutex::default(), extra: Mutex::default(), learned: Mutex::default(), usage: pairs.then(|| Arc::new(super::demo_usage::DemoUsage::new()) as Arc<dyn super::usage::Usage>) }
    }

    /// A stand-in key for hosts that are only reached through the relay.
    fn other_key(&self) -> String {
        crypto::b64(&crypto::sha256(&[&self.owner_seed, b"other"]))
    }

    pub fn issue(&self, key: &str, name: &str) -> Signed {
        Signed::seal("device", &DeviceGrant { v: 1, device_id: crypto::random_id("dev"), name: name.into(), key: key.into(), scope: crypto::SCOPE.into(), issued_at: now_ms() }, &self.owner)
    }
}

impl Authority for MemoryTrust {
    fn credentials(&self) -> Option<Credentials> {
        Some(Credentials { owner: self.owner.public(), cert: self.cert.clone(), key: SigningKey::from_seed(&self.seed)? })
    }
    fn revoked(&self, id: &str) -> bool {
        lock(&self.revoked).contains(id)
    }
    fn leave(&self, id: &str) -> Result<(), String> {
        lock(&self.revoked).insert(id.into());
        Ok(())
    }
    fn hosts(&self) -> Vec<Host> {
        let cert = self.cert.host(&self.owner.public()).expect("own certificate");
        let mut endpoints = self.gateway.get().map(Gateway::endpoints).unwrap_or_default();
        endpoints.extend(lock(&self.learned).iter().cloned());
        let mut out = vec![Host { id: self.id.clone(), name: cert.name, kind: cert.kind, endpoints, relay: false, key: cert.key }];
        if self.relay.is_some() {
            out.push(Host { id: "demo-relay".into(), name: "Demo server".into(), kind: "server".into(), endpoints: vec![], relay: true, key: self.other_key() });
        }
        out.extend(lock(&self.extra).iter().cloned());
        out
    }
    fn grant(&self, key: &str, name: &str, _platform: &str) -> Result<Signed, String> {
        let grant = self.issue(key, name);
        if let Some(d) = grant.device(&self.owner.public()) {
            lock(&self.devices).push(d.device_id);
        }
        Ok(grant)
    }
    fn pairs(&self) -> bool {
        self.pairs
    }
    fn usage(&self) -> Option<Arc<dyn super::usage::Usage>> {
        self.usage.clone()
    }
    fn relay(&self, host: &str, _device: &str) -> Option<Arc<dyn Backend>> {
        self.relay.clone().filter(|_| host == "demo-relay")
    }
}

/// `twanagent-server mobile-demo [--port N] [--bind IP] [--pace MS] [--control]`
#[cfg(debug_assertions)]
pub fn main(mut args: impl Iterator<Item = String>) -> u8 {
    let mut port = DEFAULT_PORT;
    let mut ip: IpAddr = [127, 0, 0, 1].into();
    let mut pace = Duration::from_millis(120);
    let mut control = false;
    while let Some(arg) = args.next() {
        if arg == "--control" {
            control = true;
            continue;
        }
        let value = args.next().unwrap_or_default();
        let ok = match arg.as_str() {
            "--port" => value.parse().map(|p| port = p).is_ok(),
            "--bind" => value.parse().map(|i| ip = i).is_ok(),
            "--pace" => value.parse().map(|p| pace = Duration::from_millis(p)).is_ok(),
            _ => false,
        };
        if !ok {
            eprintln!("usage: twanagent-server mobile-demo [--port 8742] [--bind 127.0.0.1] [--pace 120] [--control]");
            return 2;
        }
    }
    let (relay, scratch): (Arc<dyn Backend>, Option<std::path::PathBuf>) = if control {
        match super::demo_real::start(pace) {
            Ok((real, dir)) => (Arc::new(real), Some(dir)),
            Err(e) => {
                eprintln!("{e}");
                return 1;
            }
        }
    } else {
        (Arc::new(Demo::remote(pace)), None)
    };
    let trust = Arc::new(MemoryTrust::new(true, Some(relay)));
    let demo = Arc::new(Demo { hold: if control { 20 } else { 0 }, ..Demo::new(pace) });
    let gateway = Gateway::new(trust.clone(), demo.clone());
    let _ = trust.gateway.set(gateway.clone());
    gateway.start(Bind::Fixed(ip), port);
    if gateway.endpoints().is_empty() {
        eprintln!("{}", gateway.error());
        return 1;
    }
    println!("Demo gateway on {}", gateway.endpoints().join(", "));
    println!("Owner fingerprint {}", crypto::fingerprint(&trust.owner.public()));
    if control {
        let (trust, gateway) = (trust.clone(), gateway.clone());
        // A second gateway of the same owner, reached directly.
        let direct = Arc::new(MemoryTrust::under(trust.owner_seed, false, None));
        let side = Gateway::new(direct.clone(), Arc::new(Demo::remote(pace)));
        let _ = direct.gateway.set(side.clone());
        side.start(Bind::Fixed(ip), 0);
        std::thread::spawn(move || {
            for line in std::io::stdin().lines().map_while(Result::ok) {
                match line.trim() {
                    "direct" => lock(&trust.extra).push(direct.hosts().remove(0)),
                    "mispin" => {
                        let mut h = direct.hosts().remove(0);
                        h.key = trust.other_key();
                        *lock(&trust.extra) = vec![h];
                    }
                    "refuse" => {
                        for id in lock(&trust.devices).iter() {
                            lock(&direct.revoked).insert(id.clone());
                            side.drop_device(id);
                        }
                    }
                    "accept" => lock(&direct.revoked).clear(),
                    "drop" => lock(&trust.extra).clear(),
                    "revoke" => {
                        for id in lock(&trust.devices).drain(..) {
                            lock(&trust.revoked).insert(id.clone());
                            gateway.drop_device(&id);
                        }
                    }
                    "host" => lock(&trust.extra).push(Host { id: "demo-extra".into(), name: "Extra server".into(), kind: "server".into(), endpoints: vec![], relay: false, key: trust.other_key() }),
                    "rewrite" => demo.rewrite(),
                    "learn" => lock(&trust.learned).push("ws://127.0.0.2:8742/mobile/v1".into()),
                    word @ ("approve" | "decline") => {
                        if let Some(r) = gateway.join_request() {
                            let _ = gateway.answer_join(&r.id, word == "approve");
                        }
                    }
                    "quit" => break,
                    other => eprintln!("unknown command {other}"),
                }
                println!("ok {}", line.trim());
            }
            if let Some(dir) = scratch {
                let _ = std::fs::remove_dir_all(dir);
            }
            std::process::exit(0);
        });
    }
    let (mut asked, mut since) = (String::new(), std::time::Instant::now());
    loop {
        if let Some(r) = gateway.join_request() {
            if r.id != asked {
                println!("Join code {} for {}", r.code, r.name);
                (asked, since) = (r.id.clone(), std::time::Instant::now());
            }
            // There is nobody at this desktop, so it approves by itself.
            if !control && r.phase == "asking" && since.elapsed() > Duration::from_secs(3) {
                let _ = gateway.answer_join(&r.id, true);
            }
        }
        if !gateway.offering() {
            match gateway.offer("Demo owner") {
                Ok(p) => println!("Pairing link (single use, 5 minutes):\n{}", p.link),
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(if control { 50 } else { 500 }));
    }
}
