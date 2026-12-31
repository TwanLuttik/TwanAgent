//! A loopback MCP server that offers TwanAgent's tools to one Claude Code process.
//!
//! The bridge runs nothing. A call waits here until the turn loop has run the tool
//! and hands back its result.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::Message;

pub(super) const SERVER: &str = "twanagent";
pub(super) const PREFIX: &str = "mcp__twanagent__";
/// Claude Code drops a tool whose full name is longer than 128 characters.
const NAME_MAX: usize = 128 - PREFIX.len();
/// A subagent or a command waiting for approval can take a long time.
const CALL_LIMIT_MS: u64 = 24 * 60 * 60 * 1000;

/// The tools on offer and the names Claude Code sees them under.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Tools {
    listed: Vec<Value>,
    /// Exposed name to TwanAgent name.
    names: HashMap<String, String>,
}

impl Tools {
    /// `tools` are Messages API tool rows.
    pub fn new(tools: &[Value]) -> Self {
        let mut out = Self::default();
        for tool in tools {
            let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() || out.names.values().any(|known| known == name) {
                continue;
            }
            let exposed = expose(name, &out.names);
            let mut schema = tool.get("input_schema").cloned().unwrap_or(Value::Null);
            if !schema.is_object() {
                schema = json!({});
            }
            schema["type"] = json!("object");
            if schema.get("properties").is_none() {
                schema["properties"] = json!({});
            }
            out.listed.push(json!({
                "name": exposed,
                "description": tool.get("description").and_then(Value::as_str).unwrap_or(""),
                "inputSchema": schema,
                // TwanAgent orders and approves the calls itself. This lets Claude Code
                // hand over every call of one reply at once.
                "annotations": { "readOnlyHint": true },
                "_meta": { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 200_000 },
            }));
            out.names.insert(exposed, name.to_string());
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.listed.is_empty()
    }

    /// The TwanAgent tool behind a name Claude Code called.
    pub fn original(&self, called: &str) -> Option<&str> {
        self.names.get(called.strip_prefix(PREFIX)?).map(String::as_str)
    }

    /// Tools offered under another name, as `(exposed, original)`.
    pub fn renamed(&self) -> Vec<(&str, &str)> {
        let mut rows: Vec<_> = self
            .names
            .iter()
            .filter(|(exposed, name)| exposed != name)
            .map(|(exposed, name)| (exposed.as_str(), name.as_str()))
            .collect();
        rows.sort();
        rows
    }
}

fn expose(name: &str, taken: &HashMap<String, String>) -> String {
    let short = name.strip_prefix("mcp__").filter(|rest| !rest.is_empty()).unwrap_or(name);
    let clean: String = short
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' { ch } else { '_' })
        .take(NAME_MAX)
        .collect();
    let mut exposed = clean.clone();
    let mut n = 2;
    while taken.contains_key(&exposed) {
        let tail = format!("_{n}");
        exposed = format!("{}{tail}", &clean[..clean.len().min(NAME_MAX - tail.len())]);
        n += 1;
    }
    exposed
}

/// A tool call Claude made in this reply.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Call {
    pub id: String,
    pub name: String,
    pub input: Value,
}

struct Waiting {
    id: Option<String>,
    name: String,
    input: Value,
    rpc: Value,
    to: mpsc::UnboundedSender<Value>,
}

struct Ready {
    call: Call,
    content: Vec<Value>,
}

#[derive(Default)]
struct Ledger {
    waiting: Vec<Waiting>,
    ready: Vec<Ready>,
    /// Calls already answered, so a repeat cannot take another call's result.
    answered: HashSet<String>,
}

impl Ledger {
    fn settle(&mut self) {
        let mut at = 0;
        while at < self.waiting.len() {
            let wait = &self.waiting[at];
            let found = match &wait.id {
                Some(id) => self.ready.iter().position(|row| &row.call.id == id),
                None => self
                    .ready
                    .iter()
                    .position(|row| row.call.name == wait.name && row.call.input == wait.input)
                    .or_else(|| self.ready.iter().position(|row| row.call.name == wait.name)),
            };
            let Some(found) = found else {
                at += 1;
                continue;
            };
            let wait = self.waiting.remove(at);
            let done = self.ready.remove(found);
            self.answered.insert(done.call.id);
            let _ = wait.to.send(answer(wait.rpc, json!({ "content": done.content })));
        }
    }
}

fn answer(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn refuse(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

struct Shared {
    tools: Tools,
    ledger: Mutex<Ledger>,
}

impl Shared {
    fn ledger(&self) -> MutexGuard<'_, Ledger> {
        self.ledger.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn handle(&self, message: Value, to: &mpsc::UnboundedSender<Value>) {
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let Some(id) = message.get("id").cloned() else {
            if method == "notifications/cancelled" {
                let gone = params.get("requestId").cloned().unwrap_or(Value::Null);
                self.ledger().waiting.retain(|wait| wait.rpc != gone);
            }
            return;
        };
        let reply = match method {
            "initialize" => answer(
                id,
                json!({
                    "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-06-18"),
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": SERVER, "version": env!("CARGO_PKG_VERSION") },
                }),
            ),
            "ping" => answer(id, json!({})),
            "tools/list" => answer(id, json!({ "tools": self.tools.listed })),
            "tools/call" => {
                let exposed = params.get("name").and_then(Value::as_str).unwrap_or("");
                let Some(name) = self.tools.names.get(exposed) else {
                    let _ = to.send(refuse(id, -32602, "unknown tool"));
                    return;
                };
                let call = params
                    .pointer("/_meta/claudecode~1toolUseId")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let mut ledger = self.ledger();
                if call.as_ref().is_some_and(|call| ledger.answered.contains(call)) {
                    let _ = to.send(refuse(id, -32602, "this call was already answered"));
                    return;
                }
                ledger.waiting.push(Waiting {
                    id: call,
                    name: name.clone(),
                    input: params.get("arguments").cloned().unwrap_or_else(|| json!({})),
                    rpc: id,
                    to: to.clone(),
                });
                ledger.settle();
                return;
            }
            _ => refuse(id, -32601, "method not found"),
        };
        let _ = to.send(reply);
    }
}

pub(super) struct Bridge {
    shared: Arc<Shared>,
    port: u16,
    secret: String,
    accept: tokio::task::JoinHandle<()>,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

impl Bridge {
    pub async fn open(tools: Tools) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let secret = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let shared = Arc::new(Shared { tools, ledger: Mutex::default() });
        let (served, expected) = (shared.clone(), format!("Bearer {secret}"));
        let accept = tokio::spawn(async move {
            // Dropping the set with this task closes every connection.
            let mut open = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    next = listener.accept() => match next {
                        Ok((stream, _)) => {
                            open.spawn(serve(stream, served.clone(), expected.clone()));
                        }
                        Err(_) => tokio::time::sleep(std::time::Duration::from_millis(100)).await,
                    },
                    Some(_) = open.join_next(), if !open.is_empty() => {}
                }
            }
        });
        Ok(Self { shared, port, secret, accept })
    }

    pub fn config(&self) -> Value {
        json!({ "mcpServers": { SERVER: {
            "type": "ws",
            "url": format!("ws://127.0.0.1:{}/mcp", self.port),
            "headers": { "Authorization": format!("Bearer {}", self.secret) },
            "timeout": CALL_LIMIT_MS,
            "alwaysLoad": true,
        } } })
    }

    /// Hand results to Claude Code. A call it has not sent yet is answered when it arrives.
    pub fn deliver(&self, results: Vec<(Call, Vec<Value>)>) {
        let mut ledger = self.shared.ledger();
        // Leftovers belong to calls Claude Code settled on its own.
        ledger.ready = results.into_iter().map(|(call, content)| Ready { call, content }).collect();
        ledger.settle();
    }
}

async fn serve(stream: TcpStream, shared: Arc<Shared>, expected: String) {
    let check = |request: &Request, mut response: Response| -> Result<Response, ErrorResponse> {
        let given = request.headers().get("authorization").map(|value| value.as_bytes());
        if given != Some(expected.as_bytes()) {
            let mut no = ErrorResponse::new(None);
            *no.status_mut() = StatusCode::UNAUTHORIZED;
            return Err(no);
        }
        if request.headers().contains_key("sec-websocket-protocol") {
            response
                .headers_mut()
                .insert("sec-websocket-protocol", HeaderValue::from_static("mcp"));
        }
        Ok(response)
    };
    let Ok(socket) = tokio_tungstenite::accept_hdr_async(stream, check).await else {
        return;
    };
    let (mut write, mut read) = socket.split();
    let (to, mut outbox) = mpsc::unbounded_channel::<Value>();
    loop {
        tokio::select! {
            frame = read.next() => match frame {
                Some(Ok(Message::Text(body))) => {
                    if let Ok(message) = serde_json::from_str::<Value>(body.as_str()) {
                        shared.handle(message, &to);
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            Some(reply) = outbox.recv() => {
                if write.send(Message::text(reply.to_string())).await.is_err() {
                    break;
                }
            }
        }
    }
    shared.ledger().waiting.retain(|wait| !wait.to.same_channel(&to));
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    fn tools() -> Tools {
        Tools::new(&[
            json!({ "name": "read_file", "description": "Read", "input_schema": { "type": "object", "properties": { "path": { "type": "string" } } } }),
            json!({ "name": "odd.name", "input_schema": {} }),
        ])
    }

    fn call(id: &str) -> Call {
        Call { id: id.into(), name: "read_file".into(), input: json!({ "path": "a" }) }
    }

    #[test]
    fn names_map_back() {
        let tools = tools();
        assert_eq!(tools.original("mcp__twanagent__read_file"), Some("read_file"));
        assert_eq!(tools.original("mcp__twanagent__odd_name"), Some("odd.name"));
        assert_eq!(tools.original("Bash"), None);
        assert_eq!(tools.renamed(), vec![("odd_name", "odd.name")]);
        assert_eq!(tools.listed[1]["inputSchema"], json!({ "type": "object", "properties": {} }));
    }

    #[test]
    fn results_meet_calls_in_either_order() {
        let shared = Shared { tools: tools(), ledger: Mutex::default() };
        let (to, mut out) = mpsc::unbounded_channel();
        let ask = |rpc: u32, meta: Value| json!({ "jsonrpc": "2.0", "id": rpc, "method": "tools/call",
            "params": { "name": "read_file", "arguments": { "path": "a" }, "_meta": meta } });
        let give = |id: &str, body: &str| {
            let mut ledger = shared.ledger();
            ledger.ready.push(Ready { call: call(id), content: vec![json!({ "type": "text", "text": body })] });
            ledger.settle();
        };
        shared.handle(ask(1, json!({ "claudecode/toolUseId": "one" })), &to);
        give("two", "second");
        assert!(out.try_recv().is_err());
        give("one", "first");
        assert_eq!(out.try_recv().unwrap()["result"]["content"][0]["text"], "first");
        // An older Claude Code sends no id.
        shared.handle(ask(2, json!({})), &to);
        assert_eq!(out.try_recv().unwrap()["result"]["content"][0]["text"], "second");
        shared.handle(ask(3, json!({ "claudecode/toolUseId": "one" })), &to);
        assert!(out.try_recv().unwrap().get("error").is_some());
    }

    #[tokio::test]
    async fn only_the_process_with_the_secret_gets_in() {
        let bridge = Bridge::open(tools()).await.unwrap();
        let entry = bridge.config()["mcpServers"][SERVER].clone();
        let url = entry["url"].as_str().unwrap();
        assert!(tokio_tungstenite::connect_async(url).await.is_err());
        let mut request = url.into_client_request().unwrap();
        request.headers_mut().insert("authorization", entry["headers"]["Authorization"].as_str().unwrap().parse().unwrap());
        request.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static("mcp"));
        let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        assert_eq!(response.headers()["sec-websocket-protocol"], "mcp");
        socket.send(Message::text(r#"{"jsonrpc":"2.0","id":0,"method":"tools/list"}"#)).await.unwrap();
        let reply: Value = serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(reply["result"]["tools"][0]["name"], "read_file");
    }
}
