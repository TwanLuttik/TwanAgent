//! The owner identity: one Ed25519 key that owns this desktop's servers and phones.
//! Unrelated to `remote::identity`, which names a single server.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use twanagent_service::mobile::crypto::{self, SigningKey};
use twanagent_service::mobile::server::write_private;

/// Debug builds keep their key in a separate secret store but share the data folder.
pub const FILE: &str = if cfg!(debug_assertions) { "owner.dev.json" } else { "owner.json" };
pub const DEFAULT_NAME: &str = "My TwanAgent";

pub trait Vault {
    fn get(&self) -> Result<Option<String>, String>;
    fn set(&self, value: &str) -> Result<(), String>;
}

pub struct Keychain;

impl Vault for Keychain {
    fn get(&self) -> Result<Option<String>, String> {
        crate::secrets::get_owner_secret().map_err(|e| e.to_string())
    }
    fn set(&self, value: &str) -> Result<(), String> {
        crate::secrets::set_owner_secret(value).map_err(|e| e.to_string())
    }
}

/// Both private seeds live in one keychain item.
#[derive(Serialize, Deserialize)]
struct Seeds {
    owner: String,
    host: String,
}

pub struct Keys {
    pub owner: SigningKey,
    pub host_seed: [u8; 32],
}

impl Keys {
    pub fn host(&self) -> SigningKey {
        SigningKey::from_seed(&self.host_seed).expect("32-byte seed")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub key: String,
    pub paired_at: i64,
    pub last_seen: i64,
}

/// A server this identity owns, as last seen.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Known {
    pub host_id: String,
    /// The host key phones pin.
    pub key: String,
    pub name: String,
    pub endpoints: Vec<String>,
    /// The user released it. It is not enrolled again on its own.
    pub released: bool,
    /// A revocation or turning access off has not reached it yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub owed: bool,
}

/// A removed server whose release hasn't landed. Its token waits in secure storage.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Leaving {
    pub host_id: String,
    pub name: String,
    pub machine: Option<crate::remote::config::Machine>,
}

/// Everything public about the identity. No secrets here.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Record {
    pub public: String,
    pub name: String,
    pub host_id: String,
    pub created_at: i64,
    pub enabled: bool,
    pub lan: bool,
    pub devices: Vec<Device>,
    /// By desktop server id.
    pub servers: BTreeMap<String, Known>,
    /// Releases still owed, by a key of their own.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub leaving: BTreeMap<String, Leaving>,
    /// The key outlived its record. Servers may still admit phones this record
    /// doesn't list, so every server is checked even with access off.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub recovered: bool,
}

impl Record {
    pub fn allowed(&self) -> BTreeMap<String, String> {
        self.devices.iter().map(|d| (d.id.clone(), d.key.clone())).collect()
    }
}

pub fn save(dir: &Path, record: &Record) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(record).map_err(|e| e.to_string())?;
    write_private(&dir.join(FILE), &bytes).map_err(|e| format!("Couldn't save owner settings: {e}"))
}

fn parse(raw: &str) -> Result<Keys, String> {
    let bad = || "The stored owner identity is damaged. It was left untouched.".to_string();
    let seeds: Seeds = serde_json::from_str(raw).map_err(|_| bad())?;
    let owner = crypto::unb64_32(&seeds.owner).and_then(|s| SigningKey::from_seed(&s)).ok_or_else(bad)?;
    let host_seed = crypto::unb64_32(&seeds.host).ok_or_else(bad)?;
    Ok(Keys { owner, host_seed })
}

/// Load the identity, creating one only when neither the key nor its record exists.
pub fn ensure(dir: &Path, vault: &dyn Vault) -> Result<(Keys, Record), String> {
    let record: Option<Record> = match std::fs::read(dir.join(FILE)) {
        Ok(bytes) => Some(serde_json::from_slice(&bytes).map_err(|_| "The owner settings file is damaged. It was left untouched.".to_string())?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Couldn't read owner settings: {e}")),
    };
    let mut recovered = false;
    let keys = match vault.get()? {
        Some(raw) => {
            recovered = record.is_none();
            parse(&raw)?
        }
        None if record.is_some() => {
            return Err("Your owner identity is missing from secure storage. A new one was not created, so your servers stay claimed by the original.".into());
        }
        None => {
            let seeds = Seeds { owner: crypto::b64(&crypto::random::<32>()), host: crypto::b64(&crypto::random::<32>()) };
            let raw = serde_json::to_string(&seeds).map_err(|e| e.to_string())?;
            vault.set(&raw)?;
            parse(&raw)?
        }
    };
    let public = keys.owner.public_b64();
    let record = match record {
        Some(r) if r.public != public => return Err("The owner identity in secure storage doesn't match this app's settings. Nothing was changed.".into()),
        Some(r) => r,
        None => {
            let r = Record { public, name: DEFAULT_NAME.into(), host_id: crypto::random_id("host"), created_at: twanagent_service::mobile::gateway::now_ms(), recovered, ..Default::default() };
            save(dir, &r)?;
            r
        }
    };
    Ok((keys, record))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    pub struct Memory(pub RefCell<Option<String>>, pub bool);
    impl Vault for Memory {
        fn get(&self) -> Result<Option<String>, String> {
            if self.1 { Err("locked".into()) } else { Ok(self.0.borrow().clone()) }
        }
        fn set(&self, v: &str) -> Result<(), String> {
            *self.0.borrow_mut() = Some(v.into());
            Ok(())
        }
    }

    #[test]
    fn identity_is_created_once_and_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Memory::default();
        assert!(ensure(dir.path(), &Memory(RefCell::default(), true)).is_err());
        assert!(!dir.path().join(FILE).exists());
        let (_, first) = ensure(dir.path(), &vault).unwrap();
        let (_, again) = ensure(dir.path(), &vault).unwrap();
        assert_eq!(first, again);
        let raw = vault.0.borrow().clone().unwrap();
        let seeds: Seeds = serde_json::from_str(&raw).unwrap();
        assert!(!std::fs::read_to_string(dir.path().join(FILE)).unwrap().contains(&seeds.owner));

        let empty = Memory::default();
        assert!(ensure(dir.path(), &empty).is_err());
        assert!(empty.0.borrow().is_none());
        let junk = Memory(RefCell::new(Some("junk".into())), false);
        assert!(ensure(dir.path(), &junk).is_err());
        assert_eq!(junk.0.borrow().as_deref(), Some("junk"));

        assert!(!first.recovered);
        assert_eq!(FILE == "owner.json", !cfg!(debug_assertions));

        std::fs::remove_file(dir.path().join(FILE)).unwrap();
        let again = ensure(dir.path(), &vault).unwrap().1;
        assert_eq!(again.public, first.public);
        assert!(again.recovered && again.devices.is_empty());
    }
}
