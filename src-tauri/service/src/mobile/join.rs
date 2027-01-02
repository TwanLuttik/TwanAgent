//! Pairing by address: both screens show a code and both users agree.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message as Frame;

use super::super::clean::Cleaner;
use super::super::crypto::{self, Channel};
use super::{clean_name, lock, now_ms, ready, refuse, Admitted, Bucket, Denial, Gateway, Inner, Socket, HANDSHAKE, INVALID, MAX_HELLO};

const ATTEMPTS: u32 = 5;
const WAIT_MS: i64 = 2 * 60 * 1000;

const CLOSED: Denial = ("expired", "Pairing isn't open. Choose Pair a phone in TwanAgent on your computer.");
const CANCELLED: Denial = ("cancelled", "Pairing was closed on the computer.");
const LATE: Denial = ("expired", "Pairing took too long. Try again.");
const DECLINED: Denial = ("declined", "This request was declined on the computer.");

#[derive(Deserialize)]
pub(super) struct Ask {
    key: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    platform: String,
    commit: String,
    sig: String,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
enum Step {
    JoinReveal { nonce: String },
    JoinConfirm,
    JoinCancel,
}

/// What the desktop shows while a phone waits.
#[derive(Debug, Clone, Serialize)]
pub struct JoinRequest {
    pub id: String,
    pub name: String,
    pub platform: String,
    /// Address the request came from.
    pub from: String,
    pub code: String,
    pub expires_at: i64,
    /// `asking`, or `approved` while the phone still has to confirm.
    pub phase: &'static str,
}

#[derive(Clone, Copy, PartialEq)]
enum Answer {
    Open,
    Yes,
    No,
}

pub(super) struct Waiting {
    shown: JoinRequest,
    answer: watch::Sender<Answer>,
}

impl Gateway {
    /// The request waiting for the user, once its code is known.
    pub fn join_request(&self) -> Option<JoinRequest> {
        let st = lock(&self.0.state);
        let w = st.offer.as_ref()?.join.as_ref()?;
        (!w.shown.code.is_empty() && *w.answer.borrow() != Answer::No).then(|| w.shown.clone())
    }

    /// The desktop user's answer to request `id`.
    pub fn answer_join(&self, id: &str, allow: bool) -> Result<(), String> {
        {
            let mut st = lock(&self.0.state);
            let w = st
                .offer
                .as_mut()
                .and_then(|o| o.join.as_mut())
                .filter(|w| w.shown.id == id && !w.shown.code.is_empty() && w.shown.expires_at > now_ms() && *w.answer.borrow() != Answer::No)
                .ok_or("That pairing request is no longer waiting.")?;
            if allow {
                w.shown.phase = "approved";
            }
            w.answer.send_replace(if allow { Answer::Yes } else { Answer::No });
        }
        self.0.authority.join_changed();
        Ok(())
    }
}

pub(super) struct Ticket {
    inner: Arc<Inner>,
    offer: u64,
    id: String,
    t: [u8; 32],
    owner: [u8; 32],
    host: [u8; 32],
    device: [u8; 32],
    commit: [u8; 32],
    secret: [u8; 32],
    name: String,
    platform: String,
    identity_name: String,
    expires_at: i64,
    answer: watch::Receiver<Answer>,
}

impl Ticket {
    /// Run `f` on this request while it is still the one waiting.
    fn with<T>(&self, f: impl FnOnce(&mut Waiting) -> T) -> Option<T> {
        let mut st = lock(&self.inner.state);
        let offer = st.offer.as_mut().filter(|o| o.id == self.offer)?;
        offer.join.as_mut().filter(|w| w.shown.id == self.id).map(f)
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let mut st = lock(&self.inner.state);
        if let Some(o) = st.offer.as_mut().filter(|o| o.id == self.offer) {
            if o.join.as_ref().is_some_and(|w| w.shown.id == self.id) {
                o.join = None;
            }
        }
        drop(st);
        self.inner.authority.join_changed();
    }
}

pub(super) struct Pending {
    pub ticket: Ticket,
    pub socket: Socket,
    pub up: Channel,
    pub down: Channel,
}

fn shown_name(raw: &str, fallback: &str) -> String {
    clean_name(&Cleaner::default().label(raw, 60), fallback)
}

pub(super) fn begin(inner: &Arc<Inner>, ask: Ask, t: [u8; 32], owner: [u8; 32], host: [u8; 32], peer: IpAddr) -> Result<Ticket, Denial> {
    if !inner.authority.pairs() {
        return Err(("unsupported", "Pairing is only available on the desktop."));
    }
    let device = crypto::unb64_32(&ask.key).ok_or(INVALID)?;
    let commit = crypto::unb64_32(&ask.commit).ok_or(INVALID)?;
    if !crypto::verify(&device, &crypto::dev_hs(&t), &ask.sig) {
        return Err(INVALID);
    }
    let (name, platform) = (shown_name(&ask.name, "Phone"), shown_name(&ask.platform, "unknown"));
    let mut st = lock(&inner.state);
    let st = &mut *st;
    let now = now_ms();
    let offer = st.offer.as_mut().filter(|o| o.expires_at > now).ok_or(CLOSED)?;
    if offer.join.is_some() {
        return Err(("busy", "Another phone is waiting for approval on the computer."));
    }
    if offer.joins >= ATTEMPTS {
        return Err(("busy", "Too many attempts. Start pairing again on the computer."));
    }
    if !st.joins.get_or_insert_with(|| Bucket::new(8.0, 1.0 / 15.0)).take() {
        return Err(("busy", "Too many attempts. Wait a moment and try again."));
    }
    offer.joins += 1;
    let id = crypto::random_id("join");
    let expires_at = offer.expires_at.min(now + WAIT_MS);
    let (tx, answer) = watch::channel(Answer::Open);
    let shown = JoinRequest { id: id.clone(), name: name.clone(), platform: platform.clone(), from: peer.to_string(), code: String::new(), expires_at, phase: "asking" };
    offer.join = Some(Waiting { shown, answer: tx });
    Ok(Ticket {
        inner: inner.clone(),
        offer: offer.id,
        id,
        t,
        owner,
        host,
        device,
        commit,
        secret: crypto::random::<32>(),
        name,
        platform,
        identity_name: offer.identity_name.clone(),
        expires_at,
        answer,
    })
}

async fn say(socket: &mut Socket, down: &mut Channel, v: Value) -> Option<()> {
    let sealed = down.seal(v.to_string().as_bytes())?;
    tokio::time::timeout(HANDSHAKE, socket.send(Frame::binary(sealed))).await.ok()?.ok()
}

enum Heard {
    Step(Step),
    Bad,
    Gone,
}

async fn hear(socket: &mut Socket, up: &mut Channel) -> Heard {
    loop {
        match socket.next().await {
            Some(Ok(Frame::Binary(b))) if b.len() <= MAX_HELLO => {
                return match up.open(&b).and_then(|p| serde_json::from_slice(&p).ok()) {
                    Some(s) => Heard::Step(s),
                    None => Heard::Bad,
                };
            }
            Some(Ok(Frame::Ping(_) | Frame::Pong(_))) => {}
            Some(Ok(Frame::Binary(_) | Frame::Text(_))) => return Heard::Bad,
            _ => return Heard::Gone,
        }
    }
}

/// `Ok` once both agreed. `Err(None)` when the phone left.
async fn agree(k: &mut Ticket, socket: &mut Socket, up: &mut Channel, down: &mut Channel) -> Result<(), Option<Denial>> {
    let left = Duration::from_millis((k.expires_at - now_ms()).max(0) as u64);
    let end = tokio::time::Instant::now() + left;
    let nonce = json!({ "t": "join_nonce", "nonce": crypto::b64(&k.secret), "identity": crypto::b64(&k.owner), "identity_name": k.identity_name, "expires_at": k.expires_at });
    say(socket, down, nonce).await.ok_or(None)?;
    let reveal = tokio::select! {
        biased;
        _ = k.answer.changed() => return Err(Some(CANCELLED)),
        heard = tokio::time::timeout_at(end.min(tokio::time::Instant::now() + HANDSHAKE), hear(socket, up)) => heard.map_err(|_| Some(LATE))?,
    };
    let theirs = match reveal {
        Heard::Step(Step::JoinReveal { nonce }) => crypto::unb64_32(&nonce).ok_or(Some(INVALID))?,
        Heard::Step(Step::JoinCancel) | Heard::Gone => return Err(None),
        _ => return Err(Some(INVALID)),
    };
    if crypto::join_commit(&k.t, &k.device, &theirs) != k.commit {
        return Err(Some(INVALID));
    }
    let code = crypto::join_code(&k.t, &k.owner, &k.host, &k.device, &theirs, &k.secret);
    k.with(|w| w.shown.code = code).ok_or(Some(CANCELLED))?;
    k.inner.authority.join_changed();

    let (mut confirmed, mut approved) = (false, false);
    while !(confirmed && approved) {
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(end) => return Err(Some(LATE)),
            moved = k.answer.changed() => {
                moved.map_err(|_| Some(CANCELLED))?;
                let answer = *k.answer.borrow_and_update();
                match answer {
                    Answer::No => return Err(Some(DECLINED)),
                    Answer::Yes if !approved => {
                        approved = true;
                        say(socket, down, json!({ "t": "join_approved" })).await.ok_or(None)?;
                    }
                    _ => {}
                }
            }
            heard = hear(socket, up) => match heard {
                Heard::Step(Step::JoinConfirm) if !confirmed => confirmed = true,
                Heard::Step(Step::JoinCancel) | Heard::Gone => return Err(None),
                _ => return Err(Some(INVALID)),
            },
        }
    }
    // Use the offer up, unless it ended or the user took the approval back meanwhile.
    let mut st = lock(&k.inner.state);
    let offer = st.offer.as_ref().filter(|o| o.id == k.offer).ok_or(Some(CANCELLED))?;
    match offer.join.as_ref().filter(|w| w.shown.id == k.id).map(|w| *w.answer.borrow()) {
        Some(Answer::Yes) => {}
        Some(Answer::No) => return Err(Some(DECLINED)),
        _ => return Err(Some(CANCELLED)),
    }
    if offer.expires_at <= now_ms() {
        return Err(Some(LATE));
    }
    st.offer = None;
    Ok(())
}

pub(super) async fn finish(inner: &Arc<Inner>, p: Pending) -> Option<Admitted> {
    let Pending { ticket: mut k, mut socket, mut up, mut down } = p;
    if let Err(why) = agree(&mut k, &mut socket, &mut up, &mut down).await {
        drop(k);
        match why {
            Some(why) => refuse(socket, down, why).await,
            None => {
                let _ = tokio::time::timeout(Duration::from_secs(1), socket.close(None)).await;
            }
        }
        return None;
    }
    let me = inner.clone();
    let (owner, key, name, platform) = (k.owner, crypto::b64(&k.device), k.name.clone(), k.platform.clone());
    drop(k);
    let outcome = tokio::task::spawn_blocking(move || {
        let grant = me.authority.grant(&key, &name, &platform).map_err(|_| ("invalid", "The desktop could not pair this device."))?;
        let device = grant.device(&owner).ok_or(INVALID)?;
        ready(&me, (device, grant))
    })
    .await
    .ok()?;
    match outcome {
        Ok((device, frame, hosts)) => {
            say(&mut socket, &mut down, frame).await?;
            Some(Admitted { socket, up, down, device, hosts })
        }
        Err(why) => {
            refuse(socket, down, why).await;
            None
        }
    }
}
