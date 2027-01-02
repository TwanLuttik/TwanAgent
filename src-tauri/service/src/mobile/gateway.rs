//! The WebSocket listener phones connect to.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc as sync_mpsc, Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::WebSocketStream;

use super::crypto::{self, Channel, DeviceGrant, Ephemeral, Signed, SigningKey};
use super::net::{self, Bind};
use super::proto::{self, Backend, Call, Captain, Host, Method, Reply, RpcError, RpcResult, View};
use super::usage::{self, Usage};
use super::window::{self, Held};

#[path = "join.rs"]
mod join;
pub use join::JoinRequest;

const HANDSHAKE: Duration = Duration::from_secs(10);
const MAX_HELLO: usize = 16 * 1024;
const MAX_IN: usize = 128 * 1024;
const MAX_OUT: usize = 4 * 1024 * 1024;
const MAX_CONNS: usize = 32;
const MAX_PENDING: usize = 16;
const MAX_PENDING_EACH: usize = 4;
/// Most addresses a pairing link carries. The phone refuses links with more.
pub const MAX_LINK_ENDPOINTS: usize = 6;
const MAX_PER_DEVICE: usize = 4;
/// Usage requests one connection may have under way.
const MAX_USAGE: usize = 6;
/// Documents one connection, and the whole gateway, may be loading.
const MAX_DOCS: usize = 3;
const MAX_DOCS_ALL: usize = 8;
static DOCS: AtomicUsize = AtomicUsize::new(0);
const QUEUE: usize = 256;
const PING_EVERY: Duration = Duration::from_secs(25);
const SILENCE: Duration = Duration::from_secs(90);
const REBIND: Duration = Duration::from_secs(10);
pub const PAIR_TTL_MS: i64 = 5 * 60 * 1000;

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) fn runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(64)
            .enable_all()
            .thread_name("twanagent-mobile")
            .build()
            .expect("mobile runtime")
    })
}

/// What this host needs to prove itself and to check devices.
pub struct Credentials {
    pub owner: [u8; 32],
    pub cert: Signed,
    pub key: SigningKey,
}

/// Trust decisions of the process that runs the gateway.
pub trait Authority: Send + Sync + 'static {
    fn credentials(&self) -> Option<Credentials>;
    /// Whether this device may not connect. Authorities admit only devices they were told about.
    fn revoked(&self, device_id: &str) -> bool;
    fn admits(&self, device: &DeviceGrant) -> bool {
        !self.revoked(&device.device_id)
    }
    /// `device.leave`. Must persist the revocation.
    fn leave(&self, device_id: &str) -> Result<(), String>;
    fn seen(&self, _device: &DeviceGrant) {}
    /// This host first, then the others it knows.
    fn hosts(&self) -> Vec<Host>;
    /// Sign a grant for a newly paired device. Only the desktop does.
    fn grant(&self, _key: &str, _name: &str, _platform: &str) -> Result<Signed, String> {
        Err("Pairing is only available on the desktop.".into())
    }
    fn pairs(&self) -> bool {
        false
    }
    fn relay(&self, _host: &str, _device: &str) -> Option<Arc<dyn Backend>> {
        None
    }
    /// Read-only usage. Only the desktop offers it.
    fn usage(&self) -> Option<Arc<dyn Usage>> {
        None
    }
    fn endpoints_changed(&self) {}
    /// A request to pair by address appeared, moved on, or ended.
    fn join_changed(&self) {}
    /// Called on every interface check while listening.
    fn tick(&self) {}
}

#[derive(Debug, Clone)]
pub struct Pairing {
    pub link: String,
    pub expires_at: i64,
}

struct Offer {
    secret: [u8; 32],
    expires_at: i64,
    misses: u32,
    id: u64,
    identity_name: String,
    joins: u32,
    /// Dropping the offer ends this request.
    join: Option<join::Waiting>,
}

struct Bucket {
    tokens: f64,
    at: Instant,
    cap: f64,
    per_sec: f64,
}

impl Bucket {
    fn new(cap: f64, per_sec: f64) -> Self {
        Self { tokens: cap, at: Instant::now(), cap, per_sec }
    }
    fn take(&mut self) -> bool {
        let now = Instant::now();
        self.tokens = (self.tokens + now.duration_since(self.at).as_secs_f64() * self.per_sec).min(self.cap);
        self.at = now;
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

struct Session {
    device: String,
    addr: SocketAddr,
    kill: watch::Sender<bool>,
}

#[derive(Default)]
struct State {
    bind: Option<(Bind, u16)>,
    generation: u64,
    listeners: Vec<(SocketAddr, tokio::task::JoinHandle<()>)>,
    error: String,
    sessions: HashMap<u64, Session>,
    offer: Option<Offer>,
    joins: Option<Bucket>,
    sent: VecDeque<(String, bool)>,
    sends: HashMap<String, Bucket>,
    reads: HashMap<String, Bucket>,
    /// Cached captain lists, shared by every connection.
    lists: HashMap<String, (Instant, Option<u64>, Vec<Captain>)>,
}

struct Inner {
    authority: Arc<dyn Authority>,
    backend: Arc<dyn Backend>,
    state: Mutex<State>,
    sending: Mutex<()>,
    slots: Mutex<Slots>,
    next: AtomicU64,
}

#[derive(Clone)]
pub struct Gateway(Arc<Inner>);

impl Gateway {
    pub fn new(authority: Arc<dyn Authority>, backend: Arc<dyn Backend>) -> Self {
        Self(Arc::new(Inner {
            authority,
            backend,
            state: Mutex::default(),
            sending: Mutex::new(()),
            slots: Mutex::default(),
            next: AtomicU64::new(1),
        }))
    }

    /// Listen, and keep following interfaces as they come and go.
    pub fn start(&self, bind: Bind, port: u16) {
        let generation = {
            let mut st = lock(&self.0.state);
            if st.bind.as_ref() == Some(&(bind.clone(), port)) {
                return;
            }
            st.bind = Some((bind, port));
            st.generation += 1;
            st.generation
        };
        self.rebind(generation);
        let me = self.clone();
        runtime().spawn(async move {
            loop {
                tokio::time::sleep(REBIND).await;
                let me = me.clone();
                let alive = tokio::task::spawn_blocking(move || {
                    me.0.authority.tick();
                    me.rebind(generation)
                })
                .await
                .unwrap_or(false);
                if !alive {
                    break;
                }
            }
        });
    }

    pub fn stop(&self) {
        let mut st = lock(&self.0.state);
        st.bind = None;
        st.generation += 1;
        st.offer = None;
        st.error.clear();
        st.lists.clear();
        for (_, task) in st.listeners.drain(..) {
            task.abort();
        }
        for (_, s) in st.sessions.drain() {
            let _ = s.kill.send(true);
        }
        drop(st);
        for entry in lock(&self.0.slots).pending.drain(..) {
            evict(Some(entry));
        }
    }

    fn rebind(&self, generation: u64) -> bool {
        let current = {
            let st = lock(&self.0.state);
            st.bind.clone().filter(|_| st.generation == generation)
        };
        let Some((bind, port)) = current else { return false };
        let wanted = net::addresses(&bind);
        let mut changed = false;
        {
            let mut st = lock(&self.0.state);
            if st.generation != generation {
                return false;
            }
            let mut gone = Vec::new();
            st.listeners.retain(|(addr, task)| {
                let keep = wanted.contains(&addr.ip()) && (port == 0 || addr.port() == port) && !task.is_finished();
                if !keep {
                    task.abort();
                    gone.push(*addr);
                }
                keep
            });
            changed |= !gone.is_empty();
            st.sessions.retain(|_, s| {
                let keep = !gone.contains(&s.addr);
                if !keep {
                    let _ = s.kill.send(true);
                }
                keep
            });
            st.error.clear();
            for ip in &wanted {
                if st.listeners.iter().any(|(a, _)| a.ip() == *ip) {
                    continue;
                }
                match self.listen(SocketAddr::new(*ip, port)) {
                    Ok(row) => {
                        st.listeners.push(row);
                        changed = true;
                    }
                    Err(err) => st.error = format!("Can't listen on port {port}: {err}"),
                }
            }
            let rank = |ip: IpAddr| wanted.iter().position(|w| *w == ip).unwrap_or(usize::MAX);
            st.listeners.sort_by_key(|(a, _)| rank(a.ip()));
        }
        if changed {
            self.0.authority.endpoints_changed();
        }
        true
    }

    fn listen(&self, addr: SocketAddr) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
        let listener = std::net::TcpListener::bind(addr)?;
        listener.set_nonblocking(true)?;
        let addr = listener.local_addr()?;
        let _guard = runtime().enter();
        let listener = tokio::net::TcpListener::from_std(listener)?;
        let inner = self.0.clone();
        let task = runtime().spawn(async move {
            loop {
                let Ok((stream, peer)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                };
                let (slot, evicted) = Slot::take(&inner, peer.ip());
                let inner = inner.clone();
                tokio::spawn(async move {
                    let _ = stream.set_nodelay(true);
                    serve(inner, stream, addr, slot, evicted).await;
                });
            }
        });
        Ok((addr, task))
    }

    pub fn endpoints(&self) -> Vec<String> {
        lock(&self.0.state).listeners.iter().map(|(a, _)| net::endpoint(*a)).collect()
    }

    pub fn error(&self) -> String {
        lock(&self.0.state).error.clone()
    }

    pub fn connected(&self, device: &str) -> bool {
        lock(&self.0.state).sessions.values().any(|s| s.device == device)
    }

    /// Close every live session of `device`. Record the revocation first.
    pub fn drop_device(&self, device: &str) {
        lock(&self.0.state).sessions.retain(|_, s| {
            if s.device == device {
                let _ = s.kill.send(true);
            }
            s.device != device
        });
    }

    /// Open a single-use pairing offer, replacing any earlier one.
    pub fn offer(&self, identity_name: &str) -> Result<Pairing, String> {
        if !self.0.authority.pairs() {
            return Err("Pairing is only available on the desktop.".into());
        }
        let creds = self.0.authority.credentials().ok_or("The owner identity is unavailable.")?;
        let mut endpoints = self.endpoints();
        endpoints.truncate(MAX_LINK_ENDPOINTS);
        if endpoints.is_empty() {
            return Err("No network is available for pairing. Connect Tailscale or allow local network access.".into());
        }
        let secret = crypto::random::<32>();
        let expires_at = now_ms() + PAIR_TTL_MS;
        #[derive(serde::Serialize)]
        struct Link<'a> {
            v: u32,
            identity: String,
            identity_name: &'a str,
            endpoints: Vec<String>,
            secret: String,
            expires_at: i64,
        }
        let body = Link { v: crypto::VERSION, identity: crypto::b64(&creds.owner), identity_name, endpoints, secret: crypto::b64(&secret), expires_at };
        let raw = serde_json::to_vec(&body).map_err(|e| e.to_string())?;
        let id = self.0.next.fetch_add(1, Ordering::Relaxed);
        lock(&self.0.state).offer = Some(Offer { secret, expires_at, misses: 0, id, identity_name: identity_name.into(), joins: 0, join: None });
        Ok(Pairing { link: format!("twanagent://pair?d={}", crypto::b64(&raw)), expires_at })
    }

    pub fn cancel_offer(&self) {
        lock(&self.0.state).offer = None;
    }

    pub fn offering(&self) -> bool {
        lock(&self.0.state).offer.as_ref().is_some_and(|o| o.expires_at > now_ms())
    }
}

/// Handshakes under way, oldest first, and sessions past theirs.
#[derive(Default)]
struct Slots {
    pending: VecDeque<(u64, IpAddr, oneshot::Sender<()>)>,
    admitted: usize,
}

fn evict(entry: Option<(u64, IpAddr, oneshot::Sender<()>)>) {
    if let Some((_, _, tx)) = entry {
        let _ = tx.send(());
    }
}

/// One source. IPv6 hosts on a LAN can pick any address in their /64.
fn source(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) if !v6.is_loopback() && v6.segments()[..3] != [0xfd7a, 0x115c, 0xa1e0] => {
            let s = v6.segments();
            IpAddr::V6(std::net::Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
        }
        ip => ip,
    }
}

impl Slots {
    /// Make room by ending the oldest handshake, so idle ones can't lock others out.
    fn wait(&mut self, id: u64, ip: IpAddr) -> oneshot::Receiver<()> {
        let from = source(ip);
        // Loopback is this machine, where the demo and tests open several at once.
        let each = if from.is_loopback() { MAX_PENDING } else { MAX_PENDING_EACH };
        if self.pending.iter().filter(|p| p.1 == from).count() >= each {
            if let Some(at) = self.pending.iter().position(|p| p.1 == from) {
                evict(self.pending.remove(at));
            }
        }
        if self.pending.len() >= MAX_PENDING {
            evict(self.pending.pop_front());
        }
        let (tx, rx) = oneshot::channel();
        self.pending.push_back((id, from, tx));
        rx
    }

    fn forget(&mut self, id: u64) -> bool {
        let before = self.pending.len();
        self.pending.retain(|p| p.0 != id);
        self.pending.len() < before
    }

    fn admit(&mut self, id: u64) -> bool {
        if !self.forget(id) || self.admitted >= MAX_CONNS {
            return false;
        }
        self.admitted += 1;
        true
    }
}

struct Slot {
    inner: Arc<Inner>,
    id: u64,
    admitted: bool,
}

impl Slot {
    fn take(inner: &Arc<Inner>, ip: IpAddr) -> (Self, oneshot::Receiver<()>) {
        let id = inner.next.fetch_add(1, Ordering::Relaxed);
        let evicted = lock(&inner.slots).wait(id, ip);
        (Self { inner: inner.clone(), id, admitted: false }, evicted)
    }
    fn admit(&mut self) -> bool {
        self.admitted = lock(&self.inner.slots).admit(self.id);
        self.admitted
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut slots = lock(&self.inner.slots);
        if self.admitted {
            slots.admitted -= 1;
        } else {
            slots.forget(self.id);
        }
    }
}

#[derive(Deserialize)]
struct Hello {
    t: String,
    v: u32,
    #[serde(default)]
    eph: String,
    #[serde(default)]
    nonce: String,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
enum First {
    Auth { grant: Signed, sig: String },
    Join(join::Ask),
    Pair {
        key: String,
        #[serde(default)]
        name: String,
        #[serde(default)]
        platform: String,
        proof: String,
        sig: String,
    },
}

type Denial = (&'static str, &'static str);
const INVALID: Denial = ("invalid", "This device could not be verified.");

fn denied((code, message): Denial) -> Value {
    json!({ "t": "denied", "code": code, "message": message })
}

pub fn clean_name(raw: &str, fallback: &str) -> String {
    let name: String = raw.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(60).collect();
    if name.is_empty() { fallback.into() } else { name }
}

fn admit(inner: &Inner, owner: &[u8; 32], t: &[u8; 32], first: First) -> Result<(DeviceGrant, Signed), Denial> {
    match first {
        First::Join(_) => Err(INVALID),
        First::Auth { grant, sig } => {
            let device = grant.device(owner).ok_or(INVALID)?;
            let key = crypto::unb64_32(&device.key).ok_or(INVALID)?;
            if !crypto::verify(&key, &crypto::dev_hs(t), &sig) {
                return Err(INVALID);
            }
            if !inner.authority.admits(&device) {
                // Only the desktop knows for certain. A server may just not have heard of it yet.
                return Err(if inner.authority.pairs() {
                    ("revoked", "This device was removed. Pair it again from the desktop.")
                } else {
                    ("unknown", "This server doesn't accept this device yet. Open TwanAgent on your desktop.")
                });
            }
            Ok((device, grant))
        }
        First::Pair { key, name, platform, proof, sig } => {
            if !inner.authority.pairs() {
                return Err(("unsupported", "Pairing is only available on the desktop."));
            }
            let raw = crypto::unb64_32(&key).ok_or(INVALID)?;
            if !crypto::verify(&raw, &crypto::dev_hs(t), &sig) {
                return Err(INVALID);
            }
            {
                let expired = ("expired", "This pairing code expired or was already used.");
                let mut st = lock(&inner.state);
                let offer = st.offer.as_mut().ok_or(expired)?;
                if offer.expires_at <= now_ms() {
                    st.offer = None;
                    return Err(expired);
                }
                if !crypto::pair_proof_ok(&offer.secret, t, &raw, &proof) {
                    offer.misses += 1;
                    if offer.misses >= 10 {
                        st.offer = None;
                    }
                    return Err(("invalid", "This pairing code is not valid."));
                }
                st.offer = None;
            }
            let grant = inner
                .authority
                .grant(&crypto::b64(&raw), &clean_name(&name, "Phone"), &clean_name(&platform, "unknown"))
                .map_err(|_| ("invalid", "The desktop could not pair this device."))?;
            let device = grant.device(owner).ok_or(INVALID)?;
            Ok((device, grant))
        }
    }
}

type Socket = WebSocketStream<tokio::net::TcpStream>;

async fn plain_denial(socket: &mut Socket, why: Denial) {
    let _ = socket.send(Frame::text(denied(why).to_string())).await;
    let _ = socket.close(None).await;
}

struct Admitted {
    socket: Socket,
    up: Channel,
    down: Channel,
    device: DeviceGrant,
    hosts: Vec<Host>,
}

enum Shaken {
    In(Admitted),
    /// Waits for the user, outside the handshake timeout.
    Join(Box<join::Pending>),
}

/// The `ready` frame for an admitted device.
fn ready(inner: &Inner, (device, grant): (DeviceGrant, Signed)) -> Result<(DeviceGrant, Value, Vec<Host>), Denial> {
    let hosts = inner.authority.hosts();
    let host = hosts.first().cloned().ok_or(INVALID)?;
    let mut features = vec!["captains", "liveness", "settings"];
    if inner.authority.pairs() {
        features.push("relay");
    }
    if inner.authority.usage().is_some() {
        features.push("usage");
    }
    inner.authority.seen(&device);
    let frame = json!({ "t": "ready", "grant": grant, "host": host, "hosts": hosts, "features": features });
    Ok((device, frame, hosts))
}

async fn refuse(mut socket: Socket, mut down: Channel, why: Denial) {
    if let Some(sealed) = down.seal(denied(why).to_string().as_bytes()) {
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let _ = socket.send(Frame::binary(sealed)).await;
            let _ = socket.close(None).await;
        })
        .await;
    }
}

async fn handshake(inner: &Arc<Inner>, stream: tokio::net::TcpStream, slot: &mut Slot) -> Option<Shaken> {
    let peer = stream.peer_addr().ok()?.ip().to_canonical();
    let config = WebSocketConfig::default().max_message_size(Some(MAX_IN)).max_frame_size(Some(MAX_IN));
    #[allow(clippy::result_large_err)]
    let check = |req: &Request, res: Response| -> Result<Response, ErrorResponse> {
        if req.uri().path() == net::PATH {
            return Ok(res);
        }
        let mut no = ErrorResponse::new(None);
        *no.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::NOT_FOUND;
        Err(no)
    };
    let mut socket = tokio_tungstenite::accept_hdr_async_with_config(stream, check, Some(config)).await.ok()?;
    let Frame::Text(text) = socket.next().await?.ok()? else { return None };
    if text.len() > MAX_HELLO {
        return None;
    }
    let hello: Hello = match serde_json::from_str(text.as_str()) {
        Ok(h) => h,
        Err(_) => {
            plain_denial(&mut socket, ("invalid", "Malformed hello.")).await;
            return None;
        }
    };
    if hello.t != "hello" || hello.v != crypto::VERSION {
        plain_denial(&mut socket, ("unsupported", "This protocol version is not supported.")).await;
        return None;
    }
    let (Some(c_eph), Some(c_nonce)) = (crypto::unb64_32(&hello.eph), crypto::unb64_32(&hello.nonce)) else {
        plain_denial(&mut socket, ("invalid", "Malformed hello.")).await;
        return None;
    };
    let auth = inner.authority.clone();
    let creds = tokio::task::spawn_blocking(move || auth.credentials()).await.ok()??;
    let cert = creds.cert.open("host", &creds.owner)?;
    let eph = Ephemeral::new()?;
    let (s_eph, s_nonce) = (eph.public, crypto::random::<32>());
    let shared = eph.agree(&c_eph)?;
    let t = crypto::transcript(&c_eph, &c_nonce, &s_eph, &s_nonce, &cert);
    let (c2s, s2c) = crypto::derive(&shared, &t)?;
    let challenge = json!({
        "t": "challenge", "v": crypto::VERSION, "eph": crypto::b64(&s_eph), "nonce": crypto::b64(&s_nonce),
        "cert": creds.cert, "sig": creds.key.sign(&crypto::host_hs(&t)),
    });
    socket.send(Frame::text(challenge.to_string())).await.ok()?;
    let (mut up, mut down) = (Channel::new(&c2s), Channel::new(&s2c));
    let Frame::Binary(bytes) = socket.next().await?.ok()? else { return None };
    if bytes.len() > MAX_HELLO {
        return None;
    }
    let plain = up.open(&bytes)?;
    let owner = creds.owner;
    let first = serde_json::from_slice::<First>(&plain).map_err(|_| INVALID);
    if let Ok(First::Join(ask)) = first {
        return match join::begin(inner, ask, t, owner, creds.key.public(), peer) {
            Ok(ticket) => {
                // One request waits at a time, and idle handshakes mustn't push it out.
                if !slot.admit() {
                    return None;
                }
                Some(Shaken::Join(Box::new(join::Pending { ticket, socket, up, down })))
            }
            Err(why) => {
                refuse(socket, down, why).await;
                None
            }
        };
    }
    let me = inner.clone();
    let outcome = tokio::task::spawn_blocking(move || ready(&me, admit(&me, &owner, &t, first?)?)).await.ok()?;
    match outcome {
        Ok((device, ready, hosts)) => {
            if !slot.admit() {
                return None;
            }
            socket.send(Frame::binary(down.seal(ready.to_string().as_bytes())?)).await.ok()?;
            Some(Shaken::In(Admitted { socket, up, down, device, hosts }))
        }
        Err(why) => {
            refuse(socket, down, why).await;
            None
        }
    }
}

/// The id of a plain `ping`, which is answered ahead of queued requests.
fn quick_ping(plain: &[u8]) -> Option<u64> {
    if plain.len() > 128 {
        return None;
    }
    let req: Req = serde_json::from_slice(plain).ok()?;
    (req.method == "ping" && req.host.is_none() && matches!(Method::parse(&req.method, req.params), Ok(Method::Ping))).then_some(req.id)
}

enum Out {
    Frame(Vec<u8>),
    Close,
}

async fn serve(inner: Arc<Inner>, stream: tokio::net::TcpStream, addr: SocketAddr, mut slot: Slot, evicted: oneshot::Receiver<()>) {
    let id = slot.id;
    let shaken = tokio::select! {
        biased;
        Ok(()) = evicted => return,
        done = tokio::time::timeout(HANDSHAKE, handshake(&inner, stream, &mut slot)) => done,
    };
    let shaken = match shaken {
        Ok(Some(Shaken::In(a))) => Some(a),
        Ok(Some(Shaken::Join(p))) => join::finish(&inner, *p).await,
        _ => None,
    };
    let Some(Admitted { socket, mut up, mut down, device, hosts }) = shaken else {
        return;
    };
    let (kill, mut killed) = watch::channel(false);
    {
        let mut st = lock(&inner.state);
        if st.bind.is_none() || !st.listeners.iter().any(|(a, _)| *a == addr) {
            return;
        }
        // A phone that reconnects after losing signal replaces its oldest session.
        let mut mine: Vec<u64> = st.sessions.iter().filter(|(_, s)| s.device == device.device_id).map(|(k, _)| *k).collect();
        mine.sort_unstable();
        while mine.len() >= MAX_PER_DEVICE {
            if let Some(s) = st.sessions.remove(&mine.remove(0)) {
                let _ = s.kill.send(true);
            }
        }
        st.sessions.insert(id, Session { device: device.device_id.clone(), addr, kill: kill.clone() });
    }
    // A revocation between the check and registration found no session to close.
    let (auth, who) = (inner.authority.clone(), device.device_id.clone());
    if tokio::task::spawn_blocking(move || auth.revoked(&who)).await.unwrap_or(true) {
        let _ = kill.send(true);
    }

    let (mut sink, mut source) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Out>(QUEUE);
    let (in_tx, in_rx) = sync_mpsc::sync_channel::<Vec<u8>>(64);
    let closed = Arc::new(AtomicBool::new(false));
    let quick = out_tx.clone();
    let mut pings = Bucket::new(20.0, 2.0);
    let worker = Worker {
        inner: inner.clone(),
        device: device.device_id.clone(),
        out: out_tx,
        kill: kill.clone(),
        closed: closed.clone(),
        rate: Bucket::new(40.0, 10.0),
        open: None,
        lists: HashMap::new(),
        // What `ready` said, so a change since then is still sent.
        hosts: Some(hosts),
        listed: Instant::now(),
        stale: false,
        viewed: Instant::now(),
        revision: None,
        usage: Arc::default(),
        docs: Arc::default(),
        deferred: false,
    };
    tokio::task::spawn_blocking(move || worker.run(in_rx));

    let mut writer_kill = killed.clone();
    let mut writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
        loop {
            let frame = tokio::select! {
                biased;
                _ = writer_kill.changed() => break,
                next = out_rx.recv() => match next {
                    Some(Out::Frame(plain)) => match down.seal(&plain) {
                        Some(sealed) => Frame::binary(sealed),
                        None => break,
                    },
                    _ => break,
                },
                _ = ping.tick() => Frame::Ping(Vec::new().into()),
            };
            tokio::select! {
                biased;
                _ = writer_kill.changed() => return,
                sent = tokio::time::timeout(Duration::from_secs(20), sink.send(frame)) => {
                    if !matches!(sent, Ok(Ok(()))) { return; }
                }
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), sink.close()).await;
    });

    let mut heard = tokio::time::Instant::now();
    while !*killed.borrow() {
        tokio::select! {
            biased;
            _ = killed.changed() => break,
            _ = &mut writer => {
                closed.store(true, Ordering::SeqCst);
                lock(&inner.state).sessions.remove(&id);
                return;
            }
            next = tokio::time::timeout_at(heard + SILENCE, source.next()) => {
                let Ok(Some(Ok(frame))) = next else { break };
                heard = tokio::time::Instant::now();
                match frame {
                    Frame::Binary(bytes) => {
                        let Some(plain) = up.open(&bytes) else { break };
                        if let Some(asked) = quick_ping(&plain) {
                            if pings.take() {
                                let reply = json!({ "id": asked, "result": { "at": now_ms() } }).to_string().into_bytes();
                                if quick.try_send(Out::Frame(reply)).is_err() { break; }
                                continue;
                            }
                        }
                        if in_tx.try_send(plain).is_err() { break; }
                    }
                    Frame::Ping(_) | Frame::Pong(_) => {}
                    _ => break,
                }
            }
        }
    }
    closed.store(true, Ordering::SeqCst);
    let _ = kill.send(true);
    lock(&inner.state).sessions.remove(&id);
    drop(in_tx);
    let _ = tokio::time::timeout(Duration::from_secs(2), &mut writer).await;
    writer.abort();
    let auth = inner.authority.clone();
    let _ = tokio::task::spawn_blocking(move || auth.seen(&device)).await;
}

#[derive(Deserialize)]
struct Req {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
    #[serde(default)]
    host: Option<String>,
}

struct Opened {
    host: String,
    backend: Arc<dyn Backend>,
    held: Held,
}

/// One connection's requests and subscriptions, handled in order.
struct Worker {
    inner: Arc<Inner>,
    device: String,
    out: mpsc::Sender<Out>,
    kill: watch::Sender<bool>,
    closed: Arc<AtomicBool>,
    rate: Bucket,
    open: Option<Opened>,
    /// Lists this connection follows, by relay host ("" is this host).
    lists: HashMap<String, (Arc<dyn Backend>, Vec<Captain>)>,
    hosts: Option<Vec<Host>>,
    listed: Instant,
    viewed: Instant,
    stale: bool,
    revision: Option<u64>,
    usage: Arc<AtomicUsize>,
    docs: Arc<AtomicUsize>,
    /// The request being handled is answered elsewhere.
    deferred: bool,
}

fn push(out: &mpsc::Sender<Out>, kill: &watch::Sender<bool>, closed: &AtomicBool, value: &Value) {
    if closed.load(Ordering::SeqCst) || *kill.borrow() {
        return;
    }
    let bytes = value.to_string().into_bytes();
    if bytes.len() > MAX_OUT || out.try_send(Out::Frame(bytes)).is_err() {
        let _ = kill.send(true);
    }
}

fn answer(id: u64, result: RpcResult<Value>) -> Value {
    match result {
        Ok(result) => json!({ "id": id, "result": result }),
        Err(error) => json!({ "id": id, "error": error }),
    }
}

fn view_of(backend: &dyn Backend, id: &str) -> RpcResult<View> {
    match backend.call(Call::View { captain_id: id.into() })? {
        Reply::View(v) => Ok(*v),
        _ => Err(RpcError::internal()),
    }
}

fn captains_of(backend: &dyn Backend) -> RpcResult<Vec<Captain>> {
    match backend.call(Call::Captains)? {
        Reply::Captains(c) => Ok(c),
        _ => Err(RpcError::internal()),
    }
}

impl Worker {
    fn gone(&self) -> bool {
        self.closed.load(Ordering::SeqCst) || *self.kill.borrow()
    }

    fn push(&self, value: &Value) {
        push(&self.out, &self.kill, &self.closed, value);
    }

    /// Answer beside the queue, so a slow provider never holds up captain control.
    fn defer(&mut self, id: u64, work: impl FnOnce() -> RpcResult<Value> + Send + 'static) -> RpcResult<Value> {
        if self.usage.load(Ordering::SeqCst) >= MAX_USAGE {
            return Err(RpcError::new("rate_limited", "Usage is still loading. Try again shortly."));
        }
        self.usage.fetch_add(1, Ordering::SeqCst);
        let (out, kill, closed, busy) = (self.out.clone(), self.kill.clone(), self.closed.clone(), self.usage.clone());
        let spawned = std::thread::Builder::new().name("twanagent-usage".into()).spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).unwrap_or_else(|_| Err(RpcError::internal()));
            busy.fetch_sub(1, Ordering::SeqCst);
            push(&out, &kill, &closed, &answer(id, result));
        });
        if spawned.is_err() {
            self.usage.fetch_sub(1, Ordering::SeqCst);
            return Err(RpcError::internal());
        }
        self.deferred = true;
        Ok(Value::Null)
    }

    /// Load a document beside the queue, within limits per device and overall.
    fn read_doc(&mut self, id: u64, backend: Arc<dyn Backend>, call: Call) -> RpcResult<Value> {
        let busy = || RpcError::new("rate_limited", "Too many files are opening. Try again shortly.");
        if self.docs.load(Ordering::SeqCst) >= MAX_DOCS {
            return Err(busy());
        }
        {
            let mut st = lock(&self.inner.state);
            if st.reads.len() > 256 {
                st.reads.clear();
            }
            if !st.reads.entry(self.device.clone()).or_insert_with(|| Bucket::new(20.0, 1.0)).take() {
                return Err(busy());
            }
        }
        if DOCS.fetch_add(1, Ordering::SeqCst) >= MAX_DOCS_ALL {
            DOCS.fetch_sub(1, Ordering::SeqCst);
            return Err(busy());
        }
        self.docs.fetch_add(1, Ordering::SeqCst);
        let (out, kill, closed, mine) = (self.out.clone(), self.kill.clone(), self.closed.clone(), self.docs.clone());
        let spawned = std::thread::Builder::new().name("twanagent-doc".into()).spawn(move || {
            let work = || match backend.call(call)? {
                Reply::Doc(d) => Ok(json!(d)),
                _ => Err(RpcError::internal()),
            };
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).unwrap_or_else(|_| Err(RpcError::internal()));
            mine.fetch_sub(1, Ordering::SeqCst);
            DOCS.fetch_sub(1, Ordering::SeqCst);
            push(&out, &kill, &closed, &answer(id, result));
        });
        if spawned.is_err() {
            self.docs.fetch_sub(1, Ordering::SeqCst);
            DOCS.fetch_sub(1, Ordering::SeqCst);
            return Err(RpcError::internal());
        }
        self.deferred = true;
        Ok(Value::Null)
    }

    fn event(&self, host: &str, event: &str, data: Value) {
        let mut frame = json!({ "event": event, "data": data });
        if !host.is_empty() {
            frame["host"] = json!(host);
        }
        self.push(&frame);
    }

    fn run(mut self, rx: sync_mpsc::Receiver<Vec<u8>>) {
        let backend = self.inner.backend.clone();
        if let Ok(list) = self.cached("", backend.as_ref()) {
            self.lists.insert(String::new(), (backend, list));
        }
        self.listed = Instant::now();
        while !self.gone() {
            match rx.recv_timeout(Duration::from_millis(250)) {
                Ok(plain) => {
                    if self.gone() {
                        break;
                    }
                    if !self.request(&plain) {
                        break;
                    }
                }
                Err(sync_mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break,
            }
            if !self.gone() {
                self.pump();
            }
        }
        if self.out.try_send(Out::Close).is_err() {
            let _ = self.kill.send(true);
        }
    }

    fn cached(&self, host: &str, backend: &dyn Backend) -> RpcResult<Vec<Captain>> {
        let rev = backend.revision();
        if let Some((at, was, list)) = lock(&self.inner.state).lists.get(host) {
            let fresh = if rev.is_some() && *was == rev {
                Duration::from_secs(10)
            } else if rev.is_none() && !host.is_empty() {
                Duration::from_secs(4)
            } else {
                Duration::from_millis(700)
            };
            if at.elapsed() < fresh {
                return Ok(list.clone());
            }
        }
        let list = captains_of(backend)?;
        lock(&self.inner.state).lists.insert(host.into(), (Instant::now(), rev, list.clone()));
        Ok(list)
    }

    fn request(&mut self, plain: &[u8]) -> bool {
        let Ok(req) = serde_json::from_slice::<Req>(plain) else {
            // Without a usable id there is nothing to answer.
            let id = serde_json::from_slice::<Value>(plain).ok().and_then(|v| v["id"].as_u64());
            let Some(id) = id else { return false };
            if !self.rate.take() {
                return false;
            }
            self.push(&json!({ "id": id, "error": RpcError::invalid("Malformed request.") }));
            return true;
        };
        let id = req.id;
        let mut leave = false;
        let result = if self.rate.take() { self.handle(req, &mut leave) } else { Err(RpcError::new("rate_limited", "Too many requests. Try again shortly.")) };
        if std::mem::take(&mut self.deferred) {
            return true;
        }
        self.push(&answer(id, result));
        if leave {
            let _ = self.out.try_send(Out::Close);
            // This session ends after its reply; any other session of the device ends now.
            let mut st = lock(&self.inner.state);
            for s in st.sessions.values() {
                if s.device == self.device && !s.kill.same_channel(&self.kill) {
                    let _ = s.kill.send(true);
                }
            }
            st.sessions.retain(|_, s| s.device != self.device);
            return false;
        }
        true
    }

    fn backend(&self, host: &str) -> RpcResult<Arc<dyn Backend>> {
        if host.is_empty() {
            return Ok(self.inner.backend.clone());
        }
        self.inner.authority.relay(host, &self.device).ok_or_else(|| RpcError::forbidden("This host can't be reached through here."))
    }

    fn spend(&self) -> RpcResult<()> {
        let mut st = lock(&self.inner.state);
        if st.sends.len() > 256 {
            st.sends.clear();
        }
        if st.sends.entry(self.device.clone()).or_insert_with(|| Bucket::new(10.0, 1.0 / 3.0)).take() {
            Ok(())
        } else {
            Err(RpcError::new("rate_limited", "You're sending messages too quickly."))
        }
    }

    fn handle(&mut self, req: Req, leave: &mut bool) -> RpcResult<Value> {
        let source = if proto::is_usage(&req.method) {
            let source = self.inner.authority.usage().ok_or_else(|| RpcError::forbidden("Usage is only available from the desktop."))?;
            if req.host.is_some() {
                return Err(RpcError::invalid("This method can't be relayed."));
            }
            Some(source)
        } else {
            None
        };
        let method = Method::parse(&req.method, req.params)?;
        let host = match req.host {
            Some(h) if h.is_empty() || h.len() > 256 => return Err(RpcError::invalid("Invalid host.")),
            Some(_) if !self.inner.authority.pairs() => return Err(RpcError::forbidden("Only the desktop relays to other hosts.")),
            Some(_) if !method.routable() => return Err(RpcError::invalid("This method can't be relayed.")),
            Some(h) => h,
            None => String::new(),
        };
        match &method {
            Method::Ping => return Ok(json!({ "at": now_ms() })),
            Method::Hosts => return Ok(json!({ "hosts": self.inner.authority.hosts() })),
            Method::Leave => {
                self.inner.authority.leave(&self.device).map_err(|_| RpcError::internal())?;
                *leave = true;
                return Ok(json!({}));
            }
            _ => {}
        }
        let backend = self.backend(&host)?;
        let b = backend.as_ref();
        let done = |call: Call| -> RpcResult<Value> {
            b.call(call)?;
            lock(&self.inner.state).lists.remove(&host);
            Ok(json!({}))
        };
        let result = match method {
            Method::Ping | Method::Hosts | Method::Leave => unreachable!(),
            Method::UsageAccounts(u) => {
                let source = source.ok_or_else(RpcError::internal)?;
                return self.defer(req.id, move || Ok(json!(source.accounts(u.refresh.unwrap_or(false))?)));
            }
            Method::UsageHistory(u) => {
                let source = source.ok_or_else(RpcError::internal)?;
                return self.defer(req.id, move || {
                    let offset = u.utc_offset_minutes.map_or_else(usage::host_offset, |m| m as i32);
                    Ok(json!(source.history(u.refresh.unwrap_or(false), offset)?))
                });
            }
            Method::Captains => {
                let list = captains_of(b)?;
                if self.lists.len() < 32 || self.lists.contains_key(&host) {
                    self.lists.insert(host, (backend.clone(), list.clone()));
                }
                return Ok(json!({ "captains": list }));
            }
            Method::Open(o) => {
                self.revision = b.revision();
                let view = view_of(b, &o.captain_id)?;
                let (held, body) = Held::open(view, o.cursor.as_deref(), window::limit(o.limit));
                self.open = Some(Opened { host, backend, held });
                self.viewed = Instant::now();
                self.stale = false;
                return Ok(body);
            }
            Method::History(h) => {
                let view = view_of(b, &h.captain_id)?;
                let end = view.messages.iter().position(|m| m.id == h.before).ok_or_else(|| RpcError::not_found("That message is no longer available."))?;
                let start = window::start_for(&view.messages, end, window::limit(h.limit));
                return Ok(json!({ "messages": &view.messages[start..end], "has_more": start > 0 }));
            }
            Method::Close(t) => {
                if self.open.as_ref().is_some_and(|o| o.host == host && o.held.view.captain.id == t.captain_id) {
                    self.open = None;
                }
                return Ok(json!({}));
            }
            Method::Member(m) => {
                return match b.call(Call::Member { captain_id: m.captain_id, member_id: m.member_id })? {
                    Reply::Member(mut v) => {
                        let start = window::start_for(&v.messages, v.messages.len(), 100);
                        v.messages.drain(..start);
                        Ok(json!(v))
                    }
                    _ => Err(RpcError::internal()),
                };
            }
            Method::Doc(d) => return self.read_doc(req.id, backend, Call::Doc { captain_id: d.captain_id, doc_id: d.doc_id, member_id: d.member_id }),
            Method::Image(i) => {
                let full = i.size.as_deref() == Some("full");
                return match b.call(Call::Image { captain_id: i.captain_id, image_id: i.image_id, member_id: i.member_id, full })? {
                    Reply::Image(data) => Ok(json!(data)),
                    _ => Err(RpcError::internal()),
                };
            }
            Method::Send(s) => {
                let key = json!([self.device, host, s.captain_id, s.client_id]).to_string();
                let inner = self.inner.clone();
                // One send at a time, so a retry racing the original can't run twice.
                let _one = lock(&inner.sending);
                if let Some((_, queued)) = lock(&inner.state).sent.iter().find(|(k, _)| *k == key) {
                    return Ok(json!({ "queued": queued }));
                }
                self.spend()?;
                // Without the host, so a retry over another route is the same message.
                let once = crate::mobile::crypto::hex(&crate::mobile::crypto::sha256(&[self.device.as_bytes(), &[0], s.client_id.as_bytes()]));
                let Reply::Sent { queued } = b.send(s.captain_id, proto::text_ok(&s.text)?, &once)? else {
                    return Err(RpcError::internal());
                };
                let mut st = lock(&inner.state);
                st.sent.push_back((key, queued));
                if st.sent.len() > 1024 {
                    st.sent.pop_front();
                }
                st.lists.remove(&host);
                Ok(json!({ "queued": queued }))
            }
            Method::Stop(s) => done(Call::Stop { captain_id: s.captain_id, member_id: s.member_id }),
            Method::Approve(a) => done(Call::Approve { captain_id: a.captain_id, approval_id: a.approval_id, allow: a.allow }),
            Method::Choose(c) => {
                let view = view_of(b, &c.captain_id)?;
                let text = proto::answer_text(view.choice.as_ref(), &c.choice_id, &c.answers)?;
                self.spend()?;
                done(Call::Choose { captain_id: c.captain_id, choice_id: c.choice_id, text })
            }
            Method::Seen(t) => done(Call::Seen { captain_id: t.captain_id }),
            Method::Models(t) => {
                return match b.call(Call::Models { captain_id: t.captain_id })? {
                    Reply::Models(m) => Ok(json!(m)),
                    _ => Err(RpcError::internal()),
                };
            }
            Method::SetModel(m) => match b.call(Call::SetModel { captain_id: m.captain_id, model: m.model, effort: m.effort, context_window: m.context_window }) {
                Ok(Reply::Model(now)) => Ok(json!(now)),
                Ok(_) => Err(RpcError::internal()),
                Err(e) => Err(e),
            },
            Method::Settings(mut ask) => {
                use super::settings::Ask;
                if let Ask::Create { key, captain } = ask.as_mut() {
                    *key = crate::mobile::crypto::hex(&crate::mobile::crypto::sha256(&[b"create", &[0], self.device.as_bytes(), &[0], captain.client_id.as_bytes()]));
                    captain.client_id.clear();
                }
                if ask.costly() {
                    self.spend().map_err(|e| RpcError::new(&e.code, "You're doing that too quickly. Try again shortly."))?;
                }
                let reads = ask.reads();
                let result = match b.call(Call::Settings { ask: *ask }) {
                    Ok(Reply::Settings(a)) => Ok(a.body()),
                    Ok(_) => Err(RpcError::internal()),
                    Err(e) => Err(e),
                };
                if reads {
                    return result;
                }
                lock(&self.inner.state).lists.remove(&host);
                result
            }
        };
        self.stale = true;
        result
    }

    fn pump(&mut self) {
        if let Some(open) = self.open.as_mut() {
            let rev = open.backend.revision();
            let since = self.viewed.elapsed();
            let due = self.stale || match rev {
                Some(_) if rev != self.revision => since >= Duration::from_millis(300),
                Some(_) => since >= Duration::from_secs(5),
                None => since >= Duration::from_millis(if open.held.view.live.running { 700 } else { 2500 }),
            };
            let id = open.held.view.captain.id.clone();
            let host = open.host.clone();
            let mut events = Vec::new();
            let mut drop_it = false;
            if due {
                self.viewed = Instant::now();
                self.stale = false;
                self.revision = rev;
                match view_of(open.backend.as_ref(), &id) {
                    Ok(next) => events = open.held.update(next),
                    Err(e) => drop_it = e.code == "not_found" || e.code == "forbidden",
                }
            } else if rev.is_some() {
                if let Ok(Reply::Live(live)) = open.backend.call(Call::Live { captain_id: id.clone() }) {
                    // The end of a turn waits for the full view, so saved text lands first.
                    if live.running && live != open.held.view.live {
                        events.push(("captain.live", json!({ "captain_id": id, "live": live })));
                        open.held.view.live = live;
                    }
                }
            }
            for (name, data) in events {
                self.event(&host, name, data);
            }
            if drop_it {
                self.open = None;
            }
        }
        if self.listed.elapsed() < Duration::from_millis(1000) {
            return;
        }
        self.listed = Instant::now();
        let hosts = self.inner.authority.hosts();
        if self.hosts.as_ref() != Some(&hosts) {
            self.event("", "hosts.changed", json!({ "hosts": hosts }));
            self.lists.retain(|h, _| h.is_empty() || hosts.iter().any(|x| x.id == *h && x.relay));
            if self.open.as_ref().is_some_and(|o| !o.host.is_empty() && !hosts.iter().any(|x| x.id == o.host && x.relay)) {
                self.open = None;
            }
            self.hosts = Some(hosts);
        }
        let followed: Vec<(String, Arc<dyn Backend>)> = self.lists.iter().map(|(h, (b, _))| (h.clone(), b.clone())).collect();
        for (host, backend) in followed {
            let Ok(list) = self.cached(&host, backend.as_ref()) else { continue };
            if let Some((_, held)) = self.lists.get_mut(&host) {
                if *held != list {
                    *held = list.clone();
                    self.event(&host, "captains.changed", json!({ "captains": list }));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_handshakes_are_capped_and_evicted() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let mut s = Slots::default();
        let mut held: Vec<_> = (0..MAX_PENDING_EACH as u64).map(|i| s.wait(i, ip("192.168.1.5"))).collect();
        let _newer = s.wait(100, ip("::ffff:192.168.1.5"));
        assert!(held[0].try_recv().is_ok() && held[1].try_recv().is_err());
        assert!(!s.admit(0) && s.admit(1));
        let mut many: Vec<_> = (0..MAX_PENDING as u64).map(|i| s.wait(200 + i, IpAddr::from([10, 0, 0, i as u8]))).collect();
        assert_eq!(s.pending.len(), MAX_PENDING);
        assert!(held[2].try_recv().is_ok() && many[0].try_recv().is_err());
        assert_eq!(source(ip("fd00::1")), source(ip("fd00::2")));
        assert_ne!(source(ip("fd7a:115c:a1e0::1")), source(ip("fd7a:115c:a1e0::2")));
        let mut local = Slots::default();
        let _all: Vec<_> = (0..MAX_PENDING as u64).map(|i| local.wait(i, ip("127.0.0.1"))).collect();
        assert_eq!(local.pending.len(), MAX_PENDING);
    }
}
