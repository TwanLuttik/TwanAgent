//! Whether a member's report reads as a success. A declared status decides,
//! unless the report plainly contradicts it. Without one, any hint of trouble
//! counts against it, because a wrong guess only costs one captain turn.

use crate::captain_plan::{self as plan, Outcome};
use regex::Regex;
use std::sync::OnceLock;

const BAD_NOUN: &str = r"(?:bugs?|issues?|problems?|errors?|failures?|regressions?|crash(?:es)?|blockers?|warnings?|caveats?|concerns?|conflicts?|risks?|defects?|findings?|flaws?|leaks?|vulnerabilit(?:y|ies)|exceptions?|breakages?|side effects?|todos?|gaps?|glitch(?:es)?|faults?|mismatches|mismatch)";
const MILD: &str = r"(?:(?:new|other|further|more|known|open|remaining|outstanding|blocking|obvious|major|minor|serious|critical|real|visible|test|tests|build|type|typecheck|compile|compiler|lint|runtime|console|functional|security|notable|significant) )*";
const FILLER: &str = r"(?: (?:were |was |are |is )?(?:found|left|remain|remains|remaining|outstanding|introduced|detected|reported|observed|seen|spotted|noticed|to report|to fix|to do|for now|from (?:me|you)))*";

/// Phrases that say there is nothing wrong or nothing left.
fn clear() -> &'static [Regex] {
    static SET: OnceLock<Vec<Regex>> = OnceLock::new();
    SET.get_or_init(|| {
        [
            format!(r"(?:^|[\s(\[,;|])(?:no|zero|0|without(?: any)?|free of) {MILD}{BAD_NOUN}(?:(?:,? (?:or|and|nor)|,| or|/) {MILD}{BAD_NOUN})*{FILLER}\b"),
            r"(?:^|[\s(\[,;|])(?:0|zero) (?:tests? |checks? |cases? )?(?:failed|failing|fail|failures?|skipped|broken)\b".into(),
            r"\b(?:failed|failures?|failing|fail|errors?|skipped|warnings?|broken) ?[:=]? ?0(?:$|[\s),;|]|\.(?:\s|$))".into(),
            r"\b(?:nothing|none|no tests?|no checks?) (?:failed|fails|broke|is broken|was broken|regressed)\b".into(),
            r"\b(?:i |we )?(?:did not|didn't|could not|couldn't|found no|have found no|haven't found any|have not found any) (?:find |see |spot |notice |detect |identify |observe |encounter |hit |run into )?(?:any )?(?:new |other |further |more |real |obvious |major |blocking |critical )?(?:bugs?|issues?|problems?|regressions?|errors?|defects?|concerns?|blockers?)\b(?: or (?:bugs?|issues?|problems?|regressions?|errors?))?".into(),
            r"\b(?:nothing|none) (?:else |more |further |significant |notable )?(?:is |was |that's )?(?:left|remains|remaining|outstanding|pending|blocking|blocked|risky|open|to report|to do|to fix|to flag|of concern|concerning)\b(?: (?:to do|to fix|to report|to check|undone|open|unfinished|outstanding|pending|or risky|risky|or at risk|for (?:me|you|now)|on my (?:side|end)|from (?:me|this)))*".into(),
            r"\bno (?:remaining|outstanding|further|pending|open|follow-up|followup|leftover|additional) (?:work|tasks?|items?|steps?|actions?|follow-ups?)(?: (?:is |are )?(?:left|needed|required|remain|remains))?\b".into(),
            r"\b(?:what(?:'s| is)? left|left(?: to do)?|remaining(?: work)?|outstanding(?: work)?|leftovers?|blockers?|risks?|issues?|problems?|known issues|failures?|caveats?|open (?:items|issues|questions)|follow-ups?|left or risky|what's left or risky|what is left or risky|left/risky) ?[:=] ?(?:nothing|none|n/a|nil)\b(?: (?:to do|known|notable|open|outstanding|left|remaining|risky|or risky))*".into(),
            r"\b(?:there(?:'s| is| are| was| were) )?no (?:work|tasks?) (?:left|remaining|remains)\b".into(),
            r"\b(?:error|fault)[- ]free\b|\bbug[- ]free\b".into(),
            // Housekeeping builders mention in passing.
            r"\b(?:i |we )?(?:didn't|did not|haven't|have not) (?:commit|push)(?: (?:or|nor) (?:commit|push|deploy|stage))?(?: (?:anything|it|them|the changes|any changes|these changes))?\b".into(),
            r"\b(?:nothing|none of (?:it|this|the changes)) (?:is |was |has been |got )?(?:committed|pushed|staged)(?: or (?:committed|pushed|staged|deployed))?\b".into(),
            r"\b(?:changes? |it |they |everything )?(?:is |are |was |were |remains? )?(?:not|aren't|isn't|wasn't|weren't) (?:yet )?(?:committed|pushed)(?: or (?:committed|pushed|deployed))?\b".into(),
            r"\b(?:uncommitted|unpushed)\b".into(),
            r"\b(?:left|right)[- ](?:side|sidebar|pane|panel|column|align\w*|edge|margin|corner|arrow|click|nav\w*|rail|padding|border|hand)\b".into(),
            r"\b(?:on|to|from) the left\b".into(),
            r"\bstill (?:works?|pass(?:es)?|passing|green|valid|intact|fine)\b".into(),
            r"\b(?:error|exception|failure)[- ]handling\b|\berror (?:messages?|states?|pages?|boundaries|boundary|handling|text|copy|banners?|toasts?|codes?|types?|logging)\b|\bwarning (?:banners?|messages?|text|icons?|colors?)\b".into(),
        ]
        .iter()
        .map(|p| Regex::new(p).unwrap())
        .collect()
    })
}

/// A builder naming the problem it solved.
fn solved() -> &'static [Regex] {
    static SET: OnceLock<Vec<Regex>> = OnceLock::new();
    SET.get_or_init(|| {
        let thing = r"(?:bugs?|issues?|problems?|errors?|crash(?:es)?|regressions?|failures?|leaks?|glitch(?:es)?|typos?|warnings?|conflicts?|mismatch(?:es)?|flaws?|defects?|race condition)";
        let adj = r"(?:[\w'-]+ ){0,3}?";
        [
            format!(r"\b(?:fixed|resolved|repaired|patched|corrected|squashed|eliminated|solved|removed|addressed) (?:the|a|an|this|that|both|all|two|three|\d+|these|those) {adj}{thing}\b"),
            format!(r"\b(?:the|this|that|both|all|these|those) {adj}{thing} (?:is|are|was|were|has been|have been) (?:now |fully )?(?:fixed|resolved|gone|solved|repaired|patched|corrected)\b"),
            format!(r"\b(?:added|implemented|improved|handled) (?:the |a |an |better |proper )?{adj}(?:handling for|handling of) (?:[\w'-]+ ){{0,2}}?{thing}\b"),
            r"\b(?:added|fixed|restored|filled in|supplied) (?:the |a |an )?missing\b".into(),
            r"\b(?:fixed|repaired|restored) (?:the |a |an )?broken\b".into(),
            r"\b(?:no longer|doesn't|won't|will not) (?:crash(?:es)?|fail(?:s)?|break(?:s)?|hang(?:s)?|leak(?:s)?)\b".into(),
        ]
        .iter()
        .map(|p| Regex::new(p).unwrap())
        .collect()
    })
}

fn doubt() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        let words = [
            // Trouble.
            r"fail\w*", r"error\w*", r"errored", r"broken", r"broke", r"breaks", r"breaking", r"breakage", r"crash\w*", r"bug\w*", r"issues?", r"problems?", r"problematic",
            r"missing", r"missed", r"misses", r"regress\w*", r"flak\w*", r"incorrect\w*", r"wrong\w*", r"invalid", r"unexpected\w*", r"inconsisten\w*", r"mismatch\w*",
            r"defects?", r"flaws?", r"flawed", r"vulnerab\w*", r"insecure", r"unsafe", r"leak\w*", r"corrupt\w*", r"warnings?", r"warns", r"conflicts?", r"conflicting",
            r"exceptions?", r"panic\w*", r"timeouts?", r"timed[- ]out", r"hangs", r"hung", r"froze", r"frozen", r"unresponsive", r"unavailable", r"unreachable", r"offline",
            r"denied", r"declined", r"refused", r"rejected", r"forbidden", r"unauthorized", r"unsupported", r"blocked", r"blockers?", r"blocking", r"stuck", r"abort\w*",
            r"cancel+ed", r"halted", r"stopped", r"interrupted", r"gave up", r"giving up", r"ran out", r"out of (?:time|budget|steps|memory)", r"cut short", r"rolled back", r"rollback",
            r"glitch\w*", r"faults?", r"faulty", r"gaps?", r"concerns?", r"concerning", r"risks?", r"risky", r"fragile", r"brittle", r"(?:is|are|went|stays?) (?:red|down)", r"degraded", r"worse", r"slower",
            r"unsuccessful\w*", r"unresolved", r"unfixed", r"unhandled", r"unaddressed", r"uncovered", r"unchecked", r"untested", r"unverified", r"unconfirmed", r"unfinished",
            r"undone", r"unimplemented", r"incomplete", r"unable", r"impossible", r"lacks?", r"lacking", r"absent", r"race condition\w*", r"deadlock\w*",
            r"findings?", r"nits?", r"nitpicks?", r"suggestions?", r"suggest\w*", r"recommend\w*", r"consider", r"worth (?:fixing|checking|a look|looking)",
            // Work left.
            r"left", r"leftovers?", r"remain\w*", r"outstanding", r"pending", r"todo\w*", r"to-do", r"fixme", r"wip", r"in progress", r"partial\w*", r"partly", r"halfway",
            r"still", r"yet", r"eventually", r"follow[- ]?ups?", r"next steps?", r"needs?", r"needed", r"requires?", r"must", r"should", r"ought",
            r"please", r"let me know", r"awaiting", r"waiting", r"deferred", r"postponed", r"skipped", r"skipping", r"omitted", r"out of scope", r"outside (?:the )?scope",
            r"workaround\w*", r"work around", r"hack\w*", r"temporar\w*", r"stubbed", r"bandaid", r"band-aid", r"mitigat\w*", r"limitations?", r"caveats?",
            r"tried", r"trying", r"attempt\w*", r"hoped", r"meant to", r"supposed",
            // Hedges.
            r"but", r"however", r"although", r"though", r"except\w*", r"unless", r"apart from", r"aside from", r"other than", r"besides", r"despite", r"whereas", r"unfortunately",
            r"mostly", r"largely", r"nearly", r"almost", r"most", r"majority", r"overall", r"generally", r"seems?", r"seemed",
            r"appears?", r"appeared", r"apparently", r"probably", r"likely", r"unlikely", r"possibly", r"perhaps", r"maybe", r"might", r"may", r"could", r"presumably",
            r"assum\w*", r"guess\w*", r"suspect\w*", r"unclear", r"unsure", r"uncertain", r"unknown", r"ambiguous", r"inconclusive", r"mixed", r"undetermined", r"tbd", r"hopefully",
            r"as far as", r"i think", r"i believe", r"for now", r"at least", r"minor", r"critical", r"severe",
            // Negation.
            r"not", r"cannot", r"never", r"neither", r"nor", r"none", r"nothing", r"nobody", r"no one", r"nowhere", r"no longer", r"\w+n't", r"dont", r"didnt", r"cant", r"couldnt", r"isnt", r"doesnt", r"wasnt", r"wont",
            r"no",
        ];
        Regex::new(&format!(r"\b(?:{})\b", words.join("|"))).unwrap()
    })
}

fn number(word: &str) -> Option<u64> {
    const NAMES: [&str; 21] = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
    word.replace(',', "").parse().ok().or_else(|| NAMES.iter().position(|n| *n == word).map(|n| n as u64))
}

/// "9 of 10", "9/10", "90% passed".
fn short_count(role: &str, text: &str) -> bool {
    static RES: OnceLock<[Regex; 3]> = OnceLock::new();
    let [of, slash, percent] = RES.get_or_init(|| {
        let n = r"(\d[\d,]*|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)";
        [
            Regex::new(&format!(r"\b{n}(?: [\w-]+){{0,2}}? (?:out )?of (?:the |all |a total of |total )?{n}\b")).unwrap(),
            Regex::new(r"(?:^|[^\w/.:-])(\d[\d,]*) ?/ ?(\d[\d,]*)(?:$|[^\w/])").unwrap(),
            Regex::new(r"(\d+(?:\.\d+)?) ?(?:%|percent)").unwrap(),
        ]
    });
    let short = |re: &Regex| re.captures_iter(text).any(|c| matches!((number(&c[1]), number(&c[2])), (Some(a), Some(b)) if a < b));
    if short(of) || short(slash) {
        return true;
    }
    text.split(['\n', ';']).flat_map(|line| line.split(". ")).any(|line| {
        let counted = role == "tester" || ["pass", "succe", "green", "of the tests", "of tests", "of checks", "complete", "done"].iter().any(|w| line.contains(w));
        counted && percent.captures_iter(line).any(|c| c[1].parse::<f64>().is_ok_and(|p| p < 100.0))
    })
}

/// Drop code spans that only name a file or symbol.
fn without_names(text: &str) -> String {
    static RES: OnceLock<[Regex; 2]> = OnceLock::new();
    let [span, path] = RES.get_or_init(|| [Regex::new(r"`([^`\n]+)`").unwrap(), Regex::new(r"[\w@~.-]*(?:/[\w@.-]+)+|[\w-]+\.(?:rs|tsx?|jsx?|mjs|py|go|rb|java|css|scss|html|json|md|toml|ya?ml|sql|sh|swift|kt|c|h|cpp)\b|\b\w+_\w+\b").unwrap()]);
    let text = span.replace_all(text, |c: &regex::Captures| {
        let inner = &c[1];
        let name = !inner.contains(char::is_whitespace) && inner.contains(['/', '.', '_', ':', '(', '-', '<']) && !inner.chars().all(|ch| ch.is_ascii_digit() || ch == '/');
        if name { " code ".to_string() } else { format!(" {inner} ") }
    });
    path.replace_all(&text, |c: &regex::Captures| {
        let hit = &c[0];
        // "9/10" and "pass/fail" are not paths.
        if hit.contains('/') && !hit.contains(['.', '_']) && (hit.chars().all(|ch| ch.is_ascii_digit() || ch == '/') || doubt().is_match(&hit.replace('/', " "))) {
            hit.to_string()
        } else {
            " code ".to_string()
        }
    })
    .into_owned()
}

fn plain(report: &str) -> String {
    let text = report.to_lowercase().replace(['’', '‘'], "'").replace(['*', '#'], "").replace(['–', '—'], " - ");
    let text = without_names(&text);
    let text: Vec<String> = text.lines().map(|line| line.split_whitespace().collect::<Vec<_>>().join(" ")).collect();
    text.join("\n")
}

const FINE: &str = " zzfine ";

/// Work a member deliberately left as it was.
fn spared() -> &'static [Regex] {
    static SET: OnceLock<Vec<Regex>> = OnceLock::new();
    SET.get_or_init(|| vec![Regex::new(r"\b(?:left|leaving|kept) (?:[\w'-]+ ){0,5}?(?:untouched|unchanged|intact|alone|as is|as-is|as it was|as they were|in place)\b").unwrap()])
}

fn strip(text: &str, set: &[Regex]) -> String {
    set.iter().fold(text.to_string(), |text, re| re.replace_all(&text, FINE).into_owned())
}

/// `strip` for patterns with free words inside, which must not cross into another clause.
fn strip_loose(text: &str, set: &[Regex]) -> String {
    set.iter().fold(text.to_string(), |text, re| {
        re.replace_all(&text, |c: &regex::Captures| {
            let hit = &c[0];
            let turns = has_word(hit, &["and", "or", "but", "with", "while", "found", "saw", "then", "so", "because", "when", "where", "which", "caused", "introduced", "causes", "though", "except", "not", "never", "no"])
                || (hit.contains("n't") && !hit.starts_with("doesn't") && !hit.starts_with("won't"));
            let open = has_word(hit, &["left", "leaving", "kept"]) && doubt().find_iter(hit).any(|m| m.as_str() != "left");
            if turns || open { hit.to_string() } else { FINE.to_string() }
        })
        .into_owned()
    })
}

fn has_word(text: &str, words: &[&str]) -> bool {
    text.split(|c: char| !c.is_alphanumeric()).any(|w| words.contains(&w))
}

pub(super) fn plain_success(role: &str, report: &str) -> bool {
    let report = report.trim();
    if plan::outcome(report) != Outcome::Done || report.is_empty() || report == "Done." || super::is_quiet(report) {
        return false;
    }
    if report.contains(['❌', '✗', '✘', '✖', '⚠', '🔴', '🚫', '⛔', '🛑']) {
        return false;
    }
    let mut text = plain(report);
    if text.contains('?') || short_count(role, &text) {
        return false;
    }
    let lead = plain(report.split("\n\n").next().unwrap_or(""));
    text = strip_loose(&strip(&text, clear()), spared());
    if role == "builder" {
        text = strip_loose(&text, solved());
    }
    if doubt().is_match(&text) {
        return false;
    }
    match role {
        "tester" => {
            has_word(&lead, &["pass", "passed", "passes", "passing", "succeeded", "succeed", "succeeds", "successful", "successfully", "green"])
                && !has_word(&text, &["only", "ignored", "flaky", "retried", "retry", "retries", "reran", "rerun"])
        }
        "reviewer" => {
            let rest = strip(&lead, clear());
            has_word(&rest, &["zzfine", "sound", "lgtm", "clean", "solid", "approve", "approved", "shippable"])
                || ["looks good", "look good", "ready to", "good to go", "safe to merge", "ship it"].iter().any(|w| rest.contains(w))
        }
        _ => true,
    }
}

/// Checks a report counts as failed, whatever status came with it.
fn counted_failures(text: &str) -> bool {
    static RE: OnceLock<[Regex; 2]> = OnceLock::new();
    let [re, mended] = RE.get_or_init(|| {
        let n = r"(?:[1-9][\d,]*|one|two|three|four|five|six|seven|eight|nine|ten|several|some|a few)";
        let what = r"(?:tests?|checks?|cases?|specs?|suites?|assertions?)";
        [Regex::new(&format!(r"(?:^|[\s(,;:])(?:{n} (?:{what} )?(?:still )?(?:failed|failing|fail|failures?)\b|(?:failed|failures?|failing) ?[:=] ?[1-9]|(?:the )?(?:tests?|checks?|build|suite|typecheck|type check) (?:still |is still |are still )?(?:failing|fails|is failing|are failing|did not pass|didn't pass|don't pass|doesn't pass|do not pass|does not pass)\b)")).unwrap(),
        Regex::new(&format!(r"\b(?:fixed|repaired|resolved|corrected|updated) (?:the |all )?{n} (?:{what} )?(?:that )?(?:were |was )?(?:failing|failed|failures?)\b")).unwrap()]
    });
    re.is_match(&mended.replace_all(text, FINE))
}

/// Problems a reviewer wrote into its report instead of a card.
fn uncarded_findings(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"\b(?:(?:i |we )?(?:found|spotted|noticed|identified|caught|saw|there (?:is|are)|has|have|with|contains?) (?:a|an|one|two|three|four|five|\d+|some|several|a few|a couple of) (?:[\w-]+ ){0,2}?(?:bugs?|issues?|problems?|regressions?|flaws?|defects?|concerns?|findings?|leaks?|vulnerabilit\w*|race conditions?|crash(?:es)?|nits?)|(?:one|two|three|four|five|[1-9]\d*) (?:[\w-]+ ){0,2}?(?:bugs?|issues?|problems?|regressions?|flaws?|defects?|concerns?|findings?|nits?)|unsound|not ready|isn't ready|not safe|unsafe to|do not merge|don't merge|request(?:ing)? changes|needs? (?:a |some )?(?:fix|fixing|fixes|work|changes))\b").unwrap()
    });
    re.is_match(text)
}

/// Whether a report its member declared done holds up.
pub(super) fn declared_success(role: &str, report: &str) -> bool {
    let report = report.trim();
    if plan::outcome(report) != Outcome::Done || report.is_empty() || report == "Done." || super::is_quiet(report) {
        return false;
    }
    let text = strip(&plain(report), clear());
    match role {
        "builder" => !counted_failures(&strip_loose(&text, solved())),
        "tester" => !counted_failures(&text) && !short_count(role, &text) && !report.contains(['❌', '✗', '✘', '✖', '🔴']),
        "reviewer" => !uncarded_findings(&text),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::{declared_success, plain_success};

    #[test]
    fn a_declared_done_outweighs_wording_but_not_failures() {
        for (role, report) in [
            ("builder", "Built the form, but kept the old API. It does not touch auth. Overall 3 of 4 files changed."),
            ("builder", "Fixed the crash. 40 passed, 0 failed."),
            ("scout", "I found the cause of the crash, but it is not in auth."),
            ("tester", "All 12 checks passed, 0 failed, but the suite is not fast."),
            ("reviewer", "Looks good overall. No issues, and I didn't find any bugs."),
        ] {
            assert!(declared_success(role, report), "{role}: {report}");
        }
        for (role, report) in [
            ("builder", "Done."),
            ("builder", "Failed: no access."),
            ("builder", "Built it. 2 tests failed."),
            ("tester", "10 passed and 2 failed."),
            ("tester", "9 of 10 checks passed."),
            ("tester", "The checks did not pass."),
            ("reviewer", "I found two bugs in the parser."),
            ("reviewer", "Looks good, one minor nit in the parser."),
        ] {
            assert!(!declared_success(role, report), "{role}: {report}");
        }
    }

    #[test]
    fn obvious_successes_pass() {
        for (role, report) in [
            ("builder", "Built the page.\n\nNothing is left."),
            ("builder", "Fixed the login bug."),
            ("builder", "I fixed the crash on startup.\n\nThe cache now resets in `src/lib/error-state.ts`. All 42 tests pass. Nothing is left to do."),
            ("builder", "Added a dark mode toggle to settings.\n\nVerified with `npm test`: 120 passed, 0 failed. I didn't commit."),
            ("builder", "The layout bug is fixed.\n\n**Left:** nothing."),
            ("builder", "Renamed the helper across 6 files.\n\nLeft the public API unchanged. No regressions."),
            ("scout", "The config lives in config/app.toml and loads at startup."),
            ("tester", "All 12 checks passed, 0 failed."),
            ("tester", "10 of 10 checks passed."),
            ("tester", "The full suite is green (48/48)."),
            ("tester", "All tests passed.\n\nfail 0"),
            ("reviewer", "No problems found. The change is sound."),
            ("reviewer", "I found no bugs in this change."),
            ("reviewer", "I didn't find any issues. Looks good to merge."),
        ] {
            assert!(plain_success(role, report), "{role}: {report}");
        }
    }

    #[test]
    fn doubtful_reports_do_not() {
        for (role, report) in [
            ("builder", "The deploy failed."),
            ("builder", "Updated the config.\n\nThe deploy failed."),
            ("builder", "The build was broken."),
            ("builder", "Fixed the header and the footer is broken."),
            ("builder", "Fixed the crash. The export is still slow."),
            ("builder", "Built the form, but saving is manual."),
            ("builder", "Built the form. Validation is left."),
            ("builder", "Built the form. It needs a migration."),
            ("builder", "Built the form. The API isn't reachable."),
            ("builder", "No tests cover the error path."),
            ("builder", "Done."),
            ("scout", "I found a bug in the auth flow."),
            ("scout", "I found the cause of the crash."),
            ("scout", "The token check is missing on two routes."),
            ("tester", "9 of 10 checks passed."),
            ("tester", "Nine out of ten checks passed."),
            ("tester", "9/10 checks passed."),
            ("tester", "Tests passed: 9 of the 10."),
            ("tester", "90% of tests passed."),
            ("tester", "Most checks passed."),
            ("tester", "All checks passed except checkout."),
            ("tester", "10 passed and 2 failed."),
            ("tester", "v2.0 failed, the rest passed."),
            ("tester", "The checks did not pass."),
            ("tester", "I looked at the password screen."),
            ("reviewer", "No idea what this does."),
            ("reviewer", "Looks good overall."),
            ("reviewer", "The change is unsound."),
            ("reviewer", "Looks good, one minor nit in the parser."),
        ] {
            assert!(!plain_success(role, report), "{role}: {report}");
        }
    }
}
