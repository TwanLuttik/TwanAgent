//! Incremental reads of one conversation.
//!
//! The desktop says what it holds as one short digest per message. The server
//! answers with the rows after the longest shared prefix, so an edit, a retry,
//! or a truncation resends from the first row that differs. A different
//! lineage (another creation time, kind, or compaction) or no shared prefix
//! at all sends the whole transcript. The desktop checks the result against
//! the digest of the full list before it trusts it.

use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::store::Conversation;

/// Longer transcripts are always sent whole, which bounds the request size.
const MAX_MARKS: usize = 20_000;
const MARK_LEN: usize = 16;

/// What the desktop already holds.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cursor {
    #[serde(default)]
    pub lineage: String,
    /// Concatenated fixed-width digests, one per message.
    #[serde(default)]
    pub marks: String,
}

/// The answer. `conversation.messages` holds the rows from `from` on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Delta {
    pub conversation: Conversation,
    pub from: usize,
    pub total: usize,
    pub digest: String,
    /// True when `from` is zero because the held rows could not be trusted.
    #[serde(default)]
    pub full: bool,
}

fn push_hex(out: &mut String, bytes: &[u8]) {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 15) as usize] as char);
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    push_hex(&mut out, bytes);
    out
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    out.copy_from_slice(ring::digest::digest(&SHA256, bytes).as_ref());
    out
}

fn plain<T: Serialize + ?Sized>(value: &T, out: &mut Vec<u8>) {
    let _ = serde_json::to_writer(out, value);
}

/// Key order must not depend on how either side built serde_json.
fn canonical(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Object(map) => {
            out.push(b'{');
            let mut entry = |key: &String, item: &Value| {
                plain(key, out);
                out.push(b':');
                canonical(item, out);
                out.push(b',');
            };
            if map.keys().is_sorted() {
                map.iter().for_each(|(key, item)| entry(key, item));
            } else {
                let mut rows: Vec<_> = map.iter().collect();
                rows.sort_unstable_by(|a, b| a.0.cmp(b.0));
                rows.into_iter().for_each(|(key, item)| entry(key, item));
            }
            out.push(b'}');
        }
        Value::Array(rows) => {
            out.push(b'[');
            for row in rows {
                canonical(row, out);
                out.push(b',');
            }
            out.push(b']');
        }
        other => plain(other, out),
    }
}

fn row_hash(value: &Value) -> [u8; 32] {
    let mut bytes = Vec::new();
    canonical(value, &mut bytes);
    sha256(&bytes)
}

fn lineage(row: &Conversation) -> String {
    let value = serde_json::json!([row.id, row.created_at, row.kind, row.compaction]);
    hex(&row_hash(&value))
}

/// One digest per message of a transcript, so no row is hashed twice.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Hashes(Vec<[u8; 32]>);

impl Hashes {
    pub fn of(messages: &[Value]) -> Self {
        let mut all = Self::default();
        all.extend(messages);
        all
    }

    /// Stored form. `None` when it does not fit a transcript of `rows` messages.
    pub fn from_bytes(bytes: &[u8], rows: usize) -> Option<Self> {
        if bytes.len() != rows.checked_mul(32)? {
            return None;
        }
        Some(Self(bytes.as_chunks::<32>().0.to_vec()))
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        self.0.concat()
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn truncate(&mut self, rows: usize) {
        self.0.truncate(rows);
    }

    pub fn extend(&mut self, messages: &[Value]) {
        let mut bytes = Vec::new();
        self.0.reserve(messages.len());
        for row in messages {
            bytes.clear();
            canonical(row, &mut bytes);
            self.0.push(sha256(&bytes));
        }
    }

    pub fn digest(&self) -> String {
        let mut all = Context::new(&SHA256);
        all.update(self.0.as_flattened());
        hex(all.finish().as_ref())
    }

    pub fn marks(&self) -> String {
        if self.0.len() > MAX_MARKS {
            return String::new();
        }
        let mut out = String::with_capacity(self.0.len() * MARK_LEN);
        for hash in &self.0 {
            push_hex(&mut out, &hash[..MARK_LEN / 2]);
        }
        out
    }

    pub fn cursor(&self, row: &Conversation) -> Cursor {
        Cursor { lineage: lineage(row), marks: self.marks() }
    }

    /// How many leading rows both sides share.
    pub fn shared_prefix(&self, held: &str) -> usize {
        if held.len() % MARK_LEN != 0 || !held.is_ascii() {
            return 0;
        }
        let mut mine = String::with_capacity(MARK_LEN);
        held.as_bytes()
            .chunks(MARK_LEN)
            .zip(&self.0)
            .take_while(|(theirs, hash)| {
                mine.clear();
                push_hex(&mut mine, &hash[..MARK_LEN / 2]);
                *theirs == mine.as_bytes()
            })
            .count()
    }
}

#[cfg(test)]
pub fn digest(messages: &[Value]) -> String {
    Hashes::of(messages).digest()
}

#[cfg(test)]
pub fn marks(messages: &[Value]) -> String {
    Hashes::of(messages).marks()
}

#[cfg(test)]
pub fn cursor(row: &Conversation) -> Cursor {
    Hashes::of(&row.messages).cursor(row)
}

pub fn delta(mut row: Conversation, held: Option<&Cursor>) -> Delta {
    let hashes = Hashes::of(&row.messages);
    let total = hashes.len();
    let from = match held {
        Some(held) if !held.lineage.is_empty() && held.lineage == lineage(&row) => {
            hashes.shared_prefix(&held.marks)
        }
        _ => 0,
    };
    let full = from == 0 && total > 0;
    if from == total {
        row.messages = Vec::new();
    } else {
        row.messages.drain(..from);
    }
    Delta { conversation: row, from, total, digest: hashes.digest(), full }
}

/// Rebuild the transcript. `None` means the answer does not fit what is held.
#[cfg(test)]
pub fn apply(held: &[Value], delta: Delta) -> Option<Conversation> {
    apply_hashed(held.to_vec(), Hashes::of(held), delta).map(|(row, _)| row)
}

/// Rebuild the transcript from held rows and their digests, hashing only new rows.
pub fn apply_hashed(mut held: Vec<Value>, mut hashes: Hashes, delta: Delta) -> Option<(Conversation, Hashes)> {
    if delta.from > held.len() || hashes.len() != held.len() || (delta.full && delta.from != 0) {
        return None;
    }
    let mut row = delta.conversation;
    if delta.from + row.messages.len() != delta.total {
        return None;
    }
    held.truncate(delta.from);
    hashes.truncate(delta.from);
    hashes.extend(&row.messages);
    if hashes.digest() != delta.digest {
        return None;
    }
    if held.is_empty() {
        held = std::mem::take(&mut row.messages);
    } else {
        held.append(&mut row.messages);
    }
    row.messages = held;
    Some((row, hashes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chat(texts: &[&str]) -> Conversation {
        let messages: Vec<Value> = texts.iter().map(|t| json!({ "role": "user", "content": t })).collect();
        serde_json::from_value(json!({ "id": "c", "title": "t", "created_at": "1", "updated_at": "1", "messages": messages })).unwrap()
    }

    fn check(held: &Conversation, now: &Conversation) -> (usize, bool) {
        let d = delta(now.clone(), Some(&cursor(held)));
        let shape = (d.from, d.full);
        assert_eq!(&apply(&held.messages, d).unwrap(), now);
        shape
    }

    #[test]
    fn only_changed_rows_travel() {
        let held = chat(&["a", "b", "c"]);
        assert_eq!(check(&held, &held), (3, false));
        assert_eq!(check(&held, &chat(&["a", "b", "c", "d"])), (3, false));
        // An edit or a retry in the middle.
        assert_eq!(check(&held, &chat(&["a", "x", "y"])), (1, false));
        // A truncation.
        assert_eq!(check(&held, &chat(&["a", "b"])), (2, false));
    }

    #[test]
    fn doubt_sends_everything() {
        let held = chat(&["a", "b"]);
        assert_eq!(check(&held, &chat(&["z", "b"])), (0, true));
        let mut folded = held.clone();
        folded.compaction = Some(crate::store::Compaction { summary: "s".into(), through: 1 });
        assert_eq!(check(&held, &folded), (0, true));
        let mut reborn = held.clone();
        reborn.created_at = "2".into();
        assert_eq!(check(&held, &reborn), (0, true));
        assert!(delta(held.clone(), None).full);
    }

    #[test]
    fn a_wrong_base_is_refused() {
        let held = chat(&["a", "b"]);
        let d = delta(chat(&["a", "b", "c"]), Some(&cursor(&held)));
        assert!(apply(&chat(&["a", "q"]).messages, d.clone()).is_none());
        assert!(apply(&[], d).is_none());
    }

    #[test]
    fn stored_digests_round_trip_and_ignore_key_order() {
        let rows = vec![json!({ "b": [1, "x\n"], "a": { "z": null, "y": true } })];
        let hashes = Hashes::of(&rows);
        assert_eq!(Hashes::from_bytes(&hashes.to_bytes(), 1), Some(hashes.clone()));
        assert!(Hashes::from_bytes(&hashes.to_bytes(), 2).is_none());
        let other: Value = serde_json::from_str(r#"{"a":{"y":true,"z":null},"b":[1,"x\n"]}"#).unwrap();
        assert_eq!(digest(&[other]), hashes.digest());
        assert_eq!(hashes.shared_prefix(&marks(&rows)), 1);
        assert_eq!(hex(&sha256(b"abc")[..4]), "ba7816bf");
    }
}
