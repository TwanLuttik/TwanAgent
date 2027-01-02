//! Deterministic vectors shared with the mobile app. The keys are fixed test bytes.

use super::crypto::*;
use serde_json::{json, Value};

// ring only makes random X25519 keys, so these were computed once with Node's crypto
// from the fixed secrets below.
const C_EPH: &str = "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM";
const S_EPH: &str = "D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA";
const SHARED: &str = "ngBAmO_AkdTsJmO06fXP1NcGRXFpC0vql6sUarnzUFY";

fn keypair(byte: u8) -> (SigningKey, Value) {
    let key = SigningKey::from_seed(&[byte; 32]).unwrap();
    let v = json!({ "seed": b64(&[byte; 32]), "public": key.public_b64() });
    (key, v)
}

fn signed(kind: &str, s: &Signed) -> Value {
    let raw = unb64(&s.payload).unwrap();
    let mut msg = format!("twanagent-mobile-v1:{kind}:").into_bytes();
    msg.extend_from_slice(&raw);
    json!({ "kind": kind, "payload_json": String::from_utf8(raw).unwrap(), "signed_bytes": b64(&msg), "envelope": s })
}

fn vectors() -> Value {
    let (owner, owner_v) = keypair(1);
    let (host, host_v) = keypair(2);
    let (device, device_v) = keypair(3);
    let at = 1_800_000_000_000i64;
    let cert = Signed::seal("host", &HostCert {
        v: 1, host_id: "host_example".into(), name: "Example desktop".into(), kind: "desktop".into(),
        key: host.public_b64(), issued_at: at,
    }, &owner);
    let grant = Signed::seal("device", &DeviceGrant {
        v: 1, device_id: "dev_example".into(), name: "Example phone".into(), key: device.public_b64(),
        scope: SCOPE.into(), issued_at: at,
    }, &owner);
    let raw = cert.open("host", &owner.public()).unwrap();
    assert!(grant.device(&owner.public()).is_some());
    assert!(grant.open("host", &owner.public()).is_none());
    let (c_eph, s_eph, shared) = (unb64_32(C_EPH).unwrap(), unb64_32(S_EPH).unwrap(), unb64_32(SHARED).unwrap());
    let (c_nonce, s_nonce, secret) = ([0x33u8; 32], [0x44u8; 32], [0x55u8; 32]);
    let t = transcript(&c_eph, &c_nonce, &s_eph, &s_nonce, &raw);
    let host_sig = host.sign(&host_hs(&t));
    let dev_sig = device.sign(&dev_hs(&t));
    let proof = b64(&pair_proof(&secret, &t, &device.public()));
    assert!(pair_proof_ok(&secret, &t, &device.public(), &proof));
    let (c2s, s2c) = derive(&shared, &t).unwrap();

    let frame = |ch: &mut Channel, key: &[u8; 32], counter: u64, plain: &str| {
        let sealed = ch.seal(plain.as_bytes()).unwrap();
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&counter.to_be_bytes());
        let mut check = Channel::new(key);
        for _ in 0..counter {
            check.seal(b"").unwrap();
        }
        assert_eq!(check.open(&sealed).unwrap(), plain.as_bytes());
        json!({ "counter": counter, "nonce": b64(&nonce), "plaintext": plain, "frame": b64(&sealed) })
    };
    let auth = format!(r#"{{"t":"auth","grant":{},"sig":"{dev_sig}"}}"#, serde_json::to_string(&grant).unwrap());
    let host_json = format!(r#"{{"id":"host_example","name":"Example desktop","kind":"desktop","endpoints":["ws://192.0.2.10:8742/mobile/v1"],"relay":false,"key":"{}"}}"#, host.public_b64());
    let ready = format!(r#"{{"t":"ready","grant":{},"host":{host_json},"hosts":[{host_json}],"features":["captains"]}}"#, serde_json::to_string(&grant).unwrap());
    let (mut up, mut down) = (Channel::new(&c2s), Channel::new(&s2c));
    let link_json = format!(
        r#"{{"v":1,"identity":"{}","identity_name":"Example owner","endpoints":["ws://192.0.2.10:8742/mobile/v1"],"secret":"{}","expires_at":{}}}"#,
        owner.public_b64(), b64(&secret), at + 300_000
    );
    let (c_secret, s_secret) = ([0x66u8; 32], [0x77u8; 32]);
    let commit = b64(&join_commit(&t, &device.public(), &c_secret));
    json!({
        "join": {
            "client_secret": b64(&c_secret),
            "server_secret": b64(&s_secret),
            "commit": commit,
            "code": join_code(&t, &owner.public(), &host.public(), &device.public(), &c_secret, &s_secret),
            "join": { "t": "join", "key": device.public_b64(), "name": "Example phone", "platform": "ios", "commit": commit, "sig": dev_sig },
            "join_nonce": { "t": "join_nonce", "nonce": b64(&s_secret), "identity": owner.public_b64(), "identity_name": "Example owner", "expires_at": at + 120_000 },
            "join_reveal": { "t": "join_reveal", "nonce": b64(&c_secret) },
        },
        "note": "All binary values are base64url without padding. Keys are fixed test bytes; never use them. X25519 values were computed with Node's crypto, everything else with src-tauri/service/src/mobile/crypto.rs.",
        "keys": {
            "owner": owner_v, "host": host_v, "device": device_v,
            "client_eph": { "secret": b64(&[0x11; 32]), "public": C_EPH },
            "server_eph": { "secret": b64(&[0x22; 32]), "public": S_EPH },
        },
        "owner_fingerprint": fingerprint(&owner.public()),
        "host_cert": signed("host", &cert),
        "device_grant": signed("device", &grant),
        "pairing": { "json": link_json, "link": format!("twanagent://pair?d={}", b64(link_json.as_bytes())), "secret": b64(&secret) },
        "handshake": {
            "hello": { "t": "hello", "v": 1, "eph": C_EPH, "nonce": b64(&c_nonce) },
            "challenge": { "t": "challenge", "v": 1, "eph": S_EPH, "nonce": b64(&s_nonce), "cert": cert, "sig": host_sig },
            "cert_hash": b64(&sha256(&[&raw])),
            "transcript": b64(&t),
            "host_sig_bytes": b64(&host_hs(&t)),
            "host_sig": host_sig,
            "shared": SHARED,
            "c2s_key": b64(&c2s),
            "s2c_key": b64(&s2c),
            "dev_sig_bytes": b64(&dev_hs(&t)),
            "dev_sig": dev_sig,
            "pair_proof": proof,
            "pair": { "t": "pair", "key": device.public_b64(), "name": "Example phone", "platform": "ios", "proof": proof, "sig": dev_sig },
        },
        "frames": {
            "c2s": frame(&mut up, &c2s, 0, &auth),
            "s2c": frame(&mut down, &s2c, 0, &ready),
            "c2s_next": frame(&mut up, &c2s, 1, r#"{"id":1,"method":"ping","params":{}}"#),
            "s2c_next": frame(&mut down, &s2c, 1, r#"{"id":1,"result":{"at":1800000000000}}"#),
        },
    })
}

#[test]
fn published_vectors_match() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../docs/mobile-protocol-vectors.json");
    let now = vectors();
    if std::env::var_os("UPDATE_MOBILE_VECTORS").is_some() {
        std::fs::write(path, serde_json::to_string_pretty(&now).unwrap() + "\n").unwrap();
    }
    let held: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(held, now);
}

#[test]
fn tampering_and_low_order_points_fail() {
    assert!(Ephemeral::new().unwrap().agree(&[0; 32]).is_none());
    assert!(derive(&[0; 32], &[1; 32]).is_none());
    let (a, b) = (Ephemeral::new().unwrap(), Ephemeral::new().unwrap());
    let (ap, bp) = (a.public, b.public);
    assert_eq!(a.agree(&bp), b.agree(&ap));
    let mut sealed = Channel::new(&[7; 32]).seal(b"hi").unwrap();
    sealed[0] ^= 1;
    assert!(Channel::new(&[7; 32]).open(&sealed).is_none());
}
