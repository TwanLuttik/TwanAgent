use super::*;
use serde_json::json;

fn put(root: &Path, rel: &str, body: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, body).unwrap();
}

struct Bench {
    _dir: tempfile::TempDir,
    top: PathBuf,
    project: PathBuf,
    data: PathBuf,
}

fn bench() -> Bench {
    let dir = tempfile::tempdir().unwrap();
    let top = dir.path().to_path_buf();
    let (project, data) = (top.join("app"), top.join("data"));
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    Bench { _dir: dir, top, project, data }
}

impl Bench {
    fn cleaner(&self) -> Cleaner {
        Grounds::teach(Cleaner::new(&self.project.to_string_lossy()), &self.project, &[])
    }
    fn shelf(&self, captain: &str) -> Shelf {
        let g = Grounds::new(&self.project, &self.data, &self.data.join("store"), None);
        Shelf::new(Arc::new(g), &self.cleaner(), captain, "", vec![captain.into(), format!("{captain}-m")])
    }
    fn said(&self, text: &str) -> Message {
        Message { role: "captain".into(), text: self.cleaner().text(text), feed: Some(json!({"kind":"captain"})), ..Default::default() }
    }
    fn listed(&self, text: &str) -> Vec<Doc> {
        let mut m = [self.said(text)];
        self.shelf("cap").fill(&mut m, &HashSet::new());
        m[0].docs.clone()
    }
}

fn refs(text: &str) -> Vec<(String, Form)> {
    doc_refs::scan(text).into_iter().filter(|r| doc_refs::read(r).is_some()).map(|r| (r.text, r.form)).collect()
}

fn texts(text: &str) -> Vec<String> {
    refs(text).into_iter().map(|r| r.0).collect()
}

#[test]
fn references_keep_their_exact_text() {
    use Form::*;
    let got = refs("See ` docs/a.md:12 `, ``b.MD#L3-L9`` and [the c.md guide](c.md#intro \"Title\") or [d](<my d.markdown?x=1>).");
    let want = [("docs/a.md:12", Code), ("b.MD#L3-L9", Code), ("c.md#intro", Link), ("my d.markdown?x=1", Link)];
    assert_eq!(got, want.map(|(t, f)| (t.to_string(), f)));
    assert_eq!(texts("Read (README.md), **docs/x.md**, _y.md_ and \"z.md:4\". Then ./w.md."), ["README.md", "docs/x.md", "y.md", "z.md:4", "./w.md"]);
    assert_eq!(texts("[ref]: docs/r.md\n\nfile:///srv/app/f.md"), ["docs/r.md", "file:///srv/app/f.md"]);
    assert_eq!(texts("scratch://n.md and $SCRATCH/o.md"), ["scratch://n.md", "$SCRATCH/o.md"]);
}

#[test]
fn code_blocks_web_links_and_globs_are_skipped() {
    for t in [
        "```\na.md `b.md`\n```",
        "~~~md\na.md\n~~~\n",
        "- item\n  ```sh\n  cat a.md",
        "https://example.com/a.md and [a.md](https://example.com/a.md) and `http://x.dev/a.md`",
        "![shot](a.md)",
        "docs/*.md `docs/*.md` **/*.md *.md {a,b}.md `docs/{a,b}.md` <name>.md",
        "a.mdx a.md.bak a.md5 notes.md/x .md",
        "mailto:a.md vscode://file/a.md",
    ] {
        let got = texts(t);
        assert!(got.is_empty(), "{t:?} gave {got:?}");
    }
    assert_eq!(texts("```\nx.md\n```\nafter.md"), ["after.md"]);
}

#[test]
fn paths_resolve_inside_the_project() {
    let b = bench();
    put(&b.project, "docs/Guide.md", "# Guide");
    let root = b.project.to_string_lossy().replace('\\', "/");
    let real = slash_path(&b.project.canonicalize().unwrap());
    let url = if root.starts_with('/') { format!("file://{root}/docs/Guide.md") } else { format!("file:///{root}/docs/Guide.md") };
    let docs = b.listed(&format!("`{root}/docs/Guide.md` [g]({url}#top) {real}/docs/Guide.md:7 ./docs/Guide.md missing.md"));
    let got: Vec<&str> = docs.iter().map(|d| d.reference.as_str()).collect();
    assert_eq!(got, ["docs/Guide.md", "docs/Guide.md#top", "docs/Guide.md:7", "./docs/Guide.md"]);
    assert!(docs.iter().all(|d| d.id == docs[0].id && d.path == "docs/Guide.md" && d.name == "Guide.md" && d.member_id.is_empty()));
    assert!(!serde_json::to_string(&docs).unwrap().contains(&root));

    for i in 0..50 {
        put(&b.project, &format!("n{i}.md"), "x");
    }
    let many: Vec<String> = (0..50).map(|i| format!("n{i}.md")).collect();
    assert_eq!(b.listed(&many.join(" ")).len(), MOST);
}

#[test]
fn nothing_outside_or_private_is_listed() {
    let b = bench();
    put(&b.top, "outside.md", "no");
    put(&b.project, ".git/notes.md", "no");
    put(&b.project, ".twanagent/notes.md", "no");
    put(&b.project, ".env", "SECRET=1");
    put(&b.data, "memory.md", "no");
    std::fs::create_dir_all(b.project.join("dir.md")).unwrap();
    let outside = slash_path(&b.top.join("outside.md"));
    let root = slash_path(&b.project);
    let text = format!("../outside.md `docs/../../outside.md` [o](%2e%2e/outside.md) {outside} `{root}/../outside.md` .git/notes.md .GIT/notes.md .twanagent/notes.md dir.md {} [x](/outside.md)", slash_path(&b.data.join("memory.md")));
    assert!(b.listed(&text).is_empty(), "{:?}", b.listed(&text));
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(b.project.join(".env"), b.project.join("env.md")).unwrap();
        symlink(b.top.join("outside.md"), b.project.join("out.md")).unwrap();
        symlink(&b.top, b.project.join("up")).unwrap();
        symlink(b.project.join(".git/notes.md"), b.project.join("git.md")).unwrap();
        assert!(b.listed("env.md out.md up/outside.md git.md").is_empty());
    }
    // App data inside a project stays closed, and so does a project that is app data.
    let g = Arc::new(Grounds::new(&b.top, &b.data, &b.data.join("store"), None));
    let mut shelf = Shelf::new(g, &Cleaner::default(), "cap", "", vec!["cap".into()]);
    let mut m = [Message { role: "captain".into(), text: "data/memory.md outside.md".into(), ..Default::default() }];
    shelf.fill(&mut m, &HashSet::new());
    assert_eq!(m[0].docs.len(), 1);
    assert!(Grounds::new(&b.data, &b.data, &b.data, None).roots.is_empty());
    put(&b.data, "worktrees/app-1/fix/a.md", "ok");
    assert_eq!(Grounds::new(&b.data.join("worktrees/app-1/fix"), &b.data, &b.data.join("store"), None).roots.len(), 1);
}

#[test]
fn user_text_grants_nothing() {
    let b = bench();
    for n in ["u", "q", "r", "t", "n", "ok", "task", "steer", "w", "f"] {
        put(&b.project, &format!("{n}.md"), "x");
    }
    let msg = |role: &str, text: &str, feed: Value| Message { role: role.into(), text: text.into(), feed: Some(feed), ..Default::default() };
    let mut m = vec![
        msg("user", "u.md", json!({"kind":"user","quote":{"who":"Cap","text":"q.md"}})),
        msg("system", "u.md", json!({"kind":"captain","failed":true,"retry":"r.md"})),
        msg("system", "u.md", json!({"kind":"note","detail":"r.md"})),
        msg("member", "u.md", json!({"kind":"team","runs":[
            {"key":"r1","id":"a","task":"t.md","by_user":true,"notes":[{"from":"","text":"n.md"},{"from":"Cap","text":"steer.md"}],"report":"ok.md","outcome":"done"},
            {"key":"r2","id":"b","task":"t.md","report":"u.md","outcome":"failed"},
            {"key":"r3","id":"c","task":"task.md","work":{"paths":["w.md"]},"cards":[{"kind":"findings","title":"F","data":{"findings":[{"title":"x","path":"f.md:3"}]}}]}]})),
        Message { role: "user".into(), text: "u.md".into(), ..Default::default() },
        Message { role: "captain".into(), text: "none".into(), suggestions: vec!["u.md".into()], ..Default::default() },
    ];
    let mut shelf = b.shelf("cap");
    shelf.fill(&mut m, &HashSet::from(["r2".to_string()]));
    let got: Vec<&str> = m.iter().flat_map(|m| &m.docs).map(|d| d.reference.as_str()).collect();
    assert_eq!(got, ["w.md", "f.md:3", "ok.md", "steer.md", "task.md"]);
    let other = b.listed("u.md").remove(0).id;
    assert_eq!(shelf.open(&other).unwrap_err().code, "not_found");
    assert_eq!(shelf.open("u.md").unwrap_err().code, "not_found");
}

#[test]
fn documents_are_scrubbed_cut_and_link_only_known_files() {
    let b = bench();
    let root = slash_path(&b.project);
    put(&b.project, "docs/a.md", &format!("# A\n[b](sub/b.md#x) [c](c.md) [top](../top.md)\nAPI_KEY=hunter2hunter2 in {root}/src and /Users/someone/x\n"));
    put(&b.project, "docs/sub/b.md", "b");
    put(&b.project, "docs/c.md", "c");
    put(&b.project, "top.md", "top");
    put(&b.project, "big.md", &"line of text é\n".repeat(30_000));
    put(&b.project, "wide.md", &"é".repeat(200_000));
    std::fs::write(b.project.join("bin.md"), [0xff, 0x00, 0xfe]).unwrap();
    let mut shelf = b.shelf("cap");
    let mut m = [b.said("docs/a.md docs/sub/b.md top.md big.md wide.md bin.md")];
    shelf.fill(&mut m, &HashSet::new());
    let id = |i: usize| m[0].docs[i].id.clone();
    let a = shelf.open(&id(0)).unwrap();
    assert!(!a.text.contains("hunter2") && !a.text.contains(&root) && !a.text.contains("someone"), "{}", a.text);
    assert_eq!(a.docs.iter().map(|d| (d.reference.as_str(), d.id.clone())).collect::<Vec<_>>(), [("sub/b.md#x", id(1)), ("../top.md", id(2))]);
    assert!(a.modified_at.is_some() && !a.truncated);
    let wire = serde_json::to_value(&a).unwrap();
    assert!(wire.get("truncated").is_none());

    let big = shelf.open(&id(3)).unwrap();
    assert!(big.truncated && big.text.len() <= MAX_TEXT && big.text.ends_with('\n') && big.bytes > MAX_TEXT as u64);
    let wide = shelf.open(&id(4)).unwrap();
    assert!(wide.truncated && wide.text.len() <= MAX_TEXT);
    assert_eq!(shelf.open(&id(5)).unwrap_err().code, "unavailable");

    // Swapped for a link after it was listed.
    #[cfg(unix)]
    {
        put(&b.top, "secret.md", "no");
        std::fs::remove_file(b.project.join("top.md")).unwrap();
        std::os::unix::fs::symlink(b.top.join("secret.md"), b.project.join("top.md")).unwrap();
        assert_eq!(shelf.open(&id(2)).unwrap_err().code, "not_found");
    }
}

#[test]
fn scratch_files_attachments_and_short_names() {
    let b = bench();
    let cap = crate::mobile::crypto::random_id("doc");
    let mine = crate::tool_paths::ensure_scratch(&cap).unwrap();
    let theirs = crate::tool_paths::ensure_scratch(&format!("{cap}-m")).unwrap();
    let other = crate::tool_paths::ensure_scratch(&format!("{cap}-x")).unwrap();
    put(&mine, "n.md", "mine");
    put(&theirs, "t.md", "theirs");
    put(&other, "o.md", "other");
    put(&b.data, &format!("attachments/{cap}/1.md"), "# attached");
    put(&b.data, "attachments/stranger/2.md", "no");
    put(&b.data, &format!("attachments/{cap}/3.txt"), "no");
    put(&b.project, "docs/deep/plan.md", "plan");
    let att = |f: &str| b.data.join("attachments").join(f).to_string_lossy().into_owned();
    let row = json!({"role":"user","content":"see","images":[
        {"id":"1","name":"Spec.md","path":att(&format!("{cap}/1.md")),"kind":"file"},
        {"id":"2","name":"Other.md","path":att("stranger/2.md"),"kind":"file"},
        {"id":"3","name":"Fake.md","path":att(&format!("{cap}/3.txt")),"kind":"file"}]});
    let mut shelf = b.shelf(&cap);
    shelf.attach(std::slice::from_ref(&row));
    shelf.touch(&["docs/deep/plan.md".into()]);
    let text = format!("scratch://n.md `{}/t.md` `{}/o.md` plan.md Spec.md", theirs.display(), other.display());
    let mut m = [Message { role: "user".into(), images: images::list(&b.cleaner(), &row, "", true), feed: Some(json!({"kind":"user"})), ..Default::default() }, b.said(&text)];
    shelf.fill(&mut m, &HashSet::new());
    let ids: Vec<String> = m[0].images.iter().map(|i| i.doc_id.clone()).collect();
    assert!(!ids[0].is_empty() && ids[1].is_empty() && ids[2].is_empty());
    let got: Vec<(&str, &str)> = m[1].docs.iter().map(|d| (d.name.as_str(), d.path.as_str())).collect();
    assert_eq!(got, [("n.md", ""), ("t.md", ""), ("plan.md", "docs/deep/plan.md"), ("Spec.md", "")]);
    assert!(m[1].docs.iter().all(|d| !doc_refs::rooted(&d.reference)));
    let a = shelf.open(&ids[0]).unwrap();
    assert_eq!((a.name.as_str(), a.path.as_str(), a.text.as_str()), ("Spec.md", "", "# attached"));
    assert_eq!(shelf.open(&m[1].docs[1].id).unwrap().text, "theirs");
    for d in [mine, theirs, other] {
        let _ = std::fs::remove_dir_all(d);
    }
}

#[test]
fn groups_resolve_through_their_members() {
    let b = bench();
    let (web, api) = (b.top.join("web"), b.top.join("api"));
    put(&web, "README.md", "web");
    put(&api, "README.md", "api");
    put(&api, "docs/only.md", "only");
    let group = vec![("web".to_string(), web.clone()), ("api".to_string(), api.clone())];
    let c = Grounds::teach(Cleaner::new(&b.project.to_string_lossy()), &b.project, &group);
    let g = Arc::new(Grounds::new(&b.project, &b.data, &b.data.join("s"), Some(group)));
    let mut shelf = Shelf::new(g, &c, "cap", "", vec!["cap".into()]);
    let mut m = [Message { role: "captain".into(), text: c.text(&format!("web/README.md {}/README.md docs/only.md README.md web/../../outside.md", api.display())), ..Default::default() }];
    shelf.fill(&mut m, &HashSet::new());
    let got: Vec<&str> = m[0].docs.iter().map(|d| d.path.as_str()).collect();
    assert_eq!(got, ["web/README.md", "api/README.md", "api/docs/only.md"]);
}
