//! Primitives of mobile protocol v1. See docs/mobile-protocol.md.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use ring::{aead, agreement, digest, hkdf, hmac, signature};
use serde::{Deserialize, Serialize};

pub const VERSION: u32 = 1;
pub const SCOPE: &str = "captains";
const PREFIX: &str = "twanagent-mobile-v1:";

pub fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn unb64(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text.as_bytes()).ok()
}

pub fn unb64_32(text: &str) -> Option<[u8; 32]> {
    unb64(text)?.try_into().ok()
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    // Without randomness nothing here is safe to continue.
    SystemRandom::new().fill(&mut out).expect("system randomness");
    out
}

pub fn random_id(prefix: &str) -> String {
    format!("{prefix}_{}", hex(&random::<8>()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut ctx = digest::Context::new(&digest::SHA256);
    for part in parts {
        ctx.update(part);
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(ctx.finish().as_ref());
    out
}

/// Short, human-comparable form of a public key: `1a2b-3c4d-5e6f-7a8b`.
pub fn fingerprint(key: &[u8]) -> String {
    let text = hex(&sha256(&[key])[..8]);
    text.as_bytes()
        .chunks(4)
        .map(|c| String::from_utf8_lossy(c).into_owned())
        .collect::<Vec<_>>()
        .join("-")
}

/// An Ed25519 signing key.
pub struct SigningKey {
    pair: signature::Ed25519KeyPair,
}

impl SigningKey {
    pub fn from_seed(seed: &[u8]) -> Option<Self> {
        signature::Ed25519KeyPair::from_seed_unchecked(seed).ok().map(|pair| Self { pair })
    }

    pub fn public(&self) -> [u8; 32] {
        use signature::KeyPair;
        let mut out = [0u8; 32];
        out.copy_from_slice(self.pair.public_key().as_ref());
        out
    }

    pub fn public_b64(&self) -> String {
        b64(&self.public())
    }

    pub fn sign(&self, message: &[u8]) -> String {
        b64(self.pair.sign(message).as_ref())
    }
}

pub fn verify(key: &[u8], message: &[u8], sig: &str) -> bool {
    let Some(sig) = unb64(sig).filter(|s| s.len() == 64) else { return false };
    key.len() == 32 && signature::UnparsedPublicKey::new(&signature::ED25519, key).verify(message, &sig).is_ok()
}

fn tagged(tag: &str, rest: &[&[u8]]) -> Vec<u8> {
    let mut out = format!("{PREFIX}{tag}:").into_bytes();
    for part in rest {
        out.extend_from_slice(part);
    }
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Signed {
    pub payload: String,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostCert {
    pub v: u32,
    pub host_id: String,
    pub name: String,
    pub kind: String,
    pub key: String,
    pub issued_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceGrant {
    pub v: u32,
    pub device_id: String,
    pub name: String,
    pub key: String,
    pub scope: String,
    pub issued_at: i64,
}

impl Signed {
    pub fn seal<T: Serialize>(kind: &str, body: &T, key: &SigningKey) -> Self {
        let raw = serde_json::to_vec(body).unwrap_or_default();
        Self { payload: b64(&raw), sig: key.sign(&tagged(kind, &[&raw])) }
    }

    /// The payload bytes, only when `owner` signed them as `kind`.
    pub fn open(&self, kind: &str, owner: &[u8]) -> Option<Vec<u8>> {
        if self.payload.len() > 4096 {
            return None;
        }
        let raw = unb64(&self.payload)?;
        verify(owner, &tagged(kind, &[&raw]), &self.sig).then_some(raw)
    }

    pub fn host(&self, owner: &[u8]) -> Option<HostCert> {
        let cert: HostCert = serde_json::from_slice(&self.open("host", owner)?).ok()?;
        (cert.v == VERSION
            && !cert.host_id.is_empty()
            && matches!(cert.kind.as_str(), "desktop" | "server")
            && unb64_32(&cert.key).is_some())
        .then_some(cert)
    }

    pub fn device(&self, owner: &[u8]) -> Option<DeviceGrant> {
        let grant: DeviceGrant = serde_json::from_slice(&self.open("device", owner)?).ok()?;
        (grant.v == VERSION && !grant.device_id.is_empty() && grant.scope == SCOPE && unb64_32(&grant.key).is_some())
            .then_some(grant)
    }
}

pub fn transcript(c_eph: &[u8; 32], c_nonce: &[u8; 32], s_eph: &[u8; 32], s_nonce: &[u8; 32], cert: &[u8]) -> [u8; 32] {
    let head = format!("{PREFIX}hs");
    sha256(&[head.as_bytes(), c_eph, c_nonce, s_eph, s_nonce, &sha256(&[cert])])
}

pub fn host_hs(t: &[u8; 32]) -> Vec<u8> {
    tagged("host-hs", &[t])
}

pub fn dev_hs(t: &[u8; 32]) -> Vec<u8> {
    tagged("dev-hs", &[t])
}

pub fn pair_proof(secret: &[u8], t: &[u8; 32], device: &[u8; 32]) -> [u8; 32] {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let mut out = [0u8; 32];
    out.copy_from_slice(hmac::sign(&key, &tagged("pair", &[t, device])).as_ref());
    out
}

/// Constant-time check of a pairing proof.
pub fn pair_proof_ok(secret: &[u8], t: &[u8; 32], device: &[u8; 32], proof: &str) -> bool {
    let Some(proof) = unb64(proof) else { return false };
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    hmac::verify(&key, &tagged("pair", &[t, device]), &proof).is_ok()
}

/// The phone's commitment to its secret when pairing by address.
pub fn join_commit(t: &[u8; 32], device: &[u8; 32], secret: &[u8; 32]) -> [u8; 32] {
    sha256(&[&tagged("join-commit", &[t, device, secret])])
}

/// Six digits both screens show when pairing by address.
pub fn join_code(t: &[u8; 32], owner: &[u8; 32], host: &[u8; 32], device: &[u8; 32], client: &[u8; 32], server: &[u8; 32]) -> String {
    let d = sha256(&[&tagged("join-code", &[t, owner, host, device, client, server])]);
    let mut head = [0u8; 8];
    head.copy_from_slice(&d[..8]);
    format!("{:06}", u64::from_be_bytes(head) % 1_000_000)
}

/// One side's ephemeral X25519 key.
pub struct Ephemeral {
    key: agreement::EphemeralPrivateKey,
    pub public: [u8; 32],
}

impl Ephemeral {
    pub fn new() -> Option<Self> {
        let key = agreement::EphemeralPrivateKey::generate(&agreement::X25519, &SystemRandom::new()).ok()?;
        let public: [u8; 32] = key.compute_public_key().ok()?.as_ref().try_into().ok()?;
        Some(Self { key, public })
    }

    pub fn agree(self, peer: &[u8; 32]) -> Option<[u8; 32]> {
        let peer = agreement::UnparsedPublicKey::new(&agreement::X25519, peer);
        let shared = agreement::agree_ephemeral(self.key, &peer, |s| <[u8; 32]>::try_from(s).ok()).ok()??;
        (shared != [0u8; 32]).then_some(shared)
    }
}

struct Len32;
impl hkdf::KeyType for Len32 {
    fn len(&self) -> usize {
        32
    }
}

fn expand(shared: &[u8; 32], t: &[u8; 32], info: &str) -> [u8; 32] {
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, t).extract(shared);
    let info = [info.as_bytes()];
    let mut out = [0u8; 32];
    prk.expand(&info, Len32).and_then(|okm| okm.fill(&mut out)).expect("32 bytes fit HKDF");
    out
}

/// (client to server, server to client).
pub fn derive(shared: &[u8; 32], t: &[u8; 32]) -> Option<([u8; 32], [u8; 32])> {
    if *shared == [0u8; 32] {
        return None;
    }
    Some((expand(shared, t, "twanagent-mobile-v1:c2s"), expand(shared, t, "twanagent-mobile-v1:s2c")))
}

/// One direction of the encrypted channel.
pub struct Channel {
    key: aead::LessSafeKey,
    counter: u64,
}

impl Channel {
    pub fn new(key: &[u8; 32]) -> Self {
        let key = aead::UnboundKey::new(&aead::CHACHA20_POLY1305, key).expect("32-byte key");
        Self { key: aead::LessSafeKey::new(key), counter: 0 }
    }

    fn nonce(&mut self) -> Option<aead::Nonce> {
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&self.counter.to_be_bytes());
        self.counter = self.counter.checked_add(1)?;
        Some(aead::Nonce::assume_unique_for_key(nonce))
    }

    pub fn seal(&mut self, plain: &[u8]) -> Option<Vec<u8>> {
        let nonce = self.nonce()?;
        let mut buf = plain.to_vec();
        self.key.seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut buf).ok()?;
        Some(buf)
    }

    pub fn open(&mut self, sealed: &[u8]) -> Option<Vec<u8>> {
        let nonce = self.nonce()?;
        let mut buf = sealed.to_vec();
        let len = self.key.open_in_place(nonce, aead::Aad::empty(), &mut buf).ok()?.len();
        buf.truncate(len);
        Some(buf)
    }
}
