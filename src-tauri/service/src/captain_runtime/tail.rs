//! What changes from one captain turn to the next. It goes behind the history,
//! so the system prompt and everything before it stay in the prompt cache.
//!
//! Most providers get only this turn's note. Claude caches up to the last block
//! and checks that earlier turns come back unchanged, so its notes stay where
//! they were first sent. They live in memory: the cache they serve outlives
//! neither the process nor a few idle minutes.

use super::*;

pub(crate) const HEAD: &str = "[Status from the app for the message above. Not a message from the user; don't reply to it.]";
const KEPT_HEAD: &str = "[Status from the app for the message above. Not a message from the user; don't reply to it. The latest status replaces earlier ones.]";
const SAME: &str = "The rest is unchanged since the earlier status.";
/// Earlier notes kept per conversation before starting over.
const MAX_KEPT: usize = 60_000;

#[derive(Default, Clone)]
pub(super) struct Tail {
    /// First line: the clock.
    clock: String,
    sections: Vec<String>,
    /// Tools left out for the whole turn.
    pub hidden: Vec<&'static str>,
    /// The permission the system prompt describes.
    pub standing: String,
    /// A note for one member run.
    once: String,
}

impl Tail {
    pub(super) fn new(clock: String, standing: String) -> Self {
        Tail { clock, standing, ..Tail::default() }
    }

    pub(super) fn once(text: String) -> Self {
        Tail { once: text, ..Tail::default() }
    }

    pub(super) fn add(&mut self, text: &str) {
        let text = text.trim();
        if !text.is_empty() {
            self.sections.push(text.to_string());
        }
    }

    #[cfg(test)]
    pub(super) fn text(&self) -> String {
        std::iter::once(self.clock.as_str()).chain(self.sections.iter().map(String::as_str)).collect::<Vec<_>>().join("\n\n")
    }

    fn render(&self, earlier: Option<&[String]>) -> String {
        let mut out = format!("{}\n{}", if earlier.is_some() { KEPT_HEAD } else { HEAD }, self.clock);
        let mut skipped = false;
        for section in &self.sections {
            if earlier.is_some_and(|old| old.contains(section)) {
                skipped = true;
            } else {
                out.push_str("\n\n");
                out.push_str(section);
            }
        }
        for gone in earlier.unwrap_or_default() {
            let label = label(gone);
            if !label.is_empty() && !self.sections.iter().any(|now| self::label(now) == label) {
                out.push_str(&format!("\n\nNo longer applies: {label}"));
            }
        }
        if skipped {
            out.push_str("\n\n");
            out.push_str(SAME);
        }
        out
    }
}

/// The opening words that name a section.
fn label(section: &str) -> &str {
    let line = section.lines().next().unwrap_or("");
    let end = line.find([':', '.']).unwrap_or(line.len());
    line[..end].trim()
}

struct Note {
    /// Row count before the note.
    at: usize,
    /// The row it follows, to notice a rewritten transcript.
    after: Value,
    text: String,
}

#[derive(Default)]
struct Kept {
    through: u64,
    notes: Vec<Note>,
    sections: Vec<String>,
}

type Shelf = HashMap<(PathBuf, String), Kept>;

fn shelf() -> &'static Mutex<Shelf> {
    static SHELF: OnceLock<Mutex<Shelf>> = OnceLock::new();
    SHELF.get_or_init(|| Mutex::new(HashMap::new()))
}

fn anchor(row: &Value) -> Value {
    json!([field(row, "role"), field(row, "content"), field(row, "tool_call_id"), field(row, "finishedAt")])
}

impl TurnScope {
    /// Notes to show the model, each behind `at` rows. The last is this turn's.
    /// `through` is where the visible history starts.
    pub(crate) fn tail(&self, messages: &[Value], through: u64, model: &str) -> Vec<(usize, String)> {
        if !self.tail.once.is_empty() {
            return vec![(messages.len(), self.tail.once.clone())];
        }
        if self.tail.clock.is_empty() {
            return Vec::new();
        }
        let at = messages.len();
        let mut tail = std::borrow::Cow::Borrowed(&self.tail);
        // Only now is it known what this turn's opening fold dropped.
        if self.family.working && through > 0 {
            if let Some(owner) = self.owner() {
                tail.to_mut().add(&children::folded_brief(&self.service.data_dir, &owner, messages, through));
            }
        }
        // A lean routine view has notes of its own and leaves the chat's alone.
        let Some(last) = messages.last().filter(|_| self.lean_from(through).is_none() && crate::providers::anthropic::is_claude_model(model)) else {
            return vec![(at, tail.render(None))];
        };
        let mut shelf = lock(shelf());
        let kept = shelf.entry((self.service.data_dir.clone(), self.captain.clone())).or_default();
        let holds = kept.through == through
            && kept.notes.iter().map(|n| n.text.len()).sum::<usize>() < MAX_KEPT
            && kept.notes.iter().all(|n| n.at <= at && anchor(&messages[n.at - 1]) == n.after);
        if !holds {
            *kept = Kept { through, ..Kept::default() };
        }
        // A turn that ended without a reply left its note in this same place.
        if kept.notes.last().is_some_and(|n| n.at == at) {
            *kept = Kept { through, ..Kept::default() };
        }
        let text = tail.render(Some(&kept.sections));
        kept.notes.push(Note { at, after: anchor(last), text });
        kept.sections = tail.into_owned().sections;
        kept.notes.iter().map(|n| (n.at, n.text.clone())).collect()
    }
}
