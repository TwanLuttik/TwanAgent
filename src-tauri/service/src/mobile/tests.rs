use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message as Frame;

use super::crypto::*;
use super::demo::{Demo, MemoryTrust};
use super::gateway::{lock, runtime, Gateway};
use super::net::Bind;

struct Client {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    up: Channel,
    down: Channel,
    t: [u8; 32],
    next: u64,
    events: Vec<Value>,
}

impl Client {
    async fn connect(url: &str, owner: &[u8]) -> Self {
        let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        let eph = Ephemeral::new().unwrap();
        let (c_eph, c_nonce) = (eph.public, random::<32>());
        ws.send(Frame::text(json!({"t":"hello","v":1,"eph":b64(&c_eph),"nonce":b64(&c_nonce)}).to_string())).await.unwrap();
        let ch: Value = serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        let cert: Signed = serde_json::from_value(ch["cert"].clone()).unwrap();
        let body = cert.host(owner).unwrap();
        let s_eph = unb64_32(ch["eph"].as_str().unwrap()).unwrap();
        let t = transcript(&c_eph, &c_nonce, &s_eph, &unb64_32(ch["nonce"].as_str().unwrap()).unwrap(), &cert.open("host", owner).unwrap());
        assert!(verify(&unb64(&body.key).unwrap(), &host_hs(&t), ch["sig"].as_str().unwrap()));
        let (c2s, s2c) = derive(&eph.agree(&s_eph).unwrap(), &t).unwrap();
        Self { ws, up: Channel::new(&c2s), down: Channel::new(&s2c), t, next: 0, events: vec![] }
    }
    async fn send(&mut self, v: Value) {
        let f = self.up.seal(v.to_string().as_bytes()).unwrap();
        self.ws.send(Frame::binary(f)).await.unwrap();
    }
    async fn recv(&mut self) -> Option<Value> {
        loop {
            match tokio::time::timeout(Duration::from_secs(10), self.ws.next()).await.expect("timely") {
                Some(Ok(Frame::Binary(b))) => return Some(serde_json::from_slice(&self.down.open(&b).unwrap()).unwrap()),
                Some(Ok(Frame::Ping(_) | Frame::Pong(_))) => {}
                _ => return None,
            }
        }
    }
    async fn first(&mut self, v: Value) -> Value {
        self.send(v).await;
        self.recv().await.unwrap()
    }
    fn pair(&self, key: &SigningKey, secret: &[u8]) -> Value {
        json!({"t":"pair","key":key.public_b64(),"name":"Phone","platform":"ios","proof":b64(&pair_proof(secret, &self.t, &key.public())),"sig":key.sign(&dev_hs(&self.t))})
    }
    fn auth(&self, key: &SigningKey, grant: &Value) -> Value {
        json!({"t":"auth","grant":grant,"sig":key.sign(&dev_hs(&self.t))})
    }
    async fn rpc(&mut self, method: &str, params: Value, host: Option<&str>) -> Value {
        self.next += 1;
        let mut req = json!({"id":self.next,"method":method,"params":params});
        if let Some(h) = host {
            req["host"] = json!(h);
        }
        self.send(req).await;
        loop {
            let v = self.recv().await.unwrap();
            if v["id"] == self.next {
                return v;
            }
            self.events.push(v);
        }
    }
    async fn until(&mut self, f: impl Fn(&Value) -> bool) {
        while !self.events.iter().any(&f) {
            let v = self.recv().await.unwrap();
            self.events.push(v);
        }
    }
}

fn gateway(pairs: bool) -> (Arc<MemoryTrust>, Gateway, String) {
    let pace = Duration::from_millis(5);
    let trust = Arc::new(MemoryTrust::new(pairs, Some(Arc::new(Demo::new(pace)))));
    let g = Gateway::new(trust.clone(), Arc::new(Demo::new(pace)));
    let _ = trust.gateway.set(g.clone());
    g.start(Bind::Fixed([127, 0, 0, 1].into()), 0);
    let url = g.endpoints()[0].clone();
    (trust, g, url)
}

fn secret(g: &Gateway) -> Vec<u8> {
    let link = g.offer("Owner").unwrap().link;
    let body: Value = serde_json::from_slice(&unb64(link.strip_prefix("twanagent://pair?d=").unwrap()).unwrap()).unwrap();
    unb64(body["secret"].as_str().unwrap()).unwrap()
}

#[test]
fn pairing_rpc_relay_and_revocation() {
    let (trust, g, url) = gateway(true);
    let owner = trust.owner.public();
    let key = SigningKey::from_seed(&[9; 32]).unwrap();
    let s = secret(&g);
    runtime().block_on(async {
        assert!(tokio_tungstenite::connect_async(url.replace("/mobile/v1", "/other")).await.is_err());
        let mut c = Client::connect(&url, &owner).await;
        let bad = c.pair(&key, &[0; 32]);
        assert_eq!(c.first(bad).await["code"], "invalid");

        let mut c = Client::connect(&url, &owner).await;
        let good = c.pair(&key, &s);
        let ready = c.first(good).await;
        assert_eq!(ready["t"], "ready");
        let grant = ready["grant"].clone();

        let mut again = Client::connect(&url, &owner).await;
        let reuse = again.pair(&key, &s);
        assert_eq!(again.first(reuse).await["code"], "expired");

        assert!(c.rpc("ping", json!({}), None).await["result"]["at"].is_i64());
        assert_eq!(c.rpc("captain_control", json!({"op":"list"}), None).await["error"]["code"], "forbidden");
        assert_eq!(c.rpc("captain.send", json!({"captain_id":"demo-juno","text":"x","client_id":"1","model":"m"}), None).await["error"]["code"], "invalid");
        assert_eq!(c.rpc("captains.list", json!({}), Some("elsewhere")).await["error"]["code"], "forbidden");
        assert_eq!(c.rpc("device.leave", json!({}), Some("demo-relay")).await["error"]["code"], "invalid");
        assert_eq!(c.rpc("captains.list", json!({}), None).await["result"]["captains"].as_array().unwrap().len(), 4);

        let snap = c.rpc("captain.open", json!({"captain_id":"demo-atlas","limit":5}), None).await["result"].clone();
        assert_eq!(snap["has_more"], true);
        let hist = c.rpc("captain.history", json!({"captain_id":"demo-atlas","before":snap["messages"][0]["id"],"limit":3}), None).await;
        assert_eq!(hist["result"]["messages"].as_array().unwrap().len(), 3);
        assert_eq!(c.rpc("captain.approve", json!({"captain_id":"demo-atlas","approval_id":"ap-1","allow":true}), None).await["result"], json!({}));
        c.until(|e| e["event"] == "captain.update" && e["data"]["approvals"] == json!([])).await;
        assert_eq!(c.rpc("captain.approve", json!({"captain_id":"demo-atlas","approval_id":"ap-1","allow":true}), None).await["error"]["code"], "conflict");

        assert_eq!(snap["model"]["model"], "grok-4.7");
        assert_eq!(c.rpc("captain.models", json!({"captain_id":"demo-atlas"}), None).await["result"]["groups"][0]["id"], "xai");
        assert_eq!(c.rpc("captain.set_model", json!({"captain_id":"demo-atlas","model":"grok-4.6","effort":"low"}), None).await["result"]["effort"], "low");
        c.until(|e| e["event"] == "captain.update" && e["data"]["model"]["model"] == "grok-4.6").await;
        assert_eq!(c.rpc("captain.set_model", json!({"captain_id":"demo-atlas","model":"grok-4.6","permission":"approve-all"}), None).await["error"]["code"], "invalid");
        assert_eq!(c.rpc("captain.set_model", json!({"captain_id":"demo-juno","model":"nope"}), Some("demo-relay")).await["error"]["code"], "not_found");

        let pic = c.rpc("captain.image", json!({"captain_id":"demo-nova","image_id":"demo-shot"}), Some("demo-relay")).await;
        assert_eq!(pic["result"]["width"], 800);
        assert_eq!(c.rpc("captain.image", json!({"captain_id":"demo-juno","image_id":"demo-shot"}), None).await["error"]["code"], "not_found");
        assert_eq!(c.rpc("captain.image", json!({"captain_id":"demo-nova","image_id":"demo-shot","path":"/etc/passwd"}), None).await["error"]["code"], "invalid");

        for host in [None, Some("demo-relay")] {
            let doc = c.rpc("captain.doc", json!({"captain_id":"demo-atlas","doc_id":"demo-doc-checkout"}), host).await;
            assert_eq!(doc["result"]["path"], "docs/checkout.md");
            assert_eq!(doc["result"]["docs"][0]["ref"], "plans/index.md#rollout");
            assert_eq!(doc["result"]["docs"].as_array().unwrap().len(), 1);
        }
        assert_eq!(c.rpc("captain.doc", json!({"captain_id":"demo-juno","doc_id":"demo-doc-checkout"}), None).await["error"]["code"], "not_found");
        assert_eq!(c.rpc("captain.doc", json!({"captain_id":"demo-atlas","doc_id":"x","path":"README.md"}), None).await["error"]["code"], "invalid");

        c.rpc("captain.open", json!({"captain_id":"demo-juno"}), Some("demo-relay")).await;
        let send = json!({"captain_id":"demo-juno","text":"hello","client_id":"k1"});
        assert_eq!(c.rpc("captain.send", send.clone(), Some("demo-relay")).await["result"]["queued"], false);
        assert_eq!(c.rpc("captain.send", send, Some("demo-relay")).await["result"]["queued"], false);
        c.until(|e| e["event"] == "captain.update" && e["host"] == "demo-relay" && e.to_string().contains("scripted reply")).await;

        let signed: Signed = serde_json::from_value(grant.clone()).unwrap();
        let id = signed.device(&owner).unwrap().device_id;
        lock(&trust.revoked).insert(id.clone());
        g.drop_device(&id);
        while c.recv().await.is_some() {}
        let mut c = Client::connect(&url, &owner).await;
        let a = c.auth(&key, &grant);
        assert_eq!(c.first(a).await["code"], "revoked");
    });
    g.stop();
}

impl Client {
    fn join(&self, key: &SigningKey, secret: &[u8; 32]) -> Value {
        json!({"t":"join","key":key.public_b64(),"name":"Ph\u{202e}one","platform":"ios","commit":b64(&join_commit(&self.t, &key.public(), secret)),"sig":key.sign(&dev_hs(&self.t))})
    }
    /// Ask to join and reveal. Returns the code the phone would show.
    async fn ask(url: &str, owner: &[u8; 32], key: &SigningKey, host: &[u8; 32]) -> (Self, String) {
        let mut c = Client::connect(url, owner).await;
        let mine = random::<32>();
        let ask = c.join(key, &mine);
        let reply = c.first(ask).await;
        assert_eq!(reply["t"], "join_nonce");
        assert_eq!(reply["identity"], b64(owner));
        c.send(json!({"t":"join_reveal","nonce":b64(&mine)})).await;
        let code = join_code(&c.t, owner, host, &key.public(), &mine, &unb64_32(reply["nonce"].as_str().unwrap()).unwrap());
        (c, code)
    }
}

async fn waiting(g: &Gateway, on: bool) -> Option<super::gateway::JoinRequest> {
    for _ in 0..400 {
        let r = g.join_request();
        if r.is_some() == on {
            return r;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("join request never changed");
}

#[test]
fn joining_by_address_needs_both_sides() {
    use super::gateway::Authority;
    let (trust, g, url) = gateway(true);
    let owner = trust.owner.public();
    let host = trust.credentials().unwrap().key.public();
    let key = SigningKey::from_seed(&[5; 32]).unwrap();
    runtime().block_on(async {
        let mut c = Client::connect(&url, &owner).await;
        let ask = c.join(&key, &[1; 32]);
        assert_eq!(c.first(ask).await["code"], "expired");
        g.offer("Owner").unwrap();

        // Nothing shows before the reveal, and a wrong reveal ends it.
        let mut c = Client::connect(&url, &owner).await;
        let ask = c.join(&key, &[1; 32]);
        assert_eq!(c.first(ask).await["t"], "join_nonce");
        assert!(g.join_request().is_none());
        let mut other = Client::connect(&url, &owner).await;
        let ask = other.join(&key, &[1; 32]);
        assert_eq!(other.first(ask).await["code"], "busy");
        assert_eq!(c.first(json!({"t":"join_reveal","nonce":b64(&[2; 32])})).await["code"], "invalid");

        let (mut c, code) = Client::ask(&url, &owner, &key, &host).await;
        let r = waiting(&g, true).await.unwrap();
        assert_eq!((r.code.as_str(), r.name.as_str(), r.phase), (code.as_str(), "Phone", "asking"));
        assert!(g.answer_join("someone-else", true).is_err());
        g.answer_join(&r.id, false).unwrap();
        assert_eq!(c.recv().await.unwrap()["code"], "declined");

        let (mut c, _) = Client::ask(&url, &owner, &key, &host).await;
        waiting(&g, true).await.unwrap();
        c.send(json!({"t":"join_cancel"})).await;
        waiting(&g, false).await;

        let (mut c, _) = Client::ask(&url, &owner, &key, &host).await;
        let r = waiting(&g, true).await.unwrap();
        g.answer_join(&r.id, true).unwrap();
        assert_eq!(c.recv().await.unwrap()["t"], "join_approved");
        assert_eq!(g.join_request().unwrap().phase, "approved");
        assert!(lock(&trust.devices).is_empty() && g.offering());
        let ready = c.first(json!({"t":"join_confirm"})).await;
        assert_eq!(ready["t"], "ready");
        let grant: Signed = serde_json::from_value(ready["grant"].clone()).unwrap();
        assert_eq!(grant.device(&owner).unwrap().scope, SCOPE);
        assert!(!g.offering());
        assert!(c.rpc("ping", json!({}), None).await["result"]["at"].is_i64());

        g.offer("Owner").unwrap();
        let (mut c, _) = Client::ask(&url, &owner, &key, &host).await;
        waiting(&g, true).await.unwrap();
        c.send(json!({"t":"join_confirm"})).await;
        g.cancel_offer();
        assert_eq!(c.recv().await.unwrap()["code"], "cancelled");
        assert_eq!(lock(&trust.devices).len(), 1);
    });
    g.stop();

    let (trust, g, url) = gateway(false);
    runtime().block_on(async {
        let mut c = Client::connect(&url, &trust.owner.public()).await;
        let ask = c.join(&key, &[1; 32]);
        assert_eq!(c.first(ask).await["code"], "unsupported");
    });
    g.stop();
}

#[test]
fn join_attempts_per_offer_are_capped() {
    let (trust, g, url) = gateway(true);
    let owner = trust.owner.public();
    let key = SigningKey::from_seed(&[6; 32]).unwrap();
    let s = secret(&g);
    runtime().block_on(async {
        for _ in 0..5 {
            let mut c = Client::connect(&url, &owner).await;
            let ask = c.join(&key, &[1; 32]);
            assert_eq!(c.first(ask).await["t"], "join_nonce");
            assert_eq!(c.first(json!({"t":"join_confirm"})).await["code"], "invalid");
        }
        let mut c = Client::connect(&url, &owner).await;
        let ask = c.join(&key, &[1; 32]);
        assert_eq!(c.first(ask).await["code"], "busy");
        // The QR secret still works.
        let mut c = Client::connect(&url, &owner).await;
        let good = c.pair(&key, &s);
        assert_eq!(c.first(good).await["t"], "ready");
    });
    g.stop();
}

#[test]
fn idle_connections_do_not_lock_the_gateway_out() {
    let (trust, g, url) = gateway(true);
    let addr = url.trim_start_matches("ws://").trim_end_matches("/mobile/v1").to_string();
    let _idle: Vec<_> = (0..40).map(|_| std::net::TcpStream::connect(&addr).unwrap()).collect();
    runtime().block_on(Client::connect(&url, &trust.owner.public()));
    g.stop();
}

#[test]
fn servers_refuse_pairing_and_relays_and_bad_frames_close() {
    let (trust, g, url) = gateway(false);
    let owner = trust.owner.public();
    let key = SigningKey::from_seed(&[8; 32]).unwrap();
    let grant = json!(trust.issue(&key.public_b64(), "Phone"));
    runtime().block_on(async {
        let mut c = Client::connect(&url, &owner).await;
        let p = c.pair(&key, &[1; 32]);
        assert_eq!(c.first(p).await["code"], "unsupported");

        let mut c = Client::connect(&url, &owner).await;
        let a = c.auth(&SigningKey::from_seed(&[7; 32]).unwrap(), &grant);
        assert_eq!(c.first(a).await["code"], "invalid");

        let mut c = Client::connect(&url, &owner).await;
        let a = c.auth(&key, &grant);
        assert_eq!(c.first(a).await["t"], "ready");
        assert_eq!(c.rpc("captains.list", json!({}), Some("demo-relay")).await["error"]["code"], "forbidden");
        c.ws.send(Frame::binary(vec![0u8; 40])).await.unwrap();
        assert!(c.recv().await.is_none());

        let mut c = Client::connect(&url, &owner).await;
        let a = c.auth(&key, &grant);
        c.first(a).await;
        assert_eq!(c.rpc("device.leave", json!({}), None).await["result"], json!({}));
        assert!(c.recv().await.is_none());
        let mut c = Client::connect(&url, &owner).await;
        let a = c.auth(&key, &grant);
        assert_eq!(c.first(a).await["code"], "unknown");
    });
    g.stop();
}

/// Holds account readings until released.
struct Slow(std::sync::Mutex<std::sync::mpsc::Receiver<()>>);

impl super::usage::Usage for Slow {
    fn accounts(&self, _: bool) -> super::proto::RpcResult<super::usage::Accounts> {
        let _ = lock(&self.0).recv_timeout(Duration::from_secs(8));
        Ok(Default::default())
    }
    fn history(&self, _: bool, _: i32) -> super::proto::RpcResult<super::usage::History> {
        Err(super::proto::RpcError::unavailable("Later."))
    }
}

#[test]
fn settings_work_directly_and_relayed() {
    let (trust, g, url) = gateway(true);
    let key = SigningKey::from_seed(&[6; 32]).unwrap();
    let s = secret(&g);
    runtime().block_on(async {
        let mut c = Client::connect(&url, &trust.owner.public()).await;
        let good = c.pair(&key, &s);
        let ready = c.first(good).await;
        assert!(ready["features"].as_array().unwrap().contains(&json!("settings")));
        c.rpc("captains.list", json!({}), None).await;
        let setup = c.rpc("captain.setup", json!({}), None).await["result"].clone();
        let req = json!({"client_id":"c1","name":"Fresh","project_id":setup["projects"][0]["id"]});
        let made = c.rpc("captain.create", req.clone(), None).await["result"]["captain"]["id"].clone();
        assert!(made.is_string());
        assert_eq!(c.rpc("captain.create", req, None).await["result"]["captain"]["id"], made);
        c.until(|e| e["event"] == "captains.changed" && e.to_string().contains("Fresh")).await;
        c.rpc("captain.open", json!({"captain_id":made}), None).await;
        let out = c.rpc("captain.update_settings", json!({"captain_id":made,"patch":{"name":"Renamed","skills":null}}), None).await;
        assert_eq!(out["result"]["captain"]["name"], "Renamed");
        c.until(|e| e["event"] == "captain.update" && e["data"]["captain"]["name"] == "Renamed").await;
        assert_eq!(c.rpc("captain.update_settings", json!({"captain_id":made,"patch":{"home":"/"}}), None).await["error"]["code"], "invalid");

        let far = c.rpc("captain.settings", json!({"captain_id":"demo-atlas"}), Some("demo-relay")).await["result"].clone();
        let run = json!({"captain_id":"demo-atlas","routine_id":far["routines"][0]["id"]});
        assert!(c.rpc("captain.routine_run", run.clone(), Some("demo-relay")).await["result"]["routines"].is_array());
        let mut last = Value::Null;
        for _ in 0..10 {
            last = c.rpc("captain.routine_run", run.clone(), Some("demo-relay")).await;
        }
        assert_eq!(last["error"]["code"], "rate_limited");
    });
    g.stop();

    let (trust, g, url) = gateway(false);
    let grant = json!(trust.issue(&key.public_b64(), "Phone"));
    runtime().block_on(async {
        let mut c = Client::connect(&url, &trust.owner.public()).await;
        let a = c.auth(&key, &grant);
        assert!(c.first(a).await["features"].as_array().unwrap().contains(&json!("settings")));
    });
    g.stop();
}

#[test]
fn usage_is_served_by_the_desktop_only() {
    let (trust, g, url) = gateway(true);
    let key = SigningKey::from_seed(&[4; 32]).unwrap();
    let s = secret(&g);
    runtime().block_on(async {
        let mut c = Client::connect(&url, &trust.owner.public()).await;
        let good = c.pair(&key, &s);
        let ready = c.first(good).await;
        assert!(ready["features"].as_array().unwrap().contains(&json!("usage")));

        let got = c.rpc("usage.accounts", json!({}), None).await["result"].clone();
        assert!(got["fetched_at"].is_i64());
        let accounts = got["accounts"].as_array().unwrap();
        assert_eq!(accounts[0]["name"], "Grok");
        assert!(accounts.iter().any(|a| a["connected"] == false));
        assert!(!got.to_string().contains("null"));

        let got = c.rpc("usage.history", json!({"refresh":true,"utc_offset_minutes":-300}), None).await["result"].clone();
        let reports = got["reports"].as_array().unwrap();
        assert_eq!(reports.iter().map(|r| r["range"].as_str().unwrap()).collect::<Vec<_>>(), ["24h", "7d", "30d", "90d"]);
        for r in reports {
            assert!(r["tokens"].as_u64().unwrap() > 0 && r["avg_turn_ms"].is_u64());
            assert_eq!(r["buckets"].as_array().unwrap().iter().map(|b| b["tokens"].as_u64().unwrap()).sum::<u64>(), r["tokens"].as_u64().unwrap());
        }
        assert_eq!((reports[1]["buckets"][0]["at"].as_i64().unwrap() - 300 * 60_000) % 86_400_000, 0);
        assert!(c.rpc("usage.history", Value::Null, None).await["result"]["generated_at"].is_i64());

        for bad in [json!({"utc_offset_minutes":841}), json!({"utc_offset_minutes":-841}), json!({"refresh":"yes"}), json!({"workspace":"/x"})] {
            assert_eq!(c.rpc("usage.history", bad, None).await["error"]["code"], "invalid");
        }
        for m in ["usage.accounts", "usage.history"] {
            assert_eq!(c.rpc(m, json!({}), Some("demo-relay")).await["error"]["code"], "invalid");
        }
    });
    g.stop();

    let (trust, g, url) = gateway(false);
    let grant = json!(trust.issue(&key.public_b64(), "Phone"));
    runtime().block_on(async {
        let mut c = Client::connect(&url, &trust.owner.public()).await;
        let a = c.auth(&key, &grant);
        let ready = c.first(a).await;
        assert!(!ready["features"].as_array().unwrap().contains(&json!("usage")));
        for m in ["usage.accounts", "usage.history"] {
            assert_eq!(c.rpc(m, json!({}), None).await["error"]["code"], "forbidden");
            assert_eq!(c.rpc(m, json!({"x":1}), None).await["error"]["code"], "forbidden");
        }
    });
    g.stop();
}

#[test]
fn slow_usage_does_not_hold_up_captains() {
    let (release, wait) = std::sync::mpsc::channel();
    let mut trust = MemoryTrust::new(true, None);
    trust.usage = Some(Arc::new(Slow(std::sync::Mutex::new(wait))));
    let trust = Arc::new(trust);
    let g = Gateway::new(trust.clone(), Arc::new(Demo::new(Duration::from_millis(5))));
    let _ = trust.gateway.set(g.clone());
    g.start(Bind::Fixed([127, 0, 0, 1].into()), 0);
    let url = g.endpoints()[0].clone();
    let key = SigningKey::from_seed(&[3; 32]).unwrap();
    let s = secret(&g);
    runtime().block_on(async {
        let mut c = Client::connect(&url, &trust.owner.public()).await;
        let good = c.pair(&key, &s);
        c.first(good).await;
        let started = std::time::Instant::now();
        for id in 100..106 {
            c.send(json!({"id":id,"method":"usage.accounts","params":{}})).await;
        }
        assert_eq!(c.rpc("usage.accounts", json!({}), None).await["error"]["code"], "rate_limited");
        assert!(c.rpc("captains.list", json!({}), None).await["result"]["captains"].is_array());
        assert!(started.elapsed() < Duration::from_secs(5));
        drop(release);
        for id in 100..106 {
            c.until(|e| e["id"] == id && e["result"]["accounts"] == json!([])).await;
        }
        assert_eq!(c.rpc("usage.history", json!({}), None).await["error"]["code"], "unavailable");
    });
    g.stop();
}
