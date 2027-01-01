use super::*;

#[derive(Default)]
struct Fake {
    asked: Mutex<Vec<String>>,
    seen: Mutex<Vec<String>>,
    /// Acts like the desktop host, which stages whatever is there.
    commits: Mutex<Option<Vec<PathBuf>>>,
    members: Mutex<Option<Vec<(String, PathBuf)>>>,
}

impl Effects for Fake {
    fn complete(&self, call: ModelCall) -> Result<ModelReply> {
        lock(&self.asked).push(call.messages[1]["content"].as_str().unwrap().to_string());
        Ok(ModelReply { text: "```\nAdd a sidebar toggle.\n```".into(), tokens: 42 })
    }
    fn commit(&self, root: &Path, _: &str) -> Option<Result<String>> {
        lock(&self.commits).as_mut().map(|seen| {
            seen.push(root.to_path_buf());
            Ok("Committed".into())
        })
    }
    fn members(&self, _: &Path) -> Option<Vec<(String, PathBuf)>> {
        lock(&self.members).clone()
    }
    fn progress(&self, run: &MacroRun) {
        lock(&self.seen).push(run.status.clone());
    }
}

struct Bench {
    _tmp: tempfile::TempDir,
    fake: Arc<Fake>,
    job: Job,
    project: String,
}

fn bench() -> Bench {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    std::fs::create_dir_all(&root).unwrap();
    let fake = Arc::new(Fake::default());
    let job = Job { dir: tmp.path().join("data"), root: root.clone(), effects: fake.clone(), model: String::new(), effort: String::new() };
    Bench { _tmp: tmp, fake, job, project: root.to_string_lossy().into() }
}

impl Bench {
    fn make(&self, mut value: Value) -> Result<Macro> {
        value["project"] = json!(self.project);
        if value["name"].is_null() {
            value["name"] = json!("Test");
        }
        save(&self.job.dir, read(&value)?, "")
    }
    fn go(&self, m: &Macro, params: Value) -> MacroRun {
        let mut run = plan(m, bind(m, &params).unwrap(), Start::default());
        self.drive(&mut run);
        run
    }
    fn drive(&self, run: &mut MacroRun) {
        let slot = open(&self.job.dir, run).unwrap();
        drive(&self.job, run, &slot.cancel, &|| true);
    }
    fn git(&self, args: &[&str]) -> String {
        git_ok(&self.job.root, args, &AtomicBool::new(false), Duration::from_secs(30)).unwrap().trim().to_string()
    }
    fn repo(&self) {
        self.git(&["init", "-q"]);
        self.git(&["checkout", "-q", "-b", "main"]);
        for (k, v) in [("user.name", "T"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
            self.git(&["config", k, v]);
        }
    }
    fn write(&self, path: &str, text: &str) {
        let file = self.job.root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }
    fn text(&self, path: &str) -> String {
        std::fs::read_to_string(self.job.root.join(path)).unwrap()
    }
}

fn vars(pairs: &[(&str, &str)]) -> Vars {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[test]
fn definitions_are_validated_and_versioned() {
    let b = bench();
    let step = json!({ "type": "shell", "command": "echo hi" });
    let m = b.make(json!({ "params": [{ "name": "on", "type": "boolean", "default": true }, { "name": "env", "type": "choice", "choices": ["a", "b"] }, { "name": "v" }], "steps": [step] })).unwrap();
    assert_eq!((m.revision, m.ask_first, m.steps[0].timeout), (1, false, 600));
    assert!(bind(&m, &json!({})).is_err());
    assert!(bind(&m, &json!({ "v": "1", "env": "c" })).is_err());
    assert!(bind(&m, &json!({ "v": "1", "nope": 1 })).is_err());
    assert_eq!(bind(&m, &json!({ "v": "1" })).unwrap(), vars(&[("on", "true"), ("env", "a"), ("v", "1")]));
    assert!(b.make(json!({ "name": "test", "steps": [step] })).is_err());
    assert_eq!(find(&b.job.dir, &format!("{}/", b.project), "TEST").unwrap().id, m.id);
    let next = save(&b.job.dir, m.clone(), "someone").unwrap();
    assert_eq!((next.revision, next.created_by.as_str()), (2, ""));
    assert!(save(&b.job.dir, m, "").is_err());

    for bad in [
        json!({ "type": "loop" }),
        json!({ "type": "shell", "command": "echo", "retries": 2 }),
        json!({ "type": "commit", "message": "x", "safe_to_repeat": true }),
        json!({ "type": "shell", "command": "sed -i s/a/b/ file.txt" }),
        json!({ "type": "edit", "edits": [{ "path": "../x", "find": "a", "replace": "b" }] }),
        json!({ "type": "edit", "edits": [{ "path": ".git/config", "find": "a", "replace": "b" }] }),
        json!({ "type": "script", "path": "/bin/sh" }),
        json!({ "type": "ai", "prompt": "x" }),
        json!({ "type": "ai", "prompt": "x", "output": "o", "input_command": "rm -rf ." }),
        json!({ "type": "ai", "prompt": "x", "output": "o", "input_command": "git diff; touch x" }),
        json!({ "type": "ai", "prompt": "x", "output": "o", "input_command": "git diff --output=x" }),
        json!({ "type": "shell", "command": "echo", "skip_if": "empty", "skip_var": "later" }),
    ] {
        assert!(b.make(json!({ "name": "bad", "steps": [bad.clone()] })).is_err(), "{bad}");
    }
}

#[test]
fn placeholders_become_environment_references() {
    let known = |n: &str| n == "v";
    assert_eq!(posix_command("echo {v} \"a {v}\" 'b {v}' ${v} {w}", &known).unwrap(), "echo \"${MACRO_V}\" \"a ${MACRO_V}\" 'b '\"${MACRO_V}\"'' ${v} {w}");
    assert_eq!(posix_command("echo \"$(echo {v})\"", &known).unwrap(), "echo \"$(echo \"${MACRO_V}\")\"");
    assert!(posix_command("eval {v}", &known).is_err());
    assert!(posix_command("cat <<EOF\n{v}\nEOF", &known).is_err());
    assert_eq!(posix_command("awk '{print}'", &known).unwrap(), "awk '{print}'");
    assert_eq!(cmd_command("echo {v} \"{v}\"", &vars(&[("v", "1.2.3")])).unwrap(), "echo %MACRO_V% \"%MACRO_V%\"");
    assert!(cmd_command("echo {v}", &vars(&[("v", "a & del x")])).is_err());
    assert_eq!(fill("{v} {w} {v}", &vars(&[("v", "{w}")])), "{w} {w} {w}");
}

#[cfg(unix)]
#[test]
fn hostile_values_stay_data() {
    let b = bench();
    b.write("show.sh", "printf '%s' \"$1\"");
    let m = b.make(json!({ "params": [{ "name": "v" }], "steps": [
        { "type": "shell", "command": "printf '%s' {v}", "output": "a" },
        { "type": "shell", "command": "printf '%s' '{v}'", "output": "b" },
        { "type": "script", "script": "printf '%s' \"{v}\"", "output": "c" },
        { "type": "script", "path": "show.sh", "args": ["{v}"], "output": "d" },
    ] })).unwrap();
    let evil = "x'; touch pwned; echo \"$(touch pwned)\" `touch pwned`";
    let run = b.go(&m, json!({ "v": evil }));
    assert_eq!(run.status, DONE, "{}", run.error);
    for k in ["a", "b", "c", "d"] {
        assert_eq!(run.vars[k], evil);
    }
    assert!(!b.job.root.join("pwned").exists());
}

#[test]
fn edits_apply_together_and_stay_inside() {
    let b = bench();
    b.write("a.txt", "one");
    b.write("b.txt", "two");
    let m = b.make(json!({ "steps": [{ "type": "edit", "edits": [{ "path": "a.txt", "find": "one", "replace": "1" }, { "path": "b.txt", "find": "three", "replace": "3" }] }] })).unwrap();
    let run = b.go(&m, json!({}));
    assert_eq!(run.status, FAILED);
    assert!(run.error.contains("b.txt"));
    assert_eq!(b.text("a.txt"), "one");
    #[cfg(unix)]
    {
        let outside = b._tmp.path().join("out.txt");
        std::fs::write(&outside, "one").unwrap();
        std::os::unix::fs::symlink(&outside, b.job.root.join("link")).unwrap();
        let e = Edit { path: "link".into(), find: "one".into(), replace: "x".into(), replace_all: false };
        assert!(edit(&Place { root: b.job.root.clone(), members: None }, &[e], &Vars::new()).is_err());
    }
}

#[cfg(unix)]
#[test]
fn the_release_flow_runs_end_to_end() {
    let b = bench();
    b.repo();
    let remote = b._tmp.path().join("remote.git");
    b.git(&["init", "-q", "--bare", remote.to_str().unwrap()]);
    b.git(&["remote", "add", "origin", remote.to_str().unwrap()]);
    let files = ["package.json", "package-lock.json", "src-tauri/Cargo.toml", "src-tauri/tauri.conf.json", "Cargo.lock", "a/Cargo.toml", "b.json", "c.json", "src-tauri/service/Cargo.toml"];
    for f in files {
        b.write(f, "version = \"1.0.0\"\n");
    }
    b.git(&["add", "-A"]);
    b.git(&["commit", "-q", "-m", "init"]);
    let counter = b._tmp.path().join("polls");
    let edits: Vec<Value> = files.iter().enumerate().map(|(i, f)| json!({ "path": f, "find": if i == 8 { "version = \"{old_server}\"" } else { "version = \"{old}\"" }, "replace": if i == 8 { "version = \"{server}\"" } else { "version = \"{desktop}\"" } })).collect();
    let m = b.make(json!({ "name": "Release", "params": [{ "name": "desktop" }, { "name": "server" }], "steps": [
        { "type": "shell", "title": "Check branch", "command": "test \"$(git branch --show-current)\" = main" },
        { "type": "shell", "title": "Run tests", "command": "true" },
        { "type": "ai", "title": "Write message", "prompt": "One sentence.", "input_command": "git diff", "output": "message", "skip_if": "clean" },
        { "type": "commit", "title": "Commit work", "message": "{message}", "skip_if": "clean" },
        { "type": "shell", "title": "Read version", "command": "sed 's/.*\"\\(.*\\)\"/\\1/' c.json", "output": "old" },
        { "type": "shell", "title": "Read server version", "command": "sed 's/.*\"\\(.*\\)\"/\\1/' src-tauri/service/Cargo.toml", "output": "old_server" },
        { "type": "edit", "title": "Bump versions", "edits": edits },
        { "type": "commit", "title": "Commit release", "message": "Release {desktop} and twanagent-server {server}." },
        { "type": "shell", "title": "Push", "command": "git push origin main" },
        // Stands in for `gh run list`: the workflow shows up on the third look.
        { "type": "shell", "title": "Confirm workflow", "command": format!("echo x >> '{0}'; test $(wc -l < '{0}') -ge 3", counter.display()), "safe_to_repeat": true, "retries": 5, "retry_delay": 1 },
    ] })).unwrap();
    assert_eq!(permissions(&m), ["Shell", "Model call", "Commits", "Edits", "Push"]);

    b.write("package.json", "version = \"1.0.0\"\n# changed\n");
    let run = b.go(&m, json!({ "desktop": "1.1.0", "server": "2.0.0" }));
    assert_eq!(run.status, DONE, "{:?}", run.steps);
    assert_eq!(run.tokens, 42);
    assert!(lock(&b.fake.asked)[0].contains("+# changed"));
    assert_eq!(b.git(&["log", "--format=%s", "-2"]), "Release 1.1.0 and twanagent-server 2.0.0.\nAdd a sidebar toggle.");
    assert_eq!(b.git(&["rev-parse", "HEAD"]), b.git(&["--git-dir", remote.to_str().unwrap(), "rev-parse", "main"]));
    assert!(b.text("c.json").contains("1.1.0") && b.text(files[8]).contains("2.0.0"));
    assert_eq!(run.steps[9].attempts, 3);

    let again = b.go(&m, json!({ "desktop": "1.2.0", "server": "2.1.0" }));
    assert_eq!(again.status, DONE, "{:?}", again.steps);
    assert_eq!((again.steps[2].status.as_str(), again.steps[3].status.as_str()), (SKIPPED, SKIPPED));
    assert_eq!(again.tokens, 0);
}

#[cfg(unix)]
#[test]
fn a_failed_run_resumes_at_the_failed_step() {
    let b = bench();
    let log = b._tmp.path().join("log");
    let m = b.make(json!({ "params": [{ "name": "skip", "type": "bool", "default": "true" }], "steps": [
        { "type": "shell", "command": format!("echo 1 >> '{}'; echo kept", log.display()), "output": "v" },
        { "type": "shell", "command": "exit 9", "skip_if": "true", "skip_var": "skip" },
        { "type": "shell", "command": "echo broken >&2; exit 3" },
        { "type": "shell", "command": "echo {v}", "output": "w" },
    ] })).unwrap();
    let run = b.go(&m, json!({}));
    assert_eq!(run.status, FAILED);
    assert_eq!(run.steps[2].output, "broken");
    assert_eq!(run.steps[3].status, PENDING);
    let mut fixed = m.clone();
    fixed.steps[2].command = "true".into();
    save(&b.job.dir, fixed, "").unwrap();
    let mut next = resume(&b.job.dir, &run, Start::default()).unwrap();
    b.drive(&mut next);
    assert_eq!(next.status, DONE);
    assert_eq!(next.vars["w"], "kept");
    assert_eq!(std::fs::read_to_string(log).unwrap(), "1\n");
}

#[test]
fn resume_follows_the_current_macro_or_refuses() {
    let b = bench();
    let dir = &b.job.dir;
    let m = b.make(json!({ "params": [{ "name": "v", "default": "1" }], "steps": [
        { "type": "shell", "title": "One", "command": "echo one" },
        { "type": "shell", "title": "Two", "command": "exit 1" },
        { "type": "shell", "title": "Three", "command": "echo three" },
    ] })).unwrap();
    let run = b.go(&m, json!({}));
    assert_eq!(run.status, FAILED);
    let again = || resume(dir, &run, Start::default());
    let change = |f: &dyn Fn(&mut Macro)| {
        let mut next = Macro { revision: 0, ask_first: true, ..m.clone() };
        f(&mut next);
        save(dir, next, "").unwrap();
    };
    change(&|_| {});
    assert!(again().unwrap().spec.ask_first);
    change(&|n| n.steps.truncate(1));
    assert!(again().unwrap_err().to_string().contains("remaining steps were removed"));
    change(&|n| n.steps[0].command = "echo other".into());
    assert!(again().unwrap_err().to_string().contains("step 1 (One)"));
    change(&|n| n.params.clear());
    assert!(again().unwrap_err().to_string().contains("parameters changed"));
    db::remove_macro(dir, &m.id).unwrap();
    assert!(again().unwrap_err().to_string().contains("deleted"));
}

#[test]
fn commits_refuse_conflicts_before_staging() {
    let b = bench();
    b.repo();
    *lock(&b.fake.commits) = Some(Vec::new());
    let commit = |text: &str| {
        b.write("a.txt", text);
        b.git(&["add", "-A"]);
        b.git(&["commit", "-q", "-m", text]);
    };
    commit("base");
    b.git(&["checkout", "-q", "-b", "side"]);
    commit("side");
    b.git(&["checkout", "-q", "main"]);
    commit("main");
    let m = b.make(json!({ "steps": [{ "type": "commit", "message": "x" }] })).unwrap();
    let attempt = |args: &[&str]| assert!(!git(&b.job.root, args, &AtomicBool::new(false), Duration::from_secs(30)).unwrap().ok());

    attempt(&["merge", "side"]);
    assert!(b.go(&m, json!({})).error.contains("resolve conflicts"));
    assert!(b.git(&["status", "--porcelain"]).starts_with("UU"));
    b.git(&["add", "a.txt"]);
    assert!(b.go(&m, json!({})).error.contains("a merge is in progress"));
    b.git(&["merge", "--abort"]);

    attempt(&["rebase", "side"]);
    b.git(&["add", "a.txt"]);
    assert!(b.go(&m, json!({})).error.contains("a rebase is in progress"));
    b.git(&["rebase", "--abort"]);
    assert!(lock(&b.fake.commits).as_ref().unwrap().is_empty());

    b.write("a.txt", "fine");
    assert_eq!(b.go(&m, json!({})).status, DONE);
    assert_eq!(lock(&b.fake.commits).as_ref().unwrap().len(), 1);
}

#[test]
fn input_values_cannot_add_options() {
    let with = |command: &str, v: &str| resolve_input(command, &vars(&[("v", v)]));
    for (command, v) in [
        ("git log {v}", "--output=x"),
        ("git grep {v}", "-Otouch"),
        ("rg {v}", "--pre=sh"),
        ("find . {v}", "-delete"),
        ("git log {v}", "--stat"),
        ("git log -{v}", "-output=x"),
        ("git log --out{v}", "put=x"),
        ("git tag -l {v}", "-d"),
        ("cat a | sort {v}", "-o x"),
        ("date {v}", "0101"),
        ("git log -{v}x", "p"),
    ] {
        assert!(with(command, v).is_err(), "{command} {v}");
    }
    assert_eq!(with("git log {v} --author={v}", "main").unwrap()[0], ["git", "log", "main", "--author=main"]);
    assert!(with("git log -n{v}", "5").is_ok());
    assert!(with("git log --grep={v}", "-x").is_ok());
    assert!(check_input("git log # x").is_err());
    assert!(check_input("git tag -l --del x").is_err());

    let b = bench();
    b.repo();
    let m = b.make(json!({ "params": [{ "name": "v" }], "steps": [{ "type": "ai", "prompt": "x", "input_command": "git log {v}", "output": "o" }] })).unwrap();
    let run = b.go(&m, json!({ "v": "--output=pwned" }));
    assert_eq!(run.status, FAILED);
    assert!(!b.job.root.join("pwned").exists());
    #[cfg(unix)]
    {
        b.write("--output=y", "");
        let m = b.make(json!({ "name": "Echo", "params": [{ "name": "v" }], "steps": [{ "type": "ai", "prompt": "x", "input_command": "echo {v} * | cat", "output": "o" }] })).unwrap();
        assert_eq!(b.go(&m, json!({ "v": "it's $HOME" })).status, DONE);
        assert!(lock(&b.fake.asked)[0].contains("it's $HOME *"));
    }
}

#[test]
fn placeholders_stay_out_of_nested_code() {
    let known = |n: &str| n == "v";
    for bad in [
        "bash -c 'deploy {v}'",
        "sh -ec \"deploy {v}\"",
        "/bin/zsh -c {v}",
        "python3 -c 'print(\"{v}\")'",
        "python3.12 -c 'x={v}'",
        "node -e 'f({v})'",
        "perl -ne 'print if /{v}/' f",
        "awk '/{v}/' f",
        "awk -F: '{print \"{v}\"}' f",
        "ssh host \"cmd {v}\"",
        "timeout 5 sudo -u me bash -c 'x {v}'",
        "docker exec box sh -c 'x {v}'",
        "find . -exec sh -c 'x {v}' \\;",
        "echo \"$(bash -c 'x {v}')\"",
        "x={v}; bash -c \"run $x\"",
        "echo {v} | sh",
        "echo {v} | xargs -I{} sh -c 'x {}'",
        "bash -c \"$(echo {v})\"",
        "{v} --now",
        "git -c core.pager={v} log",
        "git rebase --exec {v} main",
        "sqlite3 db \"select {v}\"",
        "if true; then bash -c '{v}'; fi",
        "[[ {v} -eq 1 ]]",
    ] {
        assert!(posix_command(bad, &known).is_err(), "{bad}");
    }
    for good in [
        "bash -c 'deploy \"$1\"' _ {v}",
        "bash deploy.sh {v}",
        "python3 -c 'import sys; print(sys.argv[1])' {v}",
        "python3 tool.py {v}",
        "awk -v x={v} '$1 == x' f",
        "awk '{print $1}' {v}",
        "git log --grep={v} main",
        "git tag {v} && git push origin {v}",
        "echo ssh {v}",
        "npm run watch -- {v}",
        "echo {v} | python3 -c 'import sys; print(sys.stdin.read())'",
        "test \"$(cat {v})\" = main 2>&1",
        "gh release create {v} --notes {v}",
    ] {
        assert!(posix_command(good, &known).is_ok(), "{good}");
    }
    assert!(posix_text("sed -n '/{v}/p' f", &vars(&[("v", "1.2.3")]), false).is_ok());
    assert!(posix_text("sed -n '/{v}/p' f", &vars(&[("v", "x/;e id")]), false).is_err());
    assert!(nested::check("bash -c \"run $1\"", &known, true).is_err());
    assert!(nested::check("bash -c 'run \"$1\"' _ \"$1\"", &known, true).is_ok());
}

#[test]
fn powershell_bodies_propagate_failures() {
    for part in ["$ErrorActionPreference = 'Stop'", "& $body @args", "exit $global:LASTEXITCODE", "exit 1"] {
        assert!(POWERSHELL_RUNNER.contains(part), "{part}");
    }
    if std::process::Command::new(runner("powershell").0).arg("-Version").output().is_err() {
        return;
    }
    let b = bench();
    let fail = if cfg!(windows) { "cmd /c exit 3" } else { "sh -c 'exit 3'" };
    let run = |name: &str, body: String| b.go(&b.make(json!({ "name": name, "steps": [{ "type": "script", "interpreter": "powershell", "script": body, "args": ["hi"], "output": "o" }] })).unwrap(), json!({}));
    assert_eq!(run("a", format!("{fail}\nWrite-Output after")).status, FAILED);
    assert_eq!(run("b", "Get-Item ./missing-file\nWrite-Output after".into()).status, FAILED);
    assert_eq!(run("c", "param($x)\nWrite-Output $x".into()).vars["o"], "hi");
}

#[cfg(unix)]
#[test]
fn steps_work_in_project_groups() {
    let b = bench();
    let at = |root: &Path, args: &[&str]| git_ok(root, args, &AtomicBool::new(false), Duration::from_secs(30)).unwrap().trim().to_string();
    let mut members = Vec::new();
    for alias in ["web", "api", "notes"] {
        let root = b._tmp.path().join(alias);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("v.txt"), "1.0\n").unwrap();
        std::fs::write(root.join("show.sh"), format!("echo {alias}")).unwrap();
        std::os::unix::fs::symlink(&root, b.job.root.join(alias)).unwrap();
        if alias != "notes" {
            at(&root, &["init", "-q"]);
            for (k, v) in [("user.name", "T"), ("user.email", "t@example.com"), ("commit.gpgsign", "false")] {
                at(&root, &["config", k, v]);
            }
            at(&root, &["add", "-A"]);
            at(&root, &["commit", "-q", "-m", "init"]);
        }
        members.push((alias.to_string(), root));
    }
    let (web, api) = (members[0].1.clone(), members[1].1.clone());
    let m = b.make(json!({ "steps": [
        { "type": "commit", "message": "never", "skip_if": "clean" },
        { "type": "script", "path": "API/show.sh", "output": "shown" },
        { "type": "edit", "edits": [{ "path": "web/v.txt", "find": "1.0", "replace": "1.1" }] },
        { "type": "ai", "prompt": "x", "input_command": "git diff", "output": "msg", "skip_if": "clean" },
        { "type": "commit", "message": "{msg}", "skip_if": "clean" },
        { "type": "edit", "repo": "api", "edits": [{ "path": "v.txt", "find": "1.0", "replace": "2.0" }] },
        { "type": "shell", "repo": "web", "command": "exit 1", "skip_if": "clean" },
        { "type": "shell", "repo": "api", "command": "cat v.txt", "output": "inside" },
        { "type": "commit", "repo": "api", "message": "api only" },
    ] })).unwrap();
    assert!(b.go(&m, json!({})).status == FAILED, "not a group yet");
    *lock(&b.fake.members) = Some(members);

    let run = b.go(&m, json!({}));
    assert_eq!(run.status, DONE, "{:?}", run.steps);
    assert_eq!((run.steps[0].status.as_str(), run.steps[6].status.as_str()), (SKIPPED, SKIPPED));
    assert_eq!((run.vars["shown"].as_str(), run.vars["inside"].as_str()), ("api", "2.0"));
    assert!(lock(&b.fake.asked)[0].contains("[web]") && !lock(&b.fake.asked)[0].contains("[api]"));
    assert_eq!(at(&web, &["log", "-1", "--format=%s"]), "Add a sidebar toggle.");
    assert_eq!(at(&api, &["log", "-1", "--format=%s"]), "api only");

    std::fs::write(web.join("v.txt"), "x").unwrap();
    std::fs::write(api.join("v.txt"), "y").unwrap();
    let both = b.make(json!({ "name": "Both", "steps": [{ "type": "commit", "message": "x" }] })).unwrap();
    assert!(b.go(&both, json!({})).error.contains("web, api"));
    let stray = b.make(json!({ "name": "Stray", "steps": [{ "type": "edit", "edits": [{ "path": "other/v.txt", "find": "x", "replace": "y" }] }] })).unwrap();
    assert!(b.go(&stray, json!({})).error.contains("isn't a project in this group"));
}

#[test]
fn one_run_per_project_with_stop_and_recovery() {
    let b = bench();
    let slow = if cfg!(windows) { "ping -n 30 127.0.0.1" } else { "sleep 30" };
    let m = b.make(json!({ "steps": [{ "type": "shell", "command": slow, "timeout": 1 }] })).unwrap();
    assert!(b.go(&m, json!({})).error.contains("Timed out"));

    let mut run = plan(&m, Vars::new(), Start { captain_id: "macro-stop-cap".into(), wake: true, ..Start::default() });
    let slot = open(&b.job.dir, &run).unwrap();
    assert!(open(&b.job.dir, &plan(&m, Vars::new(), Start::default())).is_err());
    assert!(db::remove_macro(&b.job.dir, &m.id).is_err());
    assert!(active_for("macro-stop-cap").is_some());
    let (dir, id) = (b.job.dir.clone(), run.id.clone());
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        stop(&dir, &id).unwrap();
    });
    drive(&b.job, &mut run, &slot.cancel, &|| true);
    assert_eq!(run.status, STOPPED);
    drop(slot);
    assert!(active_for("macro-stop-cap").is_none());

    let mut waiting = plan(&m, Vars::new(), Start { wait: true, ..Start::default() });
    let slot = open(&b.job.dir, &waiting).unwrap();
    drive(&b.job, &mut waiting, &slot.cancel, &|| false);
    assert_eq!(waiting.status, DECLINED);
    drop(slot);

    let lost = plan(&m, Vars::new(), Start::default());
    db::open_macro_run(&b.job.dir, &lost).unwrap();
    assert_eq!(recover(&b.job.dir).len(), 1);
    assert_eq!(db::macro_run(&b.job.dir, &lost.id).unwrap().unwrap().status, INTERRUPTED);

    for _ in 0..25 {
        let mut r = plan(&m, Vars::new(), Start::default());
        db::open_macro_run(&b.job.dir, &r).unwrap();
        r.status = DONE.into();
        db::put_macro_run(&b.job.dir, &r).unwrap();
    }
    assert_eq!(db::macro_runs(&b.job.dir, &b.project, "", 100).unwrap().len() as i64, db::KEEP_MACRO_RUNS);
}

#[test]
fn proposals_save_nothing_until_accepted() {
    let b = bench();
    let draft = read(&json!({ "name": "P", "project": b.project, "steps": "[{\"type\":\"commit\",\"message\":\"x\"}]" })).unwrap();
    let p = propose(&b.job.dir, "cap", draft, "often").unwrap();
    assert!(db::macros(&b.job.dir, "").unwrap().is_empty());
    let saved = accept(&b.job.dir, &p.id, None).unwrap();
    assert_eq!(saved.created_by, "cap");
    assert!(accept(&b.job.dir, &p.id, None).is_err());
    let change = propose(&b.job.dir, "cap", Macro { name: "Q".into(), ..saved }, "").unwrap();
    dismiss(&b.job.dir, &change.id).unwrap();
    assert_eq!(db::macros(&b.job.dir, "").unwrap()[0].name, "P");
}
