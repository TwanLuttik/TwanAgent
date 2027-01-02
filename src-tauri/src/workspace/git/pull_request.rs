//! GitHub pull requests. `ls-remote` lists heads. `gh` says which are still open.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use super::worktree::{git_worktree_add, git_worktrees, GitWorktreeAdd};
use super::{
    clip, clip_bytes, drain, git_output, git_run, git_text, kill_git, GitTarget, GitText,
    PipeWait, OUTPUT_LIMIT,
};
use serde::{Deserialize, Serialize};

use crate::env_path::command_path;
use crate::error::{Error, Result};

use super::GitPullRequest;

pub fn git_pull_requests(target: &GitTarget) -> Result<Vec<GitPullRequest>> {
    if target.remote.is_some() {
        return Ok(Vec::new());
    }
    let remote = match git_text(target, &["remote", "get-url", "origin"]) {
        Ok(GitText::Output(text)) => text,
        Ok(GitText::NotRepo) | Err(_) => return Ok(Vec::new()),
    };
    let Some(repo) = github_repo_slug(&remote) else {
        return Ok(Vec::new());
    };
    let heads = match git_text(
        target,
        &["ls-remote", "--refs", "origin", "refs/pull/*/head"],
    )? {
        GitText::NotRepo => return Ok(Vec::new()),
        GitText::Output(text) => text,
    };
    let mut rows = parse_pull_request_heads(&heads, &repo);
    if rows.is_empty() {
        return Ok(rows);
    }
    // `gh` is the only way to tell a closed request from an open one. Without it, every
    // advertised head stays open, which is what the menu shows by default.
    if let Some(states) = pull_request_states(target) {
        for row in &mut rows {
            if let Some(info) = states.get(&row.number) {
                if !info.title.is_empty() {
                    row.title.clone_from(&info.title);
                }
                row.open = info.open;
            }
        }
    }
    Ok(rows)
}

/// `origin` when this folder has one. None for a missing remote or a cloud project.
pub fn git_remote_url(target: &GitTarget) -> Option<String> {
    if target.remote.is_some() {
        return None;
    }
    match git_text(target, &["remote", "get-url", "origin"]) {
        Ok(GitText::Output(text)) if !text.trim().is_empty() => Some(text),
        _ => None,
    }
}

/// `owner/repo` from an https or ssh GitHub remote. None for any other host.
pub fn github_repo_slug(remote: &str) -> Option<String> {
    let raw = remote.trim().trim_end_matches('/').trim_end_matches(".git");
    if raw.is_empty() {
        return None;
    }
    let path = if let Some(rest) = raw.strip_prefix("git@github.com:") {
        rest
    } else if let Some(rest) = raw.strip_prefix("ssh://git@github.com/") {
        rest
    } else if let Some(rest) = raw
        .strip_prefix("https://github.com/")
        .or_else(|| raw.strip_prefix("http://github.com/"))
    {
        rest
    } else {
        return None;
    };
    let mut parts = path.split('/').filter(|part| !part.is_empty());
    let owner = parts.next()?;
    let repo = parts.next()?;
    if parts.next().is_some() || !github_slug_part(owner) || !github_repo_part(repo) {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

/// A repository name may start with a dot, as an organization's `.github` does.
fn github_repo_part(part: &str) -> bool {
    part.len() <= 100 && github_slug_part(part.strip_prefix('.').unwrap_or(part))
}

fn github_slug_part(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 100
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && !part.starts_with('.')
        && !part.ends_with('.')
}

/// `ls-remote` lines are `<oid><tab>refs/pull/<n>/head`. Closed requests are not advertised.
pub fn parse_pull_request_heads(text: &str, repo: &str) -> Vec<GitPullRequest> {
    let mut rows = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in text.lines() {
        let Some((oid, reference)) = line.split_once('\t').or_else(|| line.split_once(' ')) else {
            continue;
        };
        let oid = oid.trim();
        let Some(number) = pull_request_number(reference.trim()) else {
            continue;
        };
        if oid.len() < 7 || !oid.chars().all(|c| c.is_ascii_hexdigit()) || !seen.insert(number) {
            continue;
        }
        rows.push(GitPullRequest {
            number,
            title: String::new(),
            branch: format!("pr/{number}"),
            head: oid.to_string(),
            url: format!("https://github.com/{repo}/pull/{number}"),
            open: true,
        });
    }
    rows.sort_by_key(|row| std::cmp::Reverse(row.number));
    rows
}

fn pull_request_number(reference: &str) -> Option<u32> {
    let rest = reference.strip_prefix("refs/pull/")?;
    let number = rest.strip_suffix("/head")?;
    if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let parsed: u32 = number.parse().ok()?;
    if parsed == 0 {
        None
    } else {
        Some(parsed)
    }
}

#[derive(Debug)]
pub struct PullRequestInfo {
    pub title: String,
    pub open: bool,
}

/// The pull request for the branch that is checked out. `gh pr view` is the source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitBranchPullRequest {
    pub number: u32,
    pub title: String,
    pub state: String,
    pub body: String,
    pub author: String,
    pub base: String,
    pub head: String,
    pub url: String,
    pub additions: u32,
    pub deletions: u32,
    pub changed: u32,
    pub review: String,
    pub checks: GitPullRequestChecks,
    pub commits: Vec<GitPullRequestCommit>,
    pub files: Vec<GitPullRequestFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestChecks {
    pub pass: u32,
    pub fail: u32,
    pub pending: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestCommit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub at: String,
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestFile {
    pub path: String,
    pub additions: u32,
    pub deletions: u32,
}

/// `gh pr view --json` for the current branch. None when the payload is not a pull request.
pub fn parse_branch_pull_request(text: &str) -> Option<GitBranchPullRequest> {
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let number = json_u32(&value, "number");
    if number == 0 {
        return None;
    }
    let draft = value
        .get("isDraft")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let raw_state = value.get("state").and_then(|v| v.as_str()).unwrap_or("");
    let state = if raw_state.eq_ignore_ascii_case("merged") {
        "merged"
    } else if raw_state.eq_ignore_ascii_case("closed") {
        "closed"
    } else if draft {
        "draft"
    } else {
        "open"
    };
    let title = clip_text(
        value
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim(),
        180,
    );
    let title = if title.is_empty() {
        format!("Pull request #{number}")
    } else {
        title
    };
    let author = value
        .get("author")
        .and_then(|author| {
            author
                .get("login")
                .and_then(|v| v.as_str())
                .filter(|login| !login.is_empty())
                .or_else(|| author.get("name").and_then(|v| v.as_str()))
        })
        .unwrap_or("")
        .trim()
        .to_string();
    let review = match value
        .get("reviewDecision")
        .and_then(|v| v.as_str())
        .unwrap_or("")
    {
        "APPROVED" => "approved",
        "CHANGES_REQUESTED" => "changes",
        "REVIEW_REQUIRED" => "review",
        _ => "",
    };
    let mut commits = Vec::new();
    if let Some(rows) = value.get("commits").and_then(|v| v.as_array()) {
        for row in rows.iter().take(40) {
            let hash = row.get("oid").and_then(|v| v.as_str()).unwrap_or("").trim();
            if hash.len() < 7 {
                continue;
            }
            let author = row
                .get("authors")
                .and_then(|v| v.as_array())
                .and_then(|authors| authors.first())
                .and_then(|author| {
                    author
                        .get("login")
                        .and_then(|v| v.as_str())
                        .filter(|login| !login.is_empty())
                        .or_else(|| author.get("name").and_then(|v| v.as_str()))
                })
                .unwrap_or("")
                .trim()
                .to_string();
            commits.push(GitPullRequestCommit {
                short: hash.chars().take(7).collect(),
                hash: hash.to_string(),
                author,
                at: row
                    .get("authoredDate")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                subject: clip_text(
                    row.get("messageHeadline")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim(),
                    200,
                ),
            });
        }
    }
    let file_rows = value.get("files").and_then(|v| v.as_array());
    let mut changed = json_u32(&value, "changedFiles");
    if changed == 0 {
        changed = file_rows
            .map(|rows| rows.len().min(u32::MAX as usize) as u32)
            .unwrap_or(0);
    }
    let mut files = Vec::new();
    if let Some(rows) = file_rows {
        for row in rows.iter().take(80) {
            let path = row
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if path.is_empty() {
                continue;
            }
            files.push(GitPullRequestFile {
                path: path.to_string(),
                additions: json_u32(row, "additions"),
                deletions: json_u32(row, "deletions"),
            });
        }
    }
    Some(GitBranchPullRequest {
        number,
        title,
        state: state.to_string(),
        body: clip_text(
            value
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim(),
            6_000,
        ),
        author,
        base: value
            .get("baseRefName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        head: value
            .get("headRefName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        url: value
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        additions: json_u32(&value, "additions"),
        deletions: json_u32(&value, "deletions"),
        changed,
        review: review.to_string(),
        checks: count_checks(value.get("statusCheckRollup")),
        commits,
        files,
    })
}

fn json_u32(value: &serde_json::Value, key: &str) -> u32 {
    value
        .get(key)
        .and_then(|n| {
            n.as_u64()
                .or_else(|| n.as_i64().filter(|n| *n > 0).map(|n| n as u64))
        })
        .unwrap_or(0)
        .min(u64::from(u32::MAX)) as u32
}

fn clip_text(text: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, ch) in text.chars().enumerate() {
        if i >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn count_checks(value: Option<&serde_json::Value>) -> GitPullRequestChecks {
    let mut checks = GitPullRequestChecks {
        pass: 0,
        fail: 0,
        pending: 0,
    };
    let Some(rows) = value.and_then(|v| v.as_array()) else {
        return checks;
    };
    for row in rows {
        let kind = row.get("__typename").and_then(|v| v.as_str()).unwrap_or("");
        if kind == "CheckRun" {
            let status = row.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let conclusion = row.get("conclusion").and_then(|v| v.as_str()).unwrap_or("");
            if !status.eq_ignore_ascii_case("completed") {
                checks.pending += 1;
                continue;
            }
            match conclusion.to_ascii_uppercase().as_str() {
                "SUCCESS" | "NEUTRAL" | "SKIPPED" => checks.pass += 1,
                "FAILURE" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => {
                    checks.fail += 1
                }
                _ => checks.pending += 1,
            }
        } else {
            match row
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_uppercase()
                .as_str()
            {
                "SUCCESS" => checks.pass += 1,
                "FAILURE" | "ERROR" => checks.fail += 1,
                _ => checks.pending += 1,
            }
        }
    }
    checks
}

/// `gh pr list` for open and closed requests. None when the CLI is missing or refuses.
fn pull_request_states(target: &GitTarget) -> Option<HashMap<u32, PullRequestInfo>> {
    let text = local_tool(
        &target.root,
        "gh",
        &[
            "pr",
            "list",
            "--state",
            "all",
            "--limit",
            "100",
            "--json",
            "number,title,state",
        ],
    )
    .ok()?;
    parse_pull_request_states(&text)
}

pub fn parse_pull_request_states(text: &str) -> Option<HashMap<u32, PullRequestInfo>> {
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let rows = value.as_array()?;
    let mut out = HashMap::new();
    for row in rows {
        let Some(number) = row.get("number").and_then(|n| n.as_u64()) else {
            continue;
        };
        let number = number as u32;
        if number == 0 {
            continue;
        }
        let title = row
            .get("title")
            .and_then(|title| title.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(140)
            .collect();
        let state = row
            .get("state")
            .and_then(|state| state.as_str())
            .unwrap_or("");
        out.insert(
            number,
            PullRequestInfo {
                title,
                open: state.eq_ignore_ascii_case("open"),
            },
        );
    }
    Some(out)
}

/// Fetch one open pull request and check it out in a worktree under the app data directory.
pub fn git_pull_request_checkout(target: &GitTarget, number: u32) -> Result<GitWorktreeAdd> {
    if target.remote.is_some() {
        return Err(Error::Other(
            "pull requests are only opened for a project on this Mac".into(),
        ));
    }
    if number == 0 {
        return Err(Error::Other("that pull request does not exist".into()));
    }
    let listed = git_worktrees(target)?;
    if listed.is_empty() {
        return Err(Error::Other("not a git repository".into()));
    }
    if listed.iter().any(|row| row.bare) {
        return Err(Error::Other(
            "a bare repository cannot grow a worktree".into(),
        ));
    }
    let remote = match git_text(target, &["remote", "get-url", "origin"]) {
        Ok(GitText::Output(text)) => text,
        Ok(GitText::NotRepo) | Err(_) => String::new(),
    };
    if github_repo_slug(&remote).is_none() {
        return Err(Error::Other("this project has no GitHub remote".into()));
    }
    let reference = format!("refs/pull/{number}/head");
    let fetched = git_output(target, &["ls-remote", "origin", &reference])?;
    let Some(head) = fetched.split_whitespace().next() else {
        return Err(Error::Other(format!("pull request {number} is not open")));
    };
    if head.len() < 7 || !head.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::Other(format!("pull request {number} is not open")));
    }
    let branch = format!("pr/{number}");
    if let Some(row) = listed
        .iter()
        .find(|row| row.branch.as_deref() == Some(branch.as_str()))
    {
        return Ok(GitWorktreeAdd {
            opened: row.path.clone(),
            worktrees: listed,
        });
    }
    let refspec = format!("+{reference}:refs/heads/{branch}");
    git_run(target, &["fetch", "origin", &refspec])?;
    git_worktree_add(target, &branch, false)
}

pub(super) fn local_tool(root: &Path, program: &str, args: &[&str]) -> Result<String> {
    if program.is_empty() || program.contains('/') || program.contains('\\') {
        return Err(Error::Other("invalid command".into()));
    }
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(root)
        .env("PATH", command_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|_| Error::Other(format!("{program} is not available")))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::Other("missing command stdout".into()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| Error::Other("missing command stderr".into()))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        super::set_nonblocking(stdout.as_raw_fd());
        super::set_nonblocking(stderr.as_raw_fd());
    }
    let mut out_buf = Vec::new();
    let mut err_buf = Vec::new();
    let mut pause = PipeWait::default();
    let started = std::time::Instant::now();
    let status = loop {
        pause.open[0] = drain(&mut stdout, &mut out_buf);
        pause.open[1] = drain(&mut stderr, &mut err_buf);
        // Nothing reads past the cap, so the command would block on its pipe until the timeout.
        if out_buf.len() >= OUTPUT_LIMIT {
            kill_git(&mut child);
            return Ok(clip_bytes(&String::from_utf8_lossy(&out_buf)));
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                drain(&mut stdout, &mut out_buf);
                drain(&mut stderr, &mut err_buf);
                break status;
            }
            Ok(None) if started.elapsed() > Duration::from_secs(20) => {
                kill_git(&mut child);
                return Err(Error::Other(format!("{program} timed out")));
            }
            Ok(None) => pause.wait(&stdout, &stderr),
            Err(err) => return Err(Error::Other(err.to_string())),
        }
    };
    if !status.success() {
        return Err(Error::Other(clip(&String::from_utf8_lossy(&err_buf))));
    }
    Ok(clip_bytes(&String::from_utf8_lossy(&out_buf)))
}

const BRANCH_PULL_REQUEST_FIELDS: &str = "number,title,state,isDraft,body,author,baseRefName,headRefName,url,additions,deletions,changedFiles,reviewDecision,statusCheckRollup,commits,files";

const PAGE_FIELDS: &str = "number,title,state,isDraft,body,author,baseRefName,headRefName,url,additions,deletions,changedFiles,reviewDecision,statusCheckRollup,commits,files,comments,reviews";
const PAGE_DIFF_LIMIT: usize = 180_000;

/// One pull request, ready to show. `gh pr view` and `gh pr diff` are the source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestPage {
    pub number: u32,
    pub title: String,
    pub state: String,
    pub body: String,
    pub author: String,
    pub base: String,
    pub head: String,
    pub url: String,
    pub additions: u32,
    pub deletions: u32,
    pub changed: u32,
    pub review: String,
    pub checks: Vec<GitPullRequestCheck>,
    pub conversation: Vec<GitPullRequestNote>,
    pub commits: Vec<GitPullRequestCommit>,
    pub files: Vec<GitPullRequestFile>,
    pub diff: String,
    pub diff_clipped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestCheck {
    pub name: String,
    pub state: String,
    /// Check run or status page. Empty when GitHub did not give an http(s) link.
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestNote {
    pub author: String,
    pub body: String,
    pub at: String,
    /// `comment` for a conversation reply. `review` for a review.
    pub kind: String,
}

/// `owner/repo` when both parts and the number could be a GitHub pull request.
pub fn github_pull_slug(owner: &str, repo: &str, number: u32) -> Option<String> {
    if number == 0 || !github_slug_part(owner) || !github_repo_part(repo) {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

/// Load one pull request by owner, repo, and number. The checkout does not matter.
pub fn git_pull_request_page(owner: &str, repo: &str, number: u32) -> Result<GitPullRequestPage> {
    let Some(slug) = github_pull_slug(owner, repo, number) else {
        return Err(Error::Other("that is not a GitHub pull request".into()));
    };
    let number_arg = number.to_string();
    let root = std::env::temp_dir();
    let json = local_tool(
        &root,
        "gh",
        &[
            "pr",
            "view",
            &number_arg,
            "--repo",
            &slug,
            "--json",
            PAGE_FIELDS,
        ],
    )?;
    let diff =
        local_tool(&root, "gh", &["pr", "diff", &number_arg, "--repo", &slug]).unwrap_or_default();
    parse_pull_request_page(&json, &diff)
        .ok_or_else(|| Error::Other("GitHub did not return that pull request".into()))
}

/// `gh pr view --json` plus the diff text. None when the payload is not a pull request.
pub fn parse_pull_request_page(text: &str, diff: &str) -> Option<GitPullRequestPage> {
    let head = parse_branch_pull_request(text)?;
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let mut notes = Vec::new();
    if let Some(rows) = value.get("comments").and_then(|v| v.as_array()) {
        for row in rows {
            push_note(&mut notes, row, "comment", "createdAt");
        }
    }
    if let Some(rows) = value.get("reviews").and_then(|v| v.as_array()) {
        for row in rows {
            push_note(&mut notes, row, "review", "submittedAt");
        }
    }
    notes.sort_by(
        |left, right| match (left.at.is_empty(), right.at.is_empty()) {
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            _ => left.at.cmp(&right.at).then(left.kind.cmp(&right.kind)),
        },
    );
    notes.truncate(60);
    let mut checks = Vec::new();
    if let Some(rows) = value.get("statusCheckRollup").and_then(|v| v.as_array()) {
        for row in rows.iter().take(50) {
            let name = row
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|name| !name.is_empty())
                .or_else(|| row.get("context").and_then(|v| v.as_str()))
                .unwrap_or("check")
                .trim();
            checks.push(GitPullRequestCheck {
                name: clip_text(name, 120),
                state: check_state(row).to_string(),
                url: check_url(row),
            });
        }
    }
    let (diff, diff_clipped) = clip_diff(diff);
    Some(GitPullRequestPage {
        number: head.number,
        title: head.title,
        state: head.state,
        body: clip_text(
            value
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim(),
            // Bot descriptions are mostly markup. Cutting them early loses links.
            40_000,
        ),
        author: head.author,
        base: head.base,
        head: head.head,
        url: head.url,
        additions: head.additions,
        deletions: head.deletions,
        changed: head.changed,
        review: head.review,
        checks,
        conversation: notes,
        commits: head.commits,
        files: head.files,
        diff,
        diff_clipped,
    })
}

fn push_note(
    notes: &mut Vec<GitPullRequestNote>,
    row: &serde_json::Value,
    kind: &str,
    at_key: &str,
) {
    let author = row.get("author").map(person_name).unwrap_or_default();
    let mut body = row
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if body.is_empty() && kind == "review" {
        body = match row.get("state").and_then(|v| v.as_str()).unwrap_or("") {
            "APPROVED" => "Approved".to_string(),
            "CHANGES_REQUESTED" => "Requested changes".to_string(),
            _ => String::new(),
        };
    }
    if body.is_empty() {
        return;
    }
    notes.push(GitPullRequestNote {
        author,
        body: clip_text(&body, 24_000),
        at: row
            .get(at_key)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        kind: kind.to_string(),
    });
}

fn person_name(value: &serde_json::Value) -> String {
    value
        .get("login")
        .and_then(|v| v.as_str())
        .filter(|login| !login.is_empty())
        .or_else(|| value.get("name").and_then(|v| v.as_str()))
        .unwrap_or("")
        .trim()
        .to_string()
}

/// `detailsUrl` is a check run. `targetUrl` is a commit status. Anything else is dropped.
fn check_url(row: &serde_json::Value) -> String {
    for key in ["detailsUrl", "targetUrl"] {
        let Some(raw) = row.get(key).and_then(|value| value.as_str()) else {
            continue;
        };
        if let Some(url) = http_url(raw) {
            return url;
        }
    }
    String::new()
}

fn http_url(raw: &str) -> Option<String> {
    let url = raw.trim();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    if rest.is_empty()
        || url.len() > 500
        || url.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    Some(url.to_string())
}

fn check_state(row: &serde_json::Value) -> &'static str {
    let kind = row.get("__typename").and_then(|v| v.as_str()).unwrap_or("");
    if kind == "CheckRun" {
        let status = row.get("status").and_then(|v| v.as_str()).unwrap_or("");
        let conclusion = row.get("conclusion").and_then(|v| v.as_str()).unwrap_or("");
        if !status.eq_ignore_ascii_case("completed") {
            return "pending";
        }
        return match conclusion.to_ascii_uppercase().as_str() {
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => "pass",
            "FAILURE" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => "fail",
            _ => "pending",
        };
    }
    match row
        .get("state")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "SUCCESS" => "pass",
        "FAILURE" | "ERROR" => "fail",
        _ => "pending",
    }
}

fn clip_diff(diff: &str) -> (String, bool) {
    let diff = diff.trim_end_matches('\n');
    if diff.chars().count() <= PAGE_DIFF_LIMIT {
        return (diff.to_string(), false);
    }
    let clipped: String = diff.chars().take(PAGE_DIFF_LIMIT).collect();
    (format!("{clipped}\n…"), true)
}

/// The open request for the checked-out branch. Missing `gh`, or no request, is an empty result.
pub fn git_branch_pull_request(target: &GitTarget) -> Result<Option<GitBranchPullRequest>> {
    if target.remote.is_some() {
        return Ok(None);
    }
    match local_tool(
        target.root.as_path(),
        "gh",
        &["pr", "view", "--json", BRANCH_PULL_REQUEST_FIELDS],
    ) {
        Ok(text) => Ok(parse_branch_pull_request(&text)),
        Err(_) => Ok(None),
    }
}

const NOT_GITHUB: &str = "This folder is not a GitHub remote.";
const NEED_BRANCH: &str = "Switch to a branch before opening a pull request.";
const FILE_LIST_CAP: usize = 20;

/// Text the user can edit before it is committed and sent to GitHub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitPullRequestDraft {
    pub title: String,
    pub body: String,
    pub commit: String,
    pub dirty: bool,
    /// Set when this branch already has an open or draft pull request.
    pub existing: Option<GitCreatedPullRequest>,
}

/// A pull request `gh` created, or the one this branch already had.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCreatedPullRequest {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub owner: String,
    pub repo: String,
    /// False when GitHub already had an open request for this branch.
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PullRequestFileStat {
    path: String,
    additions: u32,
    deletions: u32,
}

struct PullRequestDraftText {
    title: String,
    body: String,
    commit: String,
}

/// Branch name, diff stat, and an optional pull request template. No network.
fn compose_pull_request_draft(
    branch: &str,
    files: &[PullRequestFileStat],
    template: &str,
    preferred: &str,
) -> PullRequestDraftText {
    let title = pull_request_title(branch, preferred);
    let mut body = format!("## Summary\n- {title}\n");
    if !files.is_empty() {
        body.push_str(&format!("- {}\n\n## Changes\n", stat_line(files)));
        let mut shown: Vec<&PullRequestFileStat> = files.iter().collect();
        shown.sort_by(|left, right| left.path.cmp(&right.path));
        let extra = shown.len().saturating_sub(FILE_LIST_CAP);
        for file in shown.iter().take(FILE_LIST_CAP) {
            body.push_str(&format!(
                "- `{}` (+{} -{})\n",
                file.path, file.additions, file.deletions
            ));
        }
        if extra > 0 {
            let noun = if extra == 1 { "file" } else { "files" };
            body.push_str(&format!("- {extra} more {noun}\n"));
        }
    }
    let template = template.trim();
    if !template.is_empty() {
        if !body.ends_with("\n\n") {
            body.push('\n');
        }
        body.push_str(template);
        if !template.ends_with('\n') {
            body.push('\n');
        }
    }
    let commit = if preferred.trim().is_empty() {
        if files.is_empty() {
            title.clone()
        } else {
            format!("{title}\n\n{}", stat_line(files))
        }
    } else {
        preferred.trim().to_string()
    };
    PullRequestDraftText {
        title,
        body,
        commit,
    }
}

fn stat_line(files: &[PullRequestFileStat]) -> String {
    let count = files.len();
    let additions = files
        .iter()
        .fold(0u32, |sum, file| sum.saturating_add(file.additions));
    let deletions = files
        .iter()
        .fold(0u32, |sum, file| sum.saturating_add(file.deletions));
    let noun = if count == 1 { "file" } else { "files" };
    format!("{count} {noun} changed, +{additions} -{deletions}")
}

fn pull_request_title(branch: &str, preferred: &str) -> String {
    let preferred_line = preferred.trim().lines().next().unwrap_or("").trim();
    if !preferred_line.is_empty() {
        let cleaned = one_line(&clean_text(preferred_line, 240));
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    human_branch(branch)
}

fn human_branch(branch: &str) -> String {
    let mut name = branch.trim();
    if let Some((head, rest)) = name.split_once('/') {
        if branch_prefix(head) && !rest.trim().is_empty() {
            name = rest;
        }
    }
    let mut words = String::new();
    for ch in name.chars() {
        if matches!(ch, '/' | '-' | '_' | '.') {
            if !words.ends_with(' ') && !words.is_empty() {
                words.push(' ');
            }
            continue;
        }
        if !ch.is_control() {
            words.push(ch);
        }
    }
    let words = words.split_whitespace().collect::<Vec<_>>().join(" ");
    if words.is_empty() {
        return "Update".to_string();
    }
    let mut chars = words.chars();
    let Some(first) = chars.next() else {
        return "Update".to_string();
    };
    let mut title = String::new();
    title.extend(first.to_uppercase());
    title.push_str(chars.as_str());
    let title = clean_text(&title, 240);
    if title.is_empty() {
        "Update".to_string()
    } else {
        title
    }
}

fn branch_prefix(head: &str) -> bool {
    matches!(
        head.to_ascii_lowercase().as_str(),
        "feature"
            | "feat"
            | "fix"
            | "bug"
            | "bugfix"
            | "hotfix"
            | "chore"
            | "docs"
            | "doc"
            | "refactor"
            | "test"
            | "tests"
    )
}

fn one_line(text: &str) -> String {
    text.lines().next().unwrap_or("").trim().to_string()
}

fn clean_text(raw: &str, max: usize) -> String {
    let mut kept = String::new();
    for ch in raw.chars() {
        if ch == '\0' || (ch.is_control() && ch != '\n' && ch != '\t') {
            continue;
        }
        kept.push(ch);
    }
    clip_text(kept.trim(), max)
}

/// Suggested title, body, and commit message. Does not create a pull request.
pub fn git_pull_request_draft(target: &GitTarget, preferred: &str) -> Result<GitPullRequestDraft> {
    require_github(target)?;
    let branch = current_branch(target)?;
    let (files, dirty) = pull_request_file_stats(target)?;
    let template = read_pull_request_template(&target.root);
    let text = compose_pull_request_draft(&branch, &files, &template, preferred);
    let existing = open_pull_request(target)?;
    Ok(GitPullRequestDraft {
        title: text.title,
        body: text.body,
        commit: text.commit,
        dirty,
        existing,
    })
}

/// Open a pull request for the checked-out branch. An open one is returned as-is.
pub fn git_create_pull_request(
    target: &GitTarget,
    title: &str,
    body: &str,
) -> Result<GitCreatedPullRequest> {
    require_github(target)?;
    current_branch(target)?;
    if let Some(existing) = open_pull_request(target)? {
        return Ok(existing);
    }
    let title = sanitize_pull_title(title)?;
    let body = sanitize_pull_body(body)?;
    let args = create_pull_request_args(&title, &body);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match local_tool(target.root.as_path(), "gh", &refs) {
        Ok(text) => created_from_url(&text, &title, true),
        Err(err) => {
            let message = err.to_string();
            if let Some(existing) = pull_request_from_create_error(&message, &title) {
                return Ok(existing);
            }
            if message.trim().is_empty() {
                return Err(Error::Other("gh could not open the pull request.".into()));
            }
            Err(Error::Other(message))
        }
    }
}

fn require_github(target: &GitTarget) -> Result<String> {
    if target.remote.is_some() {
        return Err(Error::Other(NOT_GITHUB.into()));
    }
    let remote = git_remote_url(target).unwrap_or_default();
    github_repo_slug(&remote).ok_or_else(|| Error::Other(NOT_GITHUB.into()))
}

fn current_branch(target: &GitTarget) -> Result<String> {
    let text = git_output(target, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let name = text.trim();
    if name.is_empty() || name == "HEAD" {
        return Err(Error::Other(NEED_BRANCH.into()));
    }
    super::sanitize_git_branch(name)
}

fn pull_request_file_stats(target: &GitTarget) -> Result<(Vec<PullRequestFileStat>, bool)> {
    let rows = super::git_status_with(target, true)?;
    let dirty = !rows.is_empty();
    let mut stats = match pull_request_base(target) {
        Some(base) => match git_output(target, &["diff", "--numstat", &base]) {
            Ok(text) => super::parse_git_numstat(&text),
            Err(_) => HashMap::new(),
        },
        None => HashMap::new(),
    };
    if stats.is_empty() {
        for row in &rows {
            if let Some(path) = stat_path(&row.path) {
                stats.insert(path, (row.additions, row.deletions));
            }
        }
    } else {
        for row in &rows {
            if row.status == "untracked" {
                if let Some(path) = stat_path(&row.path) {
                    stats.insert(path, (row.additions, row.deletions));
                }
            }
        }
    }
    Ok((stat_files(stats), dirty))
}

fn stat_path(path: &str) -> Option<String> {
    let path = path.trim();
    if path.is_empty() || path.contains('`') || path.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(path.to_string())
}

fn stat_files(stats: HashMap<String, (u32, u32)>) -> Vec<PullRequestFileStat> {
    let mut files: Vec<PullRequestFileStat> = stats
        .into_iter()
        .map(|(path, (additions, deletions))| PullRequestFileStat {
            path,
            additions,
            deletions,
        })
        .collect();
    files.sort_by(|left, right| left.path.cmp(&right.path));
    files
}

fn pull_request_base(target: &GitTarget) -> Option<String> {
    let remote = origin_default(target)?;
    let text = git_output(target, &["merge-base", "HEAD", &remote]).ok()?;
    let sha = text.trim();
    if (7..65).contains(&sha.len()) && sha.chars().all(|ch| ch.is_ascii_hexdigit()) {
        Some(sha.to_string())
    } else {
        None
    }
}

fn origin_default(target: &GitTarget) -> Option<String> {
    if let Ok(text) = git_output(
        target,
        &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    ) {
        if let Some(name) = origin_ref_name(&text) {
            return Some(name);
        }
    }
    for candidate in ["main", "master"] {
        let name = format!("origin/{candidate}");
        if git_output(target, &["rev-parse", "--verify", "--quiet", &name]).is_ok() {
            return Some(name);
        }
    }
    None
}

fn origin_ref_name(raw: &str) -> Option<String> {
    let name = raw.trim().trim_start_matches("refs/remotes/");
    let rest = name.strip_prefix("origin/")?;
    let branch = super::sanitize_git_branch(rest).ok()?;
    Some(format!("origin/{branch}"))
}

fn read_pull_request_template(root: &Path) -> String {
    const FILES: &[&str] = &[
        ".github/PULL_REQUEST_TEMPLATE.md",
        ".github/pull_request_template.md",
        "docs/PULL_REQUEST_TEMPLATE.md",
        "PULL_REQUEST_TEMPLATE.md",
    ];
    for rel in FILES {
        if let Some(text) = read_repo_text(root, &root.join(rel)) {
            return text;
        }
    }
    let dir = root.join(".github").join("PULL_REQUEST_TEMPLATE");
    let Ok(entries) = fs::read_dir(&dir) else {
        return String::new();
    };
    let mut paths: Vec<_> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        })
        .collect();
    paths.sort();
    for path in paths {
        if let Some(text) = read_repo_text(root, &path) {
            return text;
        }
    }
    String::new()
}

fn read_repo_text(root: &Path, path: &Path) -> Option<String> {
    let root = fs::canonicalize(root).ok()?;
    let path = fs::canonicalize(path).ok()?;
    if !path.starts_with(&root) {
        return None;
    }
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 16_000 {
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    let text = clean_text(&text, 4_000);
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn open_pull_request(target: &GitTarget) -> Result<Option<GitCreatedPullRequest>> {
    match local_tool(
        target.root.as_path(),
        "gh",
        &["pr", "view", "--json", "number,title,state,isDraft,url"],
    ) {
        Ok(text) => parse_open_pull_request(&text),
        Err(err) => {
            let message = err.to_string();
            if gh_has_no_pull_request(&message) {
                Ok(None)
            } else if message.trim().is_empty() {
                Err(Error::Other("gh could not read the pull request.".into()))
            } else {
                Err(Error::Other(message))
            }
        }
    }
}

pub fn gh_has_no_pull_request(message: &str) -> bool {
    message
        .to_ascii_lowercase()
        .contains("no pull requests found")
}

pub fn pull_request_still_open(state: &str, draft: bool) -> bool {
    if state.eq_ignore_ascii_case("closed") || state.eq_ignore_ascii_case("merged") {
        return false;
    }
    draft || state.eq_ignore_ascii_case("open") || state.eq_ignore_ascii_case("draft")
}

pub fn parse_open_pull_request(text: &str) -> Result<Option<GitCreatedPullRequest>> {
    let value: serde_json::Value = serde_json::from_str(text.trim())
        .map_err(|_| Error::Other("GitHub did not return that pull request.".into()))?;
    let number = json_u32(&value, "number");
    if number == 0 {
        return Err(Error::Other(
            "GitHub did not return that pull request.".into(),
        ));
    }
    let draft = value
        .get("isDraft")
        .and_then(|flag| flag.as_bool())
        .unwrap_or(false);
    let state = value
        .get("state")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    if !pull_request_still_open(state, draft) {
        return Ok(None);
    }
    let url = value
        .get("url")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let Some((owner, repo, parsed, clean_url)) = parse_pull_request_url(url) else {
        return Err(Error::Other(
            "GitHub did not return that pull request.".into(),
        ));
    };
    if parsed != number {
        return Err(Error::Other(
            "GitHub did not return that pull request.".into(),
        ));
    }
    let title = clean_text(
        value
            .get("title")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .trim(),
        240,
    );
    let title = if title.is_empty() {
        format!("Pull request #{number}")
    } else {
        one_line(&title)
    };
    Ok(Some(GitCreatedPullRequest {
        number,
        title,
        url: clean_url,
        owner,
        repo,
        created: false,
    }))
}

pub fn parse_pull_request_url(text: &str) -> Option<(String, String, u32, String)> {
    for raw in text.split_whitespace() {
        let token = raw
            .trim_matches(|ch: char| matches!(ch, '<' | '>' | '"' | '\'' | '(' | ')' | '[' | ']'));
        let token = token.trim_end_matches(|ch: char| matches!(ch, '.' | ',' | ';'));
        let Some(rest) = token
            .strip_prefix("https://github.com/")
            .or_else(|| token.strip_prefix("http://github.com/"))
            .or_else(|| token.strip_prefix("https://www.github.com/"))
            .or_else(|| token.strip_prefix("http://www.github.com/"))
        else {
            continue;
        };
        let mut parts = rest.split('/');
        let owner = parts.next().unwrap_or("");
        let repo = parts.next().unwrap_or("").trim_end_matches(".git");
        if parts.next() != Some("pull") {
            continue;
        }
        let Some(number) = pull_number(parts.next().unwrap_or("")) else {
            continue;
        };
        if !github_slug_part(owner) || !github_repo_part(repo) {
            continue;
        }
        let url = format!("https://github.com/{owner}/{repo}/pull/{number}");
        return Some((owner.to_string(), repo.to_string(), number, url));
    }
    None
}

fn pull_number(raw: &str) -> Option<u32> {
    let digits: String = raw.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    if digits.is_empty() || digits.len() > 10 {
        return None;
    }
    let number: u32 = digits.parse().ok()?;
    if number == 0 {
        None
    } else {
        Some(number)
    }
}

pub fn pull_request_from_create_error(message: &str, title: &str) -> Option<GitCreatedPullRequest> {
    if !message.to_ascii_lowercase().contains("already exists") {
        return None;
    }
    let (owner, repo, number, url) = parse_pull_request_url(message)?;
    Some(created_pull_request(owner, repo, number, url, title, false))
}

fn created_from_url(text: &str, title: &str, created: bool) -> Result<GitCreatedPullRequest> {
    let (owner, repo, number, url) = parse_pull_request_url(text)
        .ok_or_else(|| Error::Other("GitHub did not return the pull request.".into()))?;
    Ok(created_pull_request(
        owner, repo, number, url, title, created,
    ))
}

fn created_pull_request(
    owner: String,
    repo: String,
    number: u32,
    url: String,
    title: &str,
    created: bool,
) -> GitCreatedPullRequest {
    let title = one_line(&clean_text(title, 240));
    let title = if title.is_empty() {
        format!("Pull request #{number}")
    } else {
        title
    };
    GitCreatedPullRequest {
        number,
        title,
        url,
        owner,
        repo,
        created,
    }
}

fn sanitize_pull_title(raw: &str) -> Result<String> {
    let line = one_line(raw);
    if line.is_empty() {
        return Err(Error::Other("Pull request title is empty.".into()));
    }
    if line.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err(Error::Other(
            "Pull request title has invalid characters.".into(),
        ));
    }
    let title = clean_text(&line, 240);
    if title.is_empty() {
        return Err(Error::Other("Pull request title is empty.".into()));
    }
    Ok(title)
}

fn sanitize_pull_body(raw: &str) -> Result<String> {
    if raw
        .chars()
        .any(|ch| ch == '\0' || (ch.is_control() && ch != '\n' && ch != '\t' && ch != '\r'))
    {
        return Err(Error::Other(
            "Pull request body has invalid characters.".into(),
        ));
    }
    Ok(clean_text(&raw.replace('\r', ""), 12_000))
}

fn create_pull_request_args(title: &str, body: &str) -> Vec<String> {
    vec![
        "pr".into(),
        "create".into(),
        "--title".into(),
        title.into(),
        "--body".into(),
        body.into(),
    ]
}

#[cfg(test)]
mod create_tests {
    use super::{
        compose_pull_request_draft, create_pull_request_args, gh_has_no_pull_request,
        git_create_pull_request, git_pull_request_draft, parse_open_pull_request,
        parse_pull_request_url, pull_request_from_create_error, read_pull_request_template,
        GitTarget, PullRequestFileStat, NEED_BRANCH, NOT_GITHUB,
    };
    use std::fs;
    use std::path::Path;
    use std::process::Command;

    fn temp_ws() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn local(dir: &Path) -> GitTarget {
        GitTarget::local(dir).unwrap()
    }

    fn git(path: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(path)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_repo(path: &Path) {
        fs::write(path.join("README.md"), "hi\n").unwrap();
        git(path, &["init", "-b", "main"]);
        git(path, &["config", "--local", "commit.gpgsign", "false"]);
        git(path, &["config", "user.email", "dev@example.com"]);
        git(path, &["config", "user.name", "Dev"]);
        git(path, &["add", "."]);
        git(path, &["commit", "-m", "init"]);
    }

    fn sample_files() -> Vec<PullRequestFileStat> {
        vec![
            PullRequestFileStat {
                path: "src/b.rs".into(),
                additions: 1,
                deletions: 0,
            },
            PullRequestFileStat {
                path: "src/a.rs".into(),
                additions: 12,
                deletions: 3,
            },
        ]
    }

    #[test]
    fn compose_pull_request_draft_uses_the_branch_and_the_diff() {
        let draft = compose_pull_request_draft("feature/open-pr", &sample_files(), "", "");
        assert_eq!(draft.title, "Open pr");
        assert!(draft.body.contains("## Summary\n- Open pr\n"));
        assert!(draft.body.contains("2 files changed, +13 -3"));
        assert!(draft.body.contains("- `src/a.rs` (+12 -3)\n"));
        assert!(draft.body.find("src/a.rs").unwrap() < draft.body.find("src/b.rs").unwrap());
        assert_eq!(draft.commit, "Open pr\n\n2 files changed, +13 -3");
    }

    #[test]
    fn compose_pull_request_draft_prefers_a_typed_message() {
        let preferred = "Ship the pane\n\nMore detail";
        let draft = compose_pull_request_draft("feature/open-pr", &sample_files(), "", preferred);
        assert_eq!(draft.title, "Ship the pane");
        assert_eq!(draft.commit, preferred);
        assert!(draft.body.contains("- Ship the pane\n"));
    }

    #[test]
    fn compose_pull_request_draft_keeps_the_template_and_caps_the_list() {
        let draft = compose_pull_request_draft(
            "feature/open-pr",
            &sample_files(),
            "## Checklist\n- [ ] tests\n",
            "",
        );
        assert!(draft.body.contains("## Checklist\n- [ ] tests"));
        let files: Vec<_> = (0..25)
            .map(|index| PullRequestFileStat {
                path: format!("f{index:02}.txt"),
                additions: 1,
                deletions: 0,
            })
            .collect();
        let many = compose_pull_request_draft("feature/many", &files, "", "");
        assert_eq!(many.title, "Many");
        assert!(many.body.contains("- `f00.txt` (+1 -0)\n"));
        assert!(many.body.contains("- `f19.txt` (+1 -0)\n"));
        assert!(!many.body.contains("f20.txt"));
        assert!(many.body.contains("- 5 more files\n"));
    }

    #[test]
    fn parse_open_pull_request_keeps_open_and_draft_only() {
        let open = r#"{"number":12,"title":"Show it","state":"OPEN","isDraft":false,"url":"https://github.com/octocat/example/pull/12"}"#;
        let row = parse_open_pull_request(open).unwrap().unwrap();
        assert_eq!(row.number, 12);
        assert_eq!(row.owner, "octocat");
        assert_eq!(row.repo, "example");
        assert!(!row.created);
        assert_eq!(row.url, "https://github.com/octocat/example/pull/12");
        let draft = r#"{"number":4,"title":"Wip","state":"OPEN","isDraft":true,"url":"https://github.com/octocat/example/pull/4"}"#;
        assert_eq!(parse_open_pull_request(draft).unwrap().unwrap().number, 4);
        let closed = r#"{"number":4,"title":"Old","state":"CLOSED","isDraft":false,"url":"https://github.com/octocat/example/pull/4"}"#;
        assert!(parse_open_pull_request(closed).unwrap().is_none());
        let merged = r#"{"number":4,"title":"Old","state":"MERGED","isDraft":false,"url":"https://github.com/octocat/example/pull/4"}"#;
        assert!(parse_open_pull_request(merged).unwrap().is_none());
        assert!(parse_open_pull_request("not json").is_err());
    }

    #[test]
    fn gh_errors_distinguish_a_missing_request_from_auth() {
        assert!(gh_has_no_pull_request(
            "no pull requests found for branch \"feature/open-pr\""
        ));
        assert!(!gh_has_no_pull_request(
            "To get started with GitHub CLI, please run: gh auth login"
        ));
        assert!(!gh_has_no_pull_request("HTTP 401: Bad credentials"));
        let created = pull_request_from_create_error(
            "a pull request for branch \"feature/open-pr\" already exists:\nhttps://github.com/octocat/example/pull/12",
            "Open pr",
        )
        .unwrap();
        assert_eq!(created.number, 12);
        assert!(!created.created);
        assert_eq!(created.title, "Open pr");
        assert!(pull_request_from_create_error(
            "HTTP 401: Bad credentials https://github.com/octocat/example/pull/12",
            "Open pr",
        )
        .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_with_endless_output_stops_at_the_cap() {
        use super::{local_tool, Duration, OUTPUT_LIMIT};
        let started = std::time::Instant::now();
        let out = local_tool(&std::env::temp_dir(), "yes", &[]).unwrap();
        assert_eq!(out.len(), OUTPUT_LIMIT);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_repository_name_may_start_with_a_dot() {
        use super::{github_pull_slug, github_repo_slug};
        assert_eq!(
            github_pull_slug("acme", ".github", 3).as_deref(),
            Some("acme/.github")
        );
        assert_eq!(
            github_repo_slug("git@github.com:acme/.github.git").as_deref(),
            Some("acme/.github")
        );
        assert!(github_pull_slug("acme", "..", 3).is_none());
        assert!(github_pull_slug("acme", ".", 3).is_none());
        assert!(github_pull_slug(".acme", "repo", 3).is_none());
    }

    #[test]
    fn parse_pull_request_url_reads_a_github_pull_link() {
        let (owner, repo, number, url) =
            parse_pull_request_url("opened https://github.com/octocat/example/pull/12/files.")
                .unwrap();
        assert_eq!(owner, "octocat");
        assert_eq!(repo, "example");
        assert_eq!(number, 12);
        assert_eq!(url, "https://github.com/octocat/example/pull/12");
        assert!(parse_pull_request_url("https://gitlab.com/octocat/example/pull/12").is_none());
        assert!(parse_pull_request_url("https://github.com/octocat/example/issues/12").is_none());
    }

    #[test]
    fn create_pull_request_args_pass_title_and_body_as_values() {
        let args = create_pull_request_args("--help", "body line");
        assert_eq!(
            args.iter().map(String::as_str).collect::<Vec<_>>(),
            vec!["pr", "create", "--title", "--help", "--body", "body line"]
        );
    }

    #[test]
    fn read_pull_request_template_reads_the_github_file() {
        let dir = temp_ws();
        fs::create_dir_all(dir.path().join(".github")).unwrap();
        fs::write(
            dir.path().join(".github/PULL_REQUEST_TEMPLATE.md"),
            "## Checklist\n- [ ] tests\n",
        )
        .unwrap();
        assert!(read_pull_request_template(dir.path()).contains("Checklist"));
    }

    #[cfg(unix)]
    #[test]
    fn read_pull_request_template_ignores_a_link_outside_the_repo() {
        let dir = temp_ws();
        let outside = temp_ws();
        fs::write(outside.path().join("note.md"), "outside the repo\n").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("note.md"),
            dir.path().join("PULL_REQUEST_TEMPLATE.md"),
        )
        .unwrap();
        assert!(read_pull_request_template(dir.path()).is_empty());
    }

    #[test]
    fn pull_request_commands_stop_without_a_github_branch() {
        let dir = temp_ws();
        init_repo(dir.path());
        let target = local(dir.path());
        assert_eq!(
            git_pull_request_draft(&target, "").unwrap_err().to_string(),
            NOT_GITHUB
        );
        assert_eq!(
            git_create_pull_request(&target, "Title", "Body")
                .unwrap_err()
                .to_string(),
            NOT_GITHUB
        );
        git(
            dir.path(),
            &[
                "remote",
                "add",
                "origin",
                "https://gitlab.com/octocat/example.git",
            ],
        );
        assert_eq!(
            git_pull_request_draft(&local(dir.path()), "")
                .unwrap_err()
                .to_string(),
            NOT_GITHUB
        );
        git(
            dir.path(),
            &[
                "remote",
                "set-url",
                "origin",
                "https://github.com/octocat/example.git",
            ],
        );
        git(dir.path(), &["checkout", "--detach"]);
        assert_eq!(
            git_pull_request_draft(&local(dir.path()), "")
                .unwrap_err()
                .to_string(),
            NEED_BRANCH
        );
        assert_eq!(
            git_create_pull_request(&local(dir.path()), "Title", "Body")
                .unwrap_err()
                .to_string(),
            NEED_BRANCH
        );
    }
}
