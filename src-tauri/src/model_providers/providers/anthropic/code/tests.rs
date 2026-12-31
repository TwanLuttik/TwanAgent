use super::*;

#[derive(Default)]
struct Heard {
    text: String,
    reasoning: String,
    statuses: Vec<String>,
    usage: bool,
}

impl Sink for Heard {
    fn piece(&mut self, piece: StreamPiece) {
        match piece {
            StreamPiece::Delta(text) => self.text.push_str(&text),
            StreamPiece::Reasoning(text) => self.reasoning.push_str(&text),
            StreamPiece::Usage { .. } => self.usage = true,
            _ => {}
        }
    }
    fn status(&mut self, label: &str) {
        self.statuses.push(label.into());
    }
    fn alive(&mut self) {}
    fn flush(&mut self) {}
}

fn user(body: &str) -> Value {
    json!({ "role": "user", "content": body })
}

fn scope(key: &str, dir: &std::path::Path, keep: Keep) -> Scope {
    Scope { key: key.into(), workspace: dir.into(), turn: Arc::new(AtomicBool::new(false)), keep }
}

fn parked(key: &str) -> bool {
    pool().parked.iter().any(|row| row.scope.key == key)
}

async fn ask(launch: &Launch, scope: &Scope, rows: &[Value]) -> (Result<Outcome>, Heard) {
    let mut heard = Heard::default();
    let read = Transcript::read(&Value::Array(rows.to_vec()));
    let outcome = round(launch.clone(), scope.clone(), read, &mut heard).await;
    (outcome, heard)
}

fn asked(outcome: &Outcome, text: &str) -> Vec<Value> {
    let calls: Vec<Value> = outcome
        .calls
        .iter()
        .map(|call| json!({ "id": call.id, "name": call.name, "arguments": call.input.to_string() }))
        .collect();
    vec![json!({ "role": "assistant", "content": text, "tool_calls": calls })]
}

#[test]
fn effort_and_tools_follow_the_request() {
    let tools = json!([{ "type": "function", "function": { "name": "read_file", "parameters": { "type": "object" } } }]);
    let dir = tempfile::tempdir().unwrap();
    let chat = scope("a", dir.path(), Keep::Chat);
    let launch = launch_for("claude".into(), &chat, String::new(), "claude-haiku-5-5", Some("xhigh"), &tools);
    assert_eq!(launch.effort.as_deref(), Some("xhigh"));
    assert_eq!(launch.cwd, dir.path());
    assert!(!launch.tools.is_empty());
    let once = Scope::once(chat.turn.clone());
    let launch = launch_for("claude".into(), &once, String::new(), "claude-haiku-4-5", Some("--help"), &tools);
    assert_eq!(launch.effort, None);
    assert!(launch.tools.is_empty());
    assert!(launch.cwd.is_dir());
}

#[cfg(unix)]
mod fake {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// Answers "usetool" with a tool call and anything else with its pid and input count.
    /// After a tool call it answers on its own a moment later.
    const SCRIPT: &str = r#"#!/bin/sh
echo "$$ $*" >> starts
n=0
say() {
  echo '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m'$n'","usage":{"input_tokens":5,"output_tokens":1}}}}'
  echo '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"'"$1"'"}}}'
  echo '{"type":"stream_event","event":{"type":"message_stop"}}'
  echo '{"type":"result","subtype":"success","is_error":false,"result":"'"$1"'"}'
}
while IFS= read -r line; do
  n=$((n+1))
  echo "$line" >> inputs
  echo '{"type":"system","subtype":"init","mcp_servers":[{"name":"twanagent","status":"connected"}]}'
  case "$line" in
    *conversation_record*) say "again $$" ;;
    *limit*) echo '{"type":"assistant","error":"rate_limit","message":{"model":"<synthetic>","content":[{"type":"text","text":"You hit your limit"}]}}'
             echo '{"type":"result","subtype":"success","is_error":true,"result":"You hit your limit"}' ;;
    *crash*) echo "boom" >&2; exit 3 ;;
    *hang*) exec sleep 31 ;;
    *usetool*)
      echo '{"type":"stream_event","event":{"type":"message_start","message":{"id":"t'$n'"}}}'
      echo '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"c'$n'","name":"mcp__twanagent__read_file","input":{}}}}'
      echo '{"type":"assistant","message":{"id":"t'$n'","model":"m","content":[{"type":"tool_use","id":"c'$n'","name":"mcp__twanagent__read_file","input":{"path":"a"}}]}}'
      echo '{"type":"stream_event","event":{"type":"message_stop"}}'
      while [ ! -f go ]; do [ -f starts ] || exit 0; sleep 0.05; done
      rm go
      n=$((n+1))
      say "after $$" ;;
    *) say "$$ $n" ;;
  esac
done
"#;

    struct Rig {
        dir: tempfile::TempDir,
        launch: Launch,
    }

    impl Rig {
        fn new(body: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("claude");
            std::fs::write(&bin, body).unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            let launch = Launch {
                bin,
                cwd: dir.path().into(),
                model: "claude-haiku-5-5".into(),
                effort: Some("low".into()),
                system: "Be brief.".into(),
                tools: Tools::new(&[json!({ "name": "read_file" })]),
            };
            Self { dir, launch }
        }
        fn scope(&self, key: &str, keep: Keep) -> Scope {
            scope(key, self.dir.path(), keep)
        }
        fn lines(&self, name: &str) -> Vec<String> {
            std::fs::read_to_string(self.dir.path().join(name))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    #[tokio::test]
    async fn the_next_turn_reuses_the_process() {
        let rig = Rig::new(SCRIPT);
        let first = rig.scope("reuse", Keep::Chat);
        let (outcome, heard) = ask(&rig.launch, &first, &[user("hi")]).await;
        assert_eq!(outcome.unwrap(), Outcome::default());
        assert!(heard.usage);
        let start = &rig.lines("starts")[0];
        for flag in ["--tools  --settings", "--mcp-config", "--strict-mcp-config", "--setting-sources user", "--effort low", "--no-session-persistence"] {
            assert!(start.contains(flag), "{flag} in {start}");
        }
        end_turn(&first.turn);
        assert!(parked("reuse"));

        let pid = heard.text.split(' ').next().unwrap().to_string();
        let mut rows = vec![user("hi"), json!({ "role": "assistant", "content": heard.text }), user("more")];
        let (_, heard) = ask(&rig.launch, &rig.scope("reuse", Keep::Chat), &rows).await;
        assert_eq!(heard.text, format!("{pid} 2"));
        assert!(!rig.lines("inputs")[1].contains("\"hi\""));

        // Another model starts over with the history.
        rows.extend([json!({ "role": "assistant", "content": heard.text }), user("last")]);
        let other = Launch { model: "claude-opus-5-5".into(), ..rig.launch.clone() };
        let (_, heard) = ask(&other, &rig.scope("reuse", Keep::Chat), &rows).await;
        assert!(heard.text.starts_with("again"), "{}", heard.text);
        assert_eq!(rig.lines("starts").len(), 2);
        drop(take("reuse"));
    }

    #[tokio::test]
    async fn tool_calls_wait_for_the_next_round() {
        let rig = Rig::new(SCRIPT);
        let turn = rig.scope("tools", Keep::Turn);
        let mut rows = vec![user("usetool")];
        let (outcome, heard) = ask(&rig.launch, &turn, &rows).await;
        let outcome = outcome.unwrap();
        assert_eq!(outcome.calls[0].name, "read_file");
        assert_eq!(heard.statuses, vec![crate::model_providers::runner::TOOLING_STATUS]);
        rows.extend(asked(&outcome, ""));
        rows.push(json!({ "role": "tool", "tool_call_id": outcome.calls[0].id, "content": "42" }));
        std::fs::write(rig.dir.path().join("go"), "").unwrap();
        let (outcome, heard) = ask(&rig.launch, &turn, &rows).await;
        assert!(outcome.unwrap().calls.is_empty());
        assert!(heard.text.starts_with("after"));
        assert_eq!(rig.lines("starts").len(), 1);
        assert!(!parked("tools"));
    }

    #[tokio::test]
    async fn a_turn_that_ends_mid_tool_takes_its_process() {
        let rig = Rig::new(SCRIPT);
        let turn = rig.scope("ended", Keep::Chat);
        ask(&rig.launch, &turn, &[user("usetool")]).await.0.unwrap();
        end_turn(&Arc::new(AtomicBool::new(false)));
        assert!(parked("ended"));
        end_turn(&turn.turn);
        assert!(!parked("ended"));

        let turn = rig.scope("stopped", Keep::Chat);
        ask(&rig.launch, &turn, &[user("usetool")]).await.0.unwrap();
        turn.turn.store(true, Ordering::Relaxed);
        for _ in 0..50 {
            if !parked("stopped") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!parked("stopped"));
    }

    #[tokio::test]
    async fn failures_and_stop_leave_nothing_behind() {
        let rig = Rig::new(SCRIPT);
        let turn = rig.scope("fails", Keep::Chat);
        let err = ask(&rig.launch, &turn, &[user("limit")]).await.0.unwrap_err().to_string();
        assert!(err.contains("usage limit"), "{err}");
        let err = ask(&rig.launch, &turn, &[user("crash")]).await.0.unwrap_err().to_string();
        assert!(err.contains("boom"), "{err}");

        let stop = Arc::new(AtomicBool::new(false));
        let later = stop.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            later.store(true, Ordering::Relaxed);
        });
        let rows = [user("hang")];
        assert!(until_stopped(&stop, ask(&rig.launch, &turn, &rows)).await.is_err());
        assert!(!parked("fails"));

        let old = Rig::new("#!/bin/sh\necho \"error: unknown option '--effort'\" >&2\nexit 1\n");
        let err = ask(&old.launch, &turn, &[user("hi")]).await.0.unwrap_err().to_string();
        assert!(err.contains("claude update"), "{err}");
    }

    #[tokio::test]
    async fn a_process_that_died_while_idle_is_replaced() {
        let rig = Rig::new(&SCRIPT.replace("*) say \"$$ $n\" ;;", "*) say \"$$ $n\"; exit 0 ;;"));
        let turn = rig.scope("died", Keep::Chat);
        let (_, heard) = ask(&rig.launch, &turn, &[user("hi")]).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let rows = [user("hi"), json!({ "role": "assistant", "content": heard.text }), user("more")];
        let (_, heard) = ask(&rig.launch, &turn, &rows).await;
        assert!(heard.text.starts_with("again"), "{}", heard.text);
        drop(take("died"));
    }
}

/// Uses the Claude Code login on this computer.
/// `cargo test --lib live_claude_code -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn live_claude_code() {
    let bin = super::super::claude_bin().expect("claude is installed");
    let dir = tempfile::tempdir().unwrap();
    let turn = scope("live", dir.path(), Keep::Chat);
    let tools = crate::workspace::chat::tools_json_for(false, false);
    let system = "You are a coding agent in TwanAgent. Be concise.";
    let launch = launch_for(bin.clone(), &turn, system.into(), "claude-haiku-5-5", Some("low"), &tools);
    let mut rows = vec![user("Call read_file on a.txt and on b.txt in the same message, then tell me both words.")];
    let mut calls = 0;
    let reply = loop {
        let (outcome, heard) = ask(&launch, &turn, &rows).await;
        let outcome = outcome.unwrap();
        println!("round: {:?} {:?} {:?} {:?}", heard.text, heard.reasoning, heard.statuses, outcome.calls);
        assert!(heard.usage);
        if outcome.calls.is_empty() {
            rows.push(json!({ "role": "assistant", "content": heard.text }));
            break heard.text;
        }
        calls += outcome.calls.len();
        assert!(calls < 8);
        rows.extend(asked(&outcome, &heard.text));
        for call in &outcome.calls {
            let word = if call.input.to_string().contains("a.txt") { "pelican" } else { "walrus" };
            rows.push(json!({ "role": "tool", "tool_call_id": call.id, "content": word }));
        }
    };
    assert!(reply.contains("pelican") && reply.contains("walrus"), "{reply}");
    end_turn(&turn.turn);
    assert!(parked("live"));

    rows.push(user("Without tools, repeat the word from a.txt."));
    let (outcome, heard) = ask(&launch, &turn, &rows).await;
    outcome.unwrap();
    assert!(heard.text.contains("pelican"), "{}", heard.text);

    // The same question in a new process, from the written record.
    drop(take("live"));
    let (outcome, heard) = ask(&launch, &turn, &rows).await;
    outcome.unwrap();
    assert!(heard.text.contains("pelican"), "{}", heard.text);
    drop(take("live"));

    let once = Scope::once(turn.turn.clone());
    let prompt = twanagent_service::compact::compaction_prompt(&rows, "");
    let read = Transcript::read(&Value::Array(prompt));
    let launch = launch_for(bin.clone(), &once, read.system.clone(), "claude-haiku-5-5", Some("low"), &tools);
    let mut heard = Heard::default();
    round(launch, once, read, &mut heard).await.unwrap();
    assert!(!heard.text.trim().is_empty());

    let mut links = 0;
    let found = web_search(&bin, "official website of the Rust programming language", &[], &[], &turn.turn, |_| links += 1)
        .await
        .unwrap();
    println!("{found:?}");
    assert!(links > 0 && !found.sources.is_empty());
}
