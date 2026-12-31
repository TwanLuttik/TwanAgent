//! Text replacement for `edit_file`, with errors that help the next attempt.

use std::collections::HashMap;
use std::path::Path;

use crate::error::{Error, Result};
use crate::files::{is_history_placeholder, read_file, write_file};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileEdit {
    pub old: String,
    pub new: String,
    pub replace_all: bool,
}

pub fn edit_file(workspace: &Path, rel: &str, old: &str, new: &str) -> Result<()> {
    let edit = FileEdit {
        old: old.into(),
        new: new.into(),
        replace_all: false,
    };
    edit_file_many(workspace, rel, &[edit]).map(|_| ())
}

/// Apply edits in order and write once. If one fails, the file is unchanged.
/// Returns how many replacements were made.
pub fn edit_file_many(workspace: &Path, rel: &str, edits: &[FileEdit]) -> Result<usize> {
    for (i, edit) in edits.iter().enumerate() {
        check(edit).map_err(|err| numbered(i, edits.len(), err))?;
    }
    let current = read_file(workspace, rel)?;
    let (next, count) = apply_edits(&current, edits)?;
    write_file(workspace, rel, &next)?;
    Ok(count)
}

fn numbered(index: usize, total: usize, err: Error) -> Error {
    if total <= 1 {
        return err;
    }
    Error::Other(format!(
        "edit {} of {total} failed, nothing was changed: {err}",
        index + 1
    ))
}

fn check(edit: &FileEdit) -> Result<()> {
    if edit.old.is_empty() {
        return Err(Error::Other(
            "old_string is empty. Read the file and send the exact text. Do not copy a previous edit_file call.".into(),
        ));
    }
    if is_history_placeholder(&edit.old) {
        return Err(Error::Other(
            "old_string is a history placeholder, not file text. Read the file and call edit_file with the real text. Do not copy omitted history, and do not edit the file from the shell.".into(),
        ));
    }
    if is_history_placeholder(&edit.new) {
        return Err(Error::Other(
            "new_string is a history placeholder, not file text. Call edit_file with the real replacement.".into(),
        ));
    }
    Ok(())
}

pub(crate) fn apply_edits(current: &str, edits: &[FileEdit]) -> Result<(String, usize)> {
    let mut text = current.to_string();
    let mut total = 0;
    for (i, edit) in edits.iter().enumerate() {
        let (next, count) = check(edit)
            .and_then(|()| apply(&text, edit))
            .map_err(|err| numbered(i, edits.len(), err))?;
        text = next;
        total += count;
    }
    Ok((text, total))
}

fn apply(text: &str, edit: &FileEdit) -> Result<(String, usize)> {
    let mut old = edit.old.clone();
    let mut new = edit.new.clone();
    // Models send `\n` for files saved with `\r\n`.
    if !text.contains(&old) && text.contains("\r\n") && old.contains('\n') && !old.contains('\r') {
        let crlf = old.replace('\n', "\r\n");
        if text.contains(&crlf) {
            old = crlf;
            new = new.replace("\r\n", "\n").replace('\n', "\r\n");
        }
    }
    let hits: Vec<usize> = text.match_indices(&old).map(|(at, _)| at).collect();
    match hits.len() {
        0 => Err(Error::Other(not_found(text, edit))),
        1 => Ok((text.replacen(&old, &new, 1), 1)),
        n if edit.replace_all => {
            let grown = text.len() - n * old.len() + n * new.len();
            if grown > crate::files::WRITE_LIMIT {
                return Err(Error::Other(format!(
                    "write is larger than {} bytes",
                    crate::files::WRITE_LIMIT
                )));
            }
            Ok((text.replace(&old, &new), n))
        }
        n => {
            let mut lines = Vec::new();
            let (mut line, mut seen) = (1, 0);
            for &at in hits.iter().take(10) {
                line += text[seen..at].matches('\n').count();
                seen = at;
                lines.push(line.to_string());
            }
            let more = if n > 10 { ", …" } else { "" };
            Err(Error::Other(format!(
                "old_string matched {n} times (lines {}{more}) — make it unique, or set replace_all to true to replace every match",
                lines.join(", ")
            )))
        }
    }
}

fn not_found(text: &str, edit: &FileEdit) -> String {
    let mut out = String::from("old_string was not found.");
    let new = edit.new.trim();
    if new.len() >= 12 && text.contains(new) && !edit.old.contains(new) {
        let at = text.find(new).unwrap_or(0);
        let line = text[..at].matches('\n').count() + 1;
        out.push_str(&format!(
            " new_string is already in the file at line {line}, so this edit may have been applied."
        ));
    }
    let lines: Vec<&str> = text.lines().collect();
    let wanted: Vec<&str> = edit.old.trim_matches('\n').lines().collect();
    let Some((start, exact)) = closest(&lines, &wanted) else {
        return out;
    };
    let shown = wanted.len().clamp(1, 30).min(lines.len() - start);
    let end = start + shown;
    if exact {
        out.push_str(&format!(
            " Lines {}-{} match except for whitespace or indentation:",
            start + 1,
            start + wanted.len()
        ));
    } else {
        out.push_str(&format!(" Closest match at lines {}-{end}:", start + 1));
    }
    let mut budget = 3000usize;
    for (i, line) in lines[start..end].iter().enumerate() {
        let row = if line.chars().count() > 300 {
            format!("{}…", line.chars().take(300).collect::<String>())
        } else {
            line.to_string()
        };
        if row.len() > budget {
            out.push_str("\n…");
            return out;
        }
        budget -= row.len();
        out.push_str(&format!("\n{:>6}|{row}", start + i + 1));
    }
    if shown < wanted.len() {
        out.push_str("\n…");
    }
    out
}

fn squash(line: &str) -> String {
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn grams(line: &str) -> Vec<(char, char)> {
    let chars: Vec<char> = line.chars().take(200).collect();
    let mut out: Vec<_> = chars.windows(2).map(|w| (w[0], w[1])).collect();
    out.sort_unstable();
    out
}

/// Dice similarity of two sorted bigram lists.
fn similarity(a: &[(char, char)], b: &[(char, char)]) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (mut i, mut j, mut same) = (0, 0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                same += 1;
                i += 1;
                j += 1;
            }
        }
    }
    2.0 * same as f32 / (a.len() + b.len()) as f32
}

/// Start line of the best match, and whether only whitespace differs.
fn closest(lines: &[&str], wanted: &[&str]) -> Option<(usize, bool)> {
    let file: Vec<String> = lines.iter().map(|l| squash(l)).collect();
    let want: Vec<String> = wanted.iter().map(|l| squash(l)).collect();
    if file.is_empty() || want.iter().all(String::is_empty) {
        return None;
    }
    if want.len() == 1 {
        if let Some(at) = file.iter().position(|l| l.contains(&want[0])) {
            return Some((at, true));
        }
    } else if want.len() <= file.len() {
        let last = want.len() - 1;
        for at in 0..=file.len() - want.len() {
            let fits = file[at].ends_with(&want[0])
                && file[at + last].starts_with(&want[last])
                && (1..last).all(|k| file[at + k] == want[k]);
            if fits {
                return Some((at, true));
            }
        }
    }
    // Vote for a start line from lines that match exactly.
    let mut index: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, line) in file.iter().enumerate() {
        if line.len() > 3 {
            index.entry(line.as_str()).or_default().push(i);
        }
    }
    let mut votes: HashMap<usize, usize> = HashMap::new();
    for (k, line) in want.iter().enumerate() {
        if let Some(rows) = index.get(line.as_str()).filter(|rows| rows.len() <= 50) {
            for &row in rows {
                *votes.entry(row.saturating_sub(k)).or_default() += line.len();
            }
        }
    }
    let meaningful: usize = want.iter().filter(|l| l.len() > 3).map(String::len).sum();
    if let Some((at, score)) = votes.into_iter().max_by_key(|(at, score)| (*score, usize::MAX - at)) {
        if score * 4 >= meaningful {
            return Some((at, false));
        }
    }
    // Otherwise look for the line most like the longest wanted line.
    let (k, anchor) = want.iter().enumerate().max_by_key(|(_, l)| l.len())?;
    let target = grams(anchor);
    let mut best = (0usize, 0.0f32);
    for (i, line) in file.iter().enumerate() {
        if line.len() * 3 < anchor.len() {
            continue;
        }
        let score = if anchor.len() >= 6 && line.contains(anchor.as_str()) {
            1.0
        } else {
            similarity(&target, &grams(line))
        };
        if score > best.1 {
            best = (i, score);
        }
    }
    (best.1 >= 0.6).then(|| (best.0.saturating_sub(k), false))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(old: &str, new: &str, replace_all: bool) -> FileEdit {
        FileEdit { old: old.into(), new: new.into(), replace_all }
    }

    fn fail(text: &str, old: &str, new: &str) -> String {
        apply_edits(text, &[edit(old, new, false)]).unwrap_err().to_string()
    }

    #[test]
    fn several_edits_apply_together_or_not_at_all() {
        let dir = tempfile::tempdir().unwrap();
        write_file(dir.path(), "a.txt", "one two two three").unwrap();
        let count = edit_file_many(dir.path(), "a.txt", &[edit("one", "1", false), edit("two", "2", true)]).unwrap();
        assert_eq!(count, 3);
        assert_eq!(read_file(dir.path(), "a.txt").unwrap(), "1 2 2 three");
        let err = edit_file_many(dir.path(), "a.txt", &[edit("three", "3", false), edit("nope", "x", false)])
            .unwrap_err()
            .to_string();
        assert!(err.contains("edit 2 of 2"), "{err}");
        assert_eq!(read_file(dir.path(), "a.txt").unwrap(), "1 2 2 three");
    }

    #[test]
    fn duplicates_name_their_lines() {
        let err = fail("a\nfoo\nb\nfoo\n", "foo", "bar");
        assert!(err.contains("2 times (lines 2, 4)"), "{err}");
        assert!(err.contains("replace_all"), "{err}");
    }

    #[test]
    fn a_miss_shows_the_closest_text() {
        let text = "fn main() {\n    let total = count(items);\n    println!(\"{total}\");\n}\n";
        let err = fail(text, "  let total = count(items);\n  println!(\"{total}\");", "x");
        assert!(err.contains("whitespace"), "{err}");
        assert!(err.contains("     2|    let total"), "{err}");
        let err = fail(text, "let total = count(itemz);", "x");
        assert!(err.contains("Closest match at lines 2-2"), "{err}");
        let err = fail(text, "fn main() {\n    let sum = 0;", "x");
        assert!(err.contains("Closest match at lines 1-2"), "{err}");
        assert_eq!(fail(text, "zzzzqqqq", "x"), "old_string was not found.");
        let err = fail(text, "zzzzqqqq", "let total = count(items);");
        assert!(err.contains("already in the file at line 2"), "{err}");
    }

    #[test]
    fn crlf_files_accept_lf_edits() {
        let (next, _) = apply_edits("a\r\nb\r\n", &[edit("a\nb", "c\nd", false)]).unwrap();
        assert_eq!(next, "c\r\nd\r\n");
    }
}
