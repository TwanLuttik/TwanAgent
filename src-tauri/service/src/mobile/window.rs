//! Cursors and deltas over mapped messages.

use serde_json::{json, Map, Value};

use super::crypto::{b64, sha256, unb64};
use super::proto::{Message, View};
use crate::conv_sync::Hashes;

pub(crate) const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 200;
/// Marks kept in a cursor. Older rows of the window are covered by one digest.
const MAX_MARKS: usize = 400;
const MARK: usize = 16;
/// Keeps one snapshot well under the frame limit.
const BUDGET: usize = 2 * 1024 * 1024;

pub(crate) fn limit(asked: Option<u32>) -> usize {
    asked.map_or(DEFAULT_LIMIT, |n| (n as usize).clamp(1, MAX_LIMIT))
}

fn weight(m: &Message) -> usize {
    m.text.len() + m.tools.len() * 80 + m.images.len() * 120 + m.docs.iter().map(|d| d.reference.len() + d.path.len() + d.name.len() + 80).sum::<usize>() + m.card.as_ref().map_or(0, |c| c.data.to_string().len()) + m.feed.as_ref().map_or(0, |f| f.to_string().len()) + 120
}

/// Start of the latest `limit` messages before `end` that fit the budget.
pub(crate) fn start_for(all: &[Message], end: usize, limit: usize) -> usize {
    let mut start = end;
    let mut used = 0;
    while start > 0 && end - start < limit {
        used += weight(&all[start - 1]);
        if used > BUDGET && start < end {
            break;
        }
        start -= 1;
    }
    start
}

fn marks(all: &[Message]) -> Vec<String> {
    let rows: Vec<Value> = all.iter().map(|m| serde_json::to_value(m).unwrap_or_default()).collect();
    let text = Hashes::of(&rows).marks();
    text.as_bytes().chunks(MARK).map(|c| String::from_utf8_lossy(c).into_owned()).collect()
}

fn lineage(id: &str) -> String {
    super::crypto::hex(&sha256(&[id.as_bytes()])[..6])
}

fn digest(marks: &[String]) -> String {
    let joined = marks.concat();
    super::crypto::hex(&sha256(&[joined.as_bytes()])[..8])
}

/// `lineage.start.skip.digest.marks`: the window begins at `start`, its first
/// `skip` rows are summed in `digest`, and the rest have one mark each.
fn cursor(id: &str, start: usize, all: &[String]) -> String {
    let held = &all[start.min(all.len())..];
    let skip = held.len().saturating_sub(MAX_MARKS);
    let text = format!("{}.{start}.{skip}.{}.{}", lineage(id), digest(&held[..skip]), held[skip..].concat());
    b64(text.as_bytes())
}

/// (start of the window, rows of it still valid).
fn resume(id: &str, cursor: &str, all: &[String]) -> Option<(usize, usize)> {
    let text = String::from_utf8(unb64(cursor)?).ok()?;
    let parts: Vec<&str> = text.split('.').collect();
    let [line, start, skip, sum, held] = parts.as_slice() else { return None };
    if *line != lineage(id) || held.len() % MARK != 0 || !held.is_ascii() {
        return None;
    }
    let (start, skip): (usize, usize) = (start.parse().ok()?, skip.parse().ok()?);
    let from = start.checked_add(skip)?;
    if from > all.len() || *sum != digest(&all[start..from]) {
        return None;
    }
    let same = held.as_bytes().chunks(MARK).zip(&all[from..]).take_while(|(a, b)| *a == b.as_bytes()).count();
    let valid = skip + same;
    (valid > 0 || (held.is_empty() && skip == 0)).then_some((start, valid))
}

/// What one subscriber holds.
pub(crate) struct Held {
    pub view: View,
    start: usize,
    limit: usize,
}

impl Held {
    pub fn open(view: View, held: Option<&str>, limit: usize) -> (Self, Value) {
        let now = marks(&view.messages);
        let total = now.len();
        let resumed = held
            .and_then(|c| resume(&view.captain.id, c, &now))
            .filter(|(start, valid)| total - (start + valid) <= MAX_LIMIT);
        let (start, from, reset) = match resumed {
            Some((start, valid)) => (start, valid, false),
            None => (start_for(&view.messages, total, limit), 0, true),
        };
        let mut body = json!({
            "captain": view.captain,
            "messages": &view.messages[start + from..],
            "from": from,
            "reset": reset,
            "has_more": start > 0,
            "cursor": cursor(&view.captain.id, start, &now),
            "live": view.live,
            "members": view.members,
            "plan": view.plan,
            "approvals": view.approvals,
            "choice": view.choice,
        });
        if let Some(model) = &view.model {
            body["model"] = json!(model);
        }
        (Self { view, start, limit }, body)
    }

    /// Events that bring the subscriber up to `next`.
    pub fn update(&mut self, next: View) -> Vec<(&'static str, Value)> {
        let id = next.captain.id.clone();
        let old = &self.view;
        let mut out = Map::new();
        let mut events = Vec::new();
        if old.captain != next.captain {
            out.insert("captain".into(), json!(next.captain));
        }
        if old.messages != next.messages {
            let now = marks(&next.messages);
            let same = old.messages.iter().zip(&next.messages).take_while(|(a, b)| a == b).count();
            let total = next.messages.len();
            let reset = same < self.start || (same == self.start && total > self.start) || total - same > MAX_LIMIT;
            let from = if reset {
                self.start = start_for(&next.messages, total, self.limit);
                0
            } else {
                same - self.start
            };
            out.insert("messages".into(), json!(&next.messages[self.start + from..]));
            out.insert("from".into(), json!(from));
            out.insert("reset".into(), json!(reset));
            out.insert("cursor".into(), json!(cursor(&id, self.start, &now)));
            if reset {
                out.insert("has_more".into(), json!(self.start > 0));
            }
        }
        if old.members != next.members {
            out.insert("members".into(), json!(next.members));
        }
        if old.plan != next.plan {
            out.insert("plan".into(), json!(next.plan));
        }
        if old.approvals != next.approvals {
            out.insert("approvals".into(), json!(next.approvals));
        }
        if old.choice != next.choice {
            out.insert("choice".into(), json!(next.choice));
        }
        if old.model != next.model {
            out.insert("model".into(), json!(next.model));
        }
        if !out.is_empty() {
            out.insert("captain_id".into(), json!(id));
            events.push(("captain.update", Value::Object(out)));
        }
        for m in &next.members {
            if !old.members.contains(m) {
                events.push(("member.update", json!({ "captain_id": id, "member": m })));
            }
        }
        if old.live != next.live {
            events.push(("captain.live", json!({ "captain_id": id, "live": next.live })));
        }
        self.view = next;
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(n: usize) -> View {
        let mut v = View::default();
        v.captain.id = "c".into();
        v.messages = (0..n).map(|i| Message { id: i.to_string(), text: format!("m{i}"), ..Default::default() }).collect();
        v
    }

    #[test]
    fn cursors_resume_and_doubt_resets() {
        let (_, first) = Held::open(view(10), None, 4);
        assert_eq!((first["reset"].as_bool(), first["has_more"].as_bool()), (Some(true), Some(true)));
        assert_eq!(first["messages"][0]["id"], "6");
        let c = first["cursor"].as_str().unwrap();
        let (_, again) = Held::open(view(12), Some(c), 4);
        assert_eq!((again["reset"].as_bool(), again["from"].as_u64()), (Some(false), Some(4)));
        assert_eq!(again["messages"].as_array().unwrap().len(), 2);
        let mut other = view(12);
        other.captain.id = "d".into();
        assert_eq!(Held::open(other, Some(c), 4).1["reset"], true);
        assert_eq!(Held::open(view(3), Some(c), 4).1["reset"], true);
        assert_eq!(Held::open(view(3), Some("junk"), 4).1["reset"], true);
        let (_, empty) = Held::open(view(0), None, 4);
        let (_, grown) = Held::open(view(2), empty["cursor"].as_str(), 4);
        assert_eq!((grown["reset"].as_bool(), grown["from"].as_u64()), (Some(false), Some(0)));
    }

    #[test]
    fn updates_carry_only_changes() {
        let (mut held, _) = Held::open(view(10), None, 4);
        assert!(held.update(view(10)).is_empty());
        let mut next = view(11);
        next.live.running = true;
        let events = held.update(next);
        assert_eq!(events[0].0, "captain.update");
        assert_eq!(events[0].1["from"], 4);
        assert!(events[0].1.get("plan").is_none());
        assert_eq!(events[1].0, "captain.live");
        let events = held.update(view(2));
        assert_eq!(events[0].1["reset"], true);
    }
}
