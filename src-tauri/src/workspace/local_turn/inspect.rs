//! What the next model call will spend its context on.
//!
//! The provider reports one prompt total. This splits that prompt into the
//! tool catalog, skills, system text, MCP instructions, thinking, and messages
//! the turn actually sends. Counts are character estimates. The screen scales
//! them onto the provider total.

use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::error::Result;
use crate::state::AppState;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ContextPartEstimate {
    pub id: String,
    pub label: String,
    pub tokens: u64,
    /// Extra fact for the row, such as `16 · 2.6 MB` on pictures. Absent when there is nothing to add.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// What the row is made of, largest first: files read, commands run, tools defined.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<ContextItem>,
}

/// One entry under a row. Calls to the same file or command add up into one item.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ContextItem {
    pub label: String,
    pub tokens: u64,
    pub count: u64,
}

/// A row lists at most this many items. The rest add up into one "Other" item.
const ITEM_LIMIT: usize = 40;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ContextInspect {
    pub parts: Vec<ContextPartEstimate>,
    pub provider_prompt_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub context_window: u64,
    /// Prompt size where the turn loop starts summarizing older messages. Zero when unknown.
    pub compact_at: u64,
    /// True when that point comes early to stay under the long-context price.
    pub compact_for_price: bool,
    /// True when older messages were already replaced by a summary.
    pub compacted: bool,
}

#[tauri::command(rename_all = "snake_case")]
pub async fn context_inspect(
    state: State<'_, AppState>,
    workspace: String,
    conversation_id: String,
    model: String,
    permission: String,
    context_window: u64,
    system: String,
) -> Result<ContextInspect> {
    let data_dir = state.data_dir.clone();
    crate::state::run_blocking(move || {
        Ok(inspect_at(
            &data_dir,
            &workspace,
            &conversation_id,
            &model,
            &permission,
            context_window,
            &system,
        ))
    })
    .await
}

pub(crate) fn inspect_at(
    data_dir: &Path,
    workspace: &str,
    conversation_id: &str,
    model: &str,
    permission: &str,
    context_window: u64,
    system: &str,
) -> ContextInspect {
    let id = conversation_id.trim();
    let conversation = if id.is_empty() {
        None
    } else {
        let dir = super::super::conv::conv_store_dir(data_dir, workspace);
        crate::store::with_conn(&dir, |conn| crate::store::get_conversation(conn, id)).ok()
    };
    let model = {
        let requested = model.trim();
        if !requested.is_empty() {
            requested.to_string()
        } else {
            conversation
                .as_ref()
                .and_then(|row| row.model.clone())
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| twanagent_service::xai::DEFAULT_MODEL.into())
        }
    };
    let permission = {
        let requested = permission.trim();
        let raw = if !requested.is_empty() {
            requested
        } else {
            conversation
                .as_ref()
                .and_then(|row| row.permission.as_deref())
                .unwrap_or("ask")
        };
        super::normalize_permission(raw)
    };
    let plan =
        crate::model_providers::registry::plan_mode(crate::model_providers::registry::find(&model));
    let live = twanagent_service::capabilities::has_session(id);
    if live {
        twanagent_service::capabilities::remember(id);
    }
    let (block, saved_tools) = if live {
        twanagent_service::capabilities::remembered(id).unwrap_or_default()
    } else if let Some(saved) = twanagent_service::capabilities::remembered(id) {
        saved
    } else if workspace.trim().is_empty() {
        (String::new(), Vec::new())
    } else {
        let catalog = super::drive::turn_catalog(data_dir, workspace);
        let roots = super::tools::capability_roots(Path::new(workspace));
        let home = crate::workspace::paths::home_dir().unwrap_or_default();
        (
            twanagent_service::capabilities::preview_block(&roots, &home, &catalog),
            Vec::new(),
        )
    };
    let mut instructions = super::context::agent_instructions(
        Path::new(workspace),
        system,
        &permission,
        &model,
        plan,
        id,
    );
    let trimmed_block = block.trim();
    if !trimmed_block.is_empty() && !instructions.contains(trimmed_block) {
        instructions = format!("{instructions}\n{trimmed_block}");
    }
    let (skills, mcp) = block_lines(&block);
    let base = super::super::tool_schema::tools_json_for(false, plan);
    let mut extra = super::tools::turn_tools(Path::new(workspace), id);
    if !live {
        extra.extend(saved_tools);
    }
    let tools = merge_tools(&base, &extra);
    let stored = conversation
        .as_ref()
        .map(|row| row.messages.clone())
        .unwrap_or_default();
    let compaction = conversation.as_ref().and_then(|row| {
        row.compaction
            .as_ref()
            .map(|state| twanagent_service::compact::Compaction {
                summary: state.summary.clone(),
                through: state.through,
            })
    });
    let context = twanagent_service::compact::messages_for_context(&stored, compaction.as_ref());
    let api = twanagent_service::compact::api_messages_with(
        &context,
        !twanagent_service::compact::history_is_append_only(&model),
    );
    let usage = conversation
        .as_ref()
        .and_then(|row| row.context_usage.clone());
    let stored_window = conversation
        .as_ref()
        .and_then(|row| row.context_window)
        .unwrap_or(0);
    let window = if context_window > 0 {
        context_window
    } else {
        stored_window
    };
    let (mut compact_at, mut compact_for_price) = compact_point(&model, window);
    let early = twanagent_service::compact::CAPTAIN_COMPACT_AT;
    if conversation.as_ref().is_some_and(|row| row.kind == "captain") && (compact_at == 0 || compact_at > early) {
        (compact_at, compact_for_price) = (early, false);
    }
    let compacted = context.first().is_some_and(is_summary);
    ContextInspect {
        parts: measure_context(&instructions, &skills, &mcp, &tools, &api),
        provider_prompt_tokens: usage.as_ref().map(|row| row.prompt_tokens).unwrap_or(0),
        cache_read_tokens: usage.as_ref().map(|row| row.cache_read_tokens).unwrap_or(0),
        cache_creation_tokens: usage
            .as_ref()
            .map(|row| row.cache_creation_tokens)
            .unwrap_or(0),
        context_window: window,
        compact_at,
        compact_for_price,
        compacted,
    }
}

/// The prompt size at which `budget_fit` folds, and whether price sets it.
/// `budget_fit` adds the output reserve before comparing, so it comes off here.
fn compact_point(model: &str, window: u64) -> (u64, bool) {
    use twanagent_service::registry;
    let window = registry::budget_window(window, model);
    let at = registry::compact_at(model, window);
    let prompt = at.saturating_sub(registry::output_reserve(model));
    if prompt == 0 {
        return (0, false);
    }
    let portion = window.saturating_mul(twanagent_service::compact::AUTO_COMPACT_PERCENT) / 100;
    let for_price =
        registry::long_context_from(model) == Some(at) && (portion == 0 || at < portion);
    (prompt, for_price)
}

fn is_summary(message: &Value) -> bool {
    message
        .get("content")
        .and_then(Value::as_str)
        .is_some_and(|text| {
            text.starts_with("Your conversation was summarized")
                && text.contains("<compaction_summary>")
        })
}

pub(crate) fn measure_context(
    instructions: &str,
    skills: &str,
    mcp: &str,
    tools: &Value,
    messages: &[Value],
) -> Vec<ContextPartEstimate> {
    let (skills, mcp) = (skills.trim(), mcp.trim());
    let system = without_lines(instructions, skills, mcp);
    let split = split_messages(messages);
    let mut items = split.items;
    let mut take = |id: &str| finish_items(items.remove(id).unwrap_or_default());
    let mut parts = vec![
        part(
            "tools",
            "Tool catalog",
            tool_tokens(tools),
            None,
            tool_items(tools),
        ),
        part(
            "skills",
            "Skills",
            estimate_tokens(skills),
            None,
            skill_items(skills),
        ),
        part(
            "system",
            "System",
            estimate_tokens(&system),
            None,
            section_items(&system),
        ),
        part(
            "mcp",
            "MCP instructions",
            estimate_tokens(mcp),
            None,
            Vec::new(),
        ),
        part(
            "thinking",
            "Thinking",
            split.thinking,
            None,
            take("thinking"),
        ),
    ];
    if split.files > 0 {
        parts.push(part("files", "Files", split.files, None, take("files")));
    }
    if split.images > 0 {
        parts.push(part(
            "images",
            "Images",
            split.images,
            split.image_detail,
            take("images"),
        ));
    }
    if split.code > 0 {
        parts.push(part("code", "Code", split.code, None, take("code")));
    }
    if split.shell > 0 {
        parts.push(part("shell", "Shell", split.shell, None, take("shell")));
    }
    parts.push(part(
        "messages",
        "Messages",
        split.messages,
        None,
        take("messages"),
    ));
    parts
}

fn part(
    id: &str,
    label: &str,
    tokens: u64,
    detail: Option<String>,
    items: Vec<ContextItem>,
) -> ContextPartEstimate {
    ContextPartEstimate {
        id: id.to_string(),
        label: label.to_string(),
        tokens,
        detail,
        items,
    }
}

type ItemMap = HashMap<String, (u64, u64)>;

fn add_item(
    items: &mut HashMap<&'static str, ItemMap>,
    bucket: &'static str,
    label: &str,
    tokens: u64,
    calls: u64,
) {
    if tokens == 0 && calls == 0 {
        return;
    }
    let row = items
        .entry(bucket)
        .or_default()
        .entry(label.to_string())
        .or_insert((0, 0));
    row.0 += tokens;
    row.1 += calls;
}

/// Largest first. Past the limit the tail becomes one "Other" item.
fn finish_items(map: ItemMap) -> Vec<ContextItem> {
    let mut rows: Vec<ContextItem> = map
        .into_iter()
        .filter(|(_, (tokens, _))| *tokens > 0)
        .map(|(label, (tokens, count))| ContextItem {
            label,
            tokens,
            count,
        })
        .collect();
    rows.sort_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.label.cmp(&b.label)));
    if rows.len() > ITEM_LIMIT {
        let rest = rows.split_off(ITEM_LIMIT - 1);
        rows.push(ContextItem {
            label: format!("{} more", rest.len()),
            tokens: rest.iter().map(|row| row.tokens).sum(),
            count: rest.iter().map(|row| row.count).sum(),
        });
    }
    rows
}

fn tool_items(tools: &Value) -> Vec<ContextItem> {
    let mut map = ItemMap::new();
    for tool in tools.as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let name = tool
            .get("function")
            .and_then(|row| row.get("name"))
            .or_else(|| tool.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("tool");
        let tokens = estimate_tokens(&serde_json::to_string(tool).unwrap_or_default());
        let row = map.entry(name.to_string()).or_insert((0, 0));
        row.0 += tokens;
    }
    finish_items(map)
}

/// The skills line ends with `Enabled: a, b, c.` Each name is one item.
fn skill_items(line: &str) -> Vec<ContextItem> {
    let Some((_, names)) = line.split_once("Enabled:") else {
        return Vec::new();
    };
    let mut map = ItemMap::new();
    for name in names.trim().trim_end_matches('.').split(',') {
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        map.insert(name.to_string(), (estimate_tokens(name).max(1), 0));
    }
    finish_items(map)
}

/// Markdown headings split the system text. Text before the first heading is "Instructions".
fn section_items(text: &str) -> Vec<ContextItem> {
    let mut map = ItemMap::new();
    let mut title = "Instructions".to_string();
    let mut body = String::new();
    let flush = |title: &str, body: &str, map: &mut ItemMap| {
        let tokens = estimate_tokens(body.trim());
        if tokens > 0 {
            map.entry(title.to_string()).or_insert((0, 0)).0 += tokens;
        }
    };
    for line in text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with('#') {
            flush(&title, &body, &mut map);
            body.clear();
            title = trimmed.trim_start_matches('#').trim().to_string();
            if title.is_empty() {
                title = "Instructions".into();
            }
        }
        body.push_str(line);
        body.push('\n');
    }
    flush(&title, &body, &mut map);
    if map.len() <= 1 {
        return Vec::new();
    }
    finish_items(map)
}

/// What a tool call is about: the file it touched or the command it ran.
fn call_label(name: &str, arguments: &Value) -> String {
    let args = match arguments {
        Value::String(text) => serde_json::from_str::<Value>(text).unwrap_or(Value::Null),
        other => other.clone(),
    };
    let field = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let subject = match name {
        "run_command" => field("command"),
        "grep" | "glob" => field("pattern").map(|pattern| match field("path") {
            Some(path) => format!("{pattern} in {path}"),
            None => pattern,
        }),
        _ => field("path").or_else(|| field("file")),
    };
    let subject = subject.map(|text| short(&text, 120));
    match (name, subject) {
        ("run_command", Some(command)) => command,
        ("", Some(subject)) => subject,
        ("", None) => "tool".into(),
        (name, Some(subject)) => format!("{name} {subject}"),
        (name, None) => name.to_string(),
    }
}

fn short(text: &str, max: usize) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    if line.chars().count() <= max && !text.trim().contains('\n') {
        return line.to_string();
    }
    let cut: String = line.chars().take(max).collect();
    format!("{cut}…")
}

struct MessageSplit {
    thinking: u64,
    files: u64,
    images: u64,
    image_detail: Option<String>,
    code: u64,
    shell: u64,
    messages: u64,
    items: HashMap<&'static str, ItemMap>,
}

/// File tools, pictures, fenced code, and shell output are their own rows.
/// A plain transcript stays one messages count, same as before the split.
fn split_messages(messages: &[Value]) -> MessageSplit {
    let mut names = HashMap::<String, (&'static str, String)>::new();
    for message in messages {
        let Some(calls) = message.get("tool_calls").and_then(Value::as_array) else {
            continue;
        };
        for call in calls {
            let Some(id) = tool_id(call) else { continue };
            let name = tool_name(call);
            names.insert(
                id,
                (
                    content_bucket(&name),
                    call_label(&name, &tool_arguments(call)),
                ),
            );
        }
    }
    let mut split = MessageSplit {
        thinking: 0,
        files: 0,
        images: 0,
        image_detail: None,
        code: 0,
        shell: 0,
        messages: 0,
        items: HashMap::new(),
    };
    let mut image_count = 0u64;
    let mut image_bytes = 0u64;
    let mut turn = 0u64;
    for message in messages {
        let (thought, body) = split_message(message);
        let thinking = estimate_tokens(&thought);
        split.thinking += thinking;
        let rest = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
        if is_summary(&rest) {
            let tokens = estimate_tokens(&body);
            split.messages += tokens;
            add_item(&mut split.items, "messages", "Earlier summary", tokens, 1);
            continue;
        }
        let role = rest.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "user" {
            turn += 1;
        }
        if thinking > 0 {
            add_item(
                &mut split.items,
                "thinking",
                &format!("Turn {}", turn.max(1)),
                thinking,
                1,
            );
        }
        if !should_split(&rest) {
            let tokens = estimate_tokens(&body);
            split.messages += tokens;
            add_item(&mut split.items, "messages", role_label(role), tokens, 1);
            continue;
        }
        absorb(
            &rest,
            &names,
            &mut split,
            &mut image_count,
            &mut image_bytes,
        );
    }
    if image_count > 0 {
        let size = format_bytes(image_bytes);
        split.image_detail = Some(if image_bytes > 0 {
            format!("{image_count} · {size}")
        } else {
            format!("{image_count}")
        });
    }
    split
}

fn role_label(role: &str) -> &'static str {
    match role {
        "user" => "Your messages",
        "assistant" => "Replies",
        "system" => "System notes",
        "tool" => "Tool results",
        _ => "Other",
    }
}

fn tool_arguments(call: &Value) -> Value {
    call.get("arguments")
        .or_else(|| call.get("function").and_then(|row| row.get("arguments")))
        .or_else(|| call.get("input"))
        .cloned()
        .unwrap_or(Value::Null)
}

fn absorb(
    rest: &Value,
    names: &HashMap<String, (&'static str, String)>,
    split: &mut MessageSplit,
    image_count: &mut u64,
    image_bytes: &mut u64,
) {
    let Value::Object(source) = rest else {
        let tokens = estimate_tokens(&serde_json::to_string(rest).unwrap_or_default());
        split.messages += tokens;
        add_item(&mut split.items, "messages", "Other", tokens, 1);
        return;
    };
    let role = role_label(source.get("role").and_then(Value::as_str).unwrap_or(""));
    let mut obj = source.clone();
    if let Some(images) = obj.remove("images") {
        if let Some(rows) = images.as_array() {
            let mut pictures = Vec::new();
            let mut files = Vec::new();
            for row in rows {
                if attachment_is_file(row) {
                    files.push(row.clone());
                } else {
                    pictures.push(row.clone());
                }
            }
            for row in &files {
                let tokens = estimate_tokens(&serde_json::to_string(row).unwrap_or_default());
                split.files += tokens;
                add_item(
                    &mut split.items,
                    "files",
                    &attachment_label(row, "Attached file"),
                    tokens,
                    1,
                );
            }
            if !pictures.is_empty() {
                let (count, bytes) = image_stats(&pictures);
                *image_count += count;
                *image_bytes += bytes;
                for row in &pictures {
                    let tokens = estimate_tokens(&serde_json::to_string(row).unwrap_or_default());
                    split.images += tokens;
                    add_item(
                        &mut split.items,
                        "images",
                        &attachment_label(row, "Image"),
                        tokens,
                        1,
                    );
                }
            }
        } else {
            let tokens = estimate_tokens(&serde_json::to_string(&images).unwrap_or_default());
            split.messages += tokens;
            add_item(&mut split.items, "messages", role, tokens, 0);
        }
    }
    if let Some(calls) = obj.remove("tool_calls").and_then(|value| match value {
        Value::Array(rows) => Some(rows),
        _ => None,
    }) {
        for call in calls {
            let name = tool_name(&call);
            let label = call_label(&name, &tool_arguments(&call));
            add_bucket(
                split,
                content_bucket(&name),
                &label,
                1,
                &serde_json::to_string(&call).unwrap_or_default(),
            );
        }
    }
    if obj.get("role").and_then(Value::as_str) == Some("tool") {
        let id = obj
            .get("tool_call_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let (bucket, label) = names
            .get(id)
            .map(|(bucket, label)| (*bucket, label.as_str()))
            .unwrap_or(("messages", "Tool results"));
        let content = obj.get("content").cloned().unwrap_or(Value::Null);
        add_bucket(
            split,
            bucket,
            label,
            0,
            &serde_json::to_string(&content).unwrap_or_default(),
        );
        return;
    }
    if let Some(Value::String(text)) = obj.get("content").cloned() {
        let (fenced, prose) = split_fences(&text);
        if !fenced.is_empty() {
            let tokens = estimate_tokens(&fenced);
            split.code += tokens;
            let label = if role == "Your messages" {
                "In your messages"
            } else {
                "In replies"
            };
            add_item(&mut split.items, "code", label, tokens, 1);
            obj.insert("content".into(), Value::String(prose));
        }
    }
    let tokens = estimate_tokens(&serde_json::to_string(&Value::Object(obj)).unwrap_or_default());
    split.messages += tokens;
    add_item(&mut split.items, "messages", role, tokens, 1);
}

fn attachment_label(row: &Value, fallback: &str) -> String {
    let name = row
        .get("name")
        .or_else(|| row.get("path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(fallback);
    match row
        .get("bytes")
        .and_then(Value::as_u64)
        .filter(|bytes| *bytes > 0)
    {
        Some(bytes) => format!("{name} · {}", format_bytes(bytes)),
        None => name.to_string(),
    }
}

fn add_bucket(split: &mut MessageSplit, bucket: &str, label: &str, calls: u64, text: &str) {
    let tokens = estimate_tokens(text);
    let key = match bucket {
        "files" => {
            split.files += tokens;
            "files"
        }
        "images" => {
            split.images += tokens;
            "images"
        }
        "shell" => {
            split.shell += tokens;
            "shell"
        }
        "code" => {
            split.code += tokens;
            "code"
        }
        _ => {
            split.messages += tokens;
            "messages"
        }
    };
    add_item(&mut split.items, key, label, tokens, calls);
}

fn should_split(message: &Value) -> bool {
    if message.get("role").and_then(Value::as_str) == Some("tool") {
        return true;
    }
    if message
        .get("tool_calls")
        .and_then(Value::as_array)
        .is_some_and(|rows| !rows.is_empty())
    {
        return true;
    }
    if message
        .get("images")
        .and_then(Value::as_array)
        .is_some_and(|rows| !rows.is_empty())
    {
        return true;
    }
    message
        .get("content")
        .and_then(Value::as_str)
        .is_some_and(|text| text.contains("```"))
}

fn content_bucket(name: &str) -> &'static str {
    if name.contains("image") {
        return "images";
    }
    match name {
        "list_dir" | "grep" | "glob" | "read_file" | "write_file" | "edit_file" | "git_status"
        | "git_diff" | "git_log" | "git_commit" => "files",
        "run_command" => "shell",
        _ => "messages",
    }
}

fn tool_name(call: &Value) -> String {
    call.get("name")
        .and_then(Value::as_str)
        .or_else(|| {
            call.get("function")
                .and_then(|row| row.get("name"))
                .and_then(Value::as_str)
        })
        .unwrap_or("")
        .to_string()
}

fn tool_id(call: &Value) -> Option<String> {
    call.get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

fn attachment_is_file(row: &Value) -> bool {
    if row.get("kind").and_then(Value::as_str) == Some("file") {
        return true;
    }
    if row.get("kind").and_then(Value::as_str) == Some("image") {
        return false;
    }
    let mime = row.get("mime").and_then(Value::as_str).unwrap_or("");
    if mime.starts_with("image/") || row.get("dataUrl").is_some() {
        return false;
    }
    row.get("bytes").and_then(Value::as_u64).unwrap_or(0) > 0
}

fn image_stats(rows: &[Value]) -> (u64, u64) {
    let mut bytes = 0u64;
    for row in rows {
        let declared = row.get("bytes").and_then(Value::as_u64).unwrap_or(0);
        if declared > 0 {
            bytes += declared;
            continue;
        }
        if let Some(url) = row.get("dataUrl").and_then(Value::as_str) {
            let payload = url.split_once(',').map(|(_, body)| body).unwrap_or(url);
            bytes += (payload.len() as u64) * 3 / 4;
        }
    }
    (rows.len() as u64, bytes)
}

fn format_bytes(bytes: u64) -> String {
    let (value, unit) = if bytes >= 1_000_000_000 {
        (bytes as f64 / 1_000_000_000.0, "GB")
    } else if bytes >= 1_000_000 {
        (bytes as f64 / 1_000_000.0, "MB")
    } else if bytes >= 1_000 {
        (bytes as f64 / 1_000.0, "kB")
    } else {
        return format!("{bytes} B");
    };
    let text = format!("{value:.1}");
    let text = text.strip_suffix(".0").unwrap_or(&text);
    format!("{text} {unit}")
}

/// Fenced blocks leave the prose. The fence markers themselves are not counted.
fn split_fences(text: &str) -> (String, String) {
    let mut code = String::new();
    let mut prose = String::new();
    let mut fenced = false;
    for line in text.split_inclusive('\n') {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            code.push_str(line);
        } else {
            prose.push_str(line);
        }
    }
    (code, prose)
}

fn block_lines(block: &str) -> (String, String) {
    let mut skills = String::new();
    let mut mcp = String::new();
    for line in block.lines() {
        let trimmed = line.trim();
        if skills.is_empty() && trimmed.starts_with("Call load_skill") {
            skills = trimmed.to_string();
        } else if mcp.is_empty() && trimmed.starts_with("MCP tools are named") {
            mcp = trimmed.to_string();
        }
    }
    (skills, mcp)
}

fn without_lines(text: &str, skills: &str, mcp: &str) -> String {
    text.lines()
        .filter(|line| {
            let line = line.trim();
            !((!skills.is_empty() && line == skills) || (!mcp.is_empty() && line == mcp))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn split_message(message: &Value) -> (String, String) {
    let mut rest = message.clone();
    let mut thinking = String::new();
    if let Some(obj) = rest.as_object_mut() {
        // `content_blocks` repeats the reply's text and calls, which are counted already.
        obj.remove("content_blocks");
        for key in ["thinking", "reasoning_items"] {
            if let Some(block) = obj.remove(key) {
                if !block.is_null() {
                    if let Ok(text) = serde_json::to_string(&block) {
                        thinking.push_str(&text);
                    }
                }
            }
        }
    }
    let body = serde_json::to_string(&rest).unwrap_or_default();
    (thinking, body)
}

fn tool_tokens(tools: &Value) -> u64 {
    let Some(list) = tools.as_array() else {
        return estimate_tokens(&serde_json::to_string(tools).unwrap_or_default());
    };
    if list.is_empty() {
        return 0;
    }
    estimate_tokens(&serde_json::to_string(tools).unwrap_or_default())
}

fn estimate_tokens(text: &str) -> u64 {
    let chars = text.chars().count() as u64;
    if chars == 0 {
        0
    } else {
        chars.div_ceil(4)
    }
}

fn merge_tools(base: &Value, extra: &[Value]) -> Value {
    let mut tools = base.as_array().cloned().unwrap_or_default();
    for tool in extra {
        let name = tool
            .get("function")
            .and_then(|row| row.get("name"))
            .and_then(|name| name.as_str())
            .unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let exists = tools.iter().any(|row| {
            row.get("function")
                .and_then(|item| item.get("name"))
                .and_then(|item| item.as_str())
                == Some(name)
        });
        if !exists {
            tools.push(tool.clone());
        }
    }
    Value::Array(tools)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn setup_lines_are_not_counted_twice() {
        let skills = "Call load_skill with a skill name. Enabled: commit.";
        let mcp = "MCP tools are named mcp__server__tool. This turn: connected linear.";
        let instructions = format!("You are a coding agent.\n{skills}\n{mcp}");
        let tools = json!([
            {"type":"function","function":{"name":"read_file","description":"Read a file.","parameters":{"type":"object"}}}
        ]);
        let messages = vec![json!({
            "role": "assistant",
            "content": "hello",
            "thinking": [{"text": "wave"}]
        })];
        let parts = measure_context(&instructions, skills, mcp, &tools, &messages);
        let tokens = |id: &str| parts.iter().find(|part| part.id == id).unwrap().tokens;
        assert!(tokens("tools") > 0);
        assert_eq!(tokens("skills"), estimate_tokens(skills));
        assert_eq!(tokens("mcp"), estimate_tokens(mcp));
        assert_eq!(tokens("system"), estimate_tokens("You are a coding agent."));
        assert!(tokens("thinking") > 0);
        assert!(tokens("messages") > tokens("thinking") || tokens("messages") > 0);
        let message_only = estimate_tokens(
            &serde_json::to_string(&json!({"role":"assistant","content":"hello"})).unwrap(),
        );
        assert_eq!(tokens("messages"), message_only);
    }

    #[test]
    fn an_empty_tool_list_is_zero() {
        let parts = measure_context("system", "", "", &json!([]), &[]);
        assert_eq!(
            parts.iter().find(|part| part.id == "tools").unwrap().tokens,
            0
        );
        assert_eq!(
            parts
                .iter()
                .find(|part| part.id == "messages")
                .unwrap()
                .tokens,
            0
        );
    }

    #[test]
    fn file_shell_image_and_code_are_their_own_rows() {
        let messages = vec![
            json!({
                "role": "assistant",
                "content": "look",
                "tool_calls": [
                    {"id":"1","name":"read_file","arguments":"{\"path\":\"a.ts\"}"},
                    {"id":"2","name":"run_command","arguments":"{\"command\":\"ls\"}"}
                ]
            }),
            json!({"role":"tool","tool_call_id":"1","content":"fn main() {}"}),
            json!({"role":"tool","tool_call_id":"2","content":"src"}),
            json!({
                "role": "user",
                "content": "see\n```ts\nconst n = 1;\n```",
                "images": [
                    {"name":"a.png","mime":"image/png","bytes": 2_600_000},
                    {"name":"notes.txt","kind":"file","bytes": 40}
                ]
            }),
        ];
        let parts = measure_context("system", "", "", &json!([]), &messages);
        let tokens = |id: &str| {
            parts
                .iter()
                .find(|part| part.id == id)
                .map(|part| part.tokens)
                .unwrap_or(0)
        };
        assert!(tokens("files") > tokens("messages"));
        assert!(tokens("shell") > 0);
        assert!(tokens("images") > 0);
        assert!(tokens("code") > 0);
        assert!(tokens("messages") > 0);
        let images = parts.iter().find(|part| part.id == "images").unwrap();
        assert_eq!(images.detail.as_deref(), Some("1 · 2.6 MB"));
        assert!(parts
            .iter()
            .all(|part| part.id != "files" || part.detail.is_none()));
    }

    #[test]
    fn compact_point_follows_the_turn_budget() {
        assert_eq!(compact_point("grok-4.7", 500_000), (200_000, true));
        assert_eq!(compact_point("grok-4.7", 32_000), (25_600, false));
        let reserve = twanagent_service::registry::output_reserve("claude-sonnet-4-6");
        assert_eq!(
            compact_point("claude-sonnet-4-6", 1_000_000),
            (800_000 - reserve, false)
        );
        assert_eq!(compact_point("claude-sonnet-4-6", 10_000), (0, false));
    }

    #[test]
    fn a_compaction_summary_is_its_own_item() {
        let stored = vec![
            json!({"role": "user", "content": "old"}),
            json!({"role": "user", "content": "new"}),
        ];
        let state = twanagent_service::compact::Compaction {
            summary: "```\ncode\n```".into(),
            through: 1,
        };
        let context = twanagent_service::compact::messages_for_context(&stored, Some(&state));
        assert!(is_summary(&context[0]));
        let api = twanagent_service::compact::api_messages_with(&context, false);
        let parts = measure_context("system", "", "", &json!([]), &api);
        let messages = parts.iter().find(|part| part.id == "messages").unwrap();
        assert!(messages
            .items
            .iter()
            .any(|item| item.label == "Earlier summary"));
        assert!(parts.iter().all(|part| part.id != "code"));
    }

    #[test]
    fn rows_list_the_files_and_commands_behind_them() {
        let messages = vec![
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id":"1","name":"read_file","arguments":"{\"path\":\"a.ts\"}"},
                    {"id":"2","name":"read_file","arguments":"{\"path\":\"a.ts\"}"},
                    {"id":"3","name":"run_command","arguments":"{\"command\":\"cargo test\"}"}
                ]
            }),
            json!({"role":"tool","tool_call_id":"1","content":"fn main() {}"}),
            json!({"role":"tool","tool_call_id":"2","content":"fn main() {}"}),
            json!({"role":"tool","tool_call_id":"3","content":"ok"}),
        ];
        let tools = json!([
            {"type":"function","function":{"name":"read_file","description":"Read a file.","parameters":{"type":"object"}}}
        ]);
        let parts = measure_context(
            "system",
            "Call load_skill. Enabled: commit, review.",
            "",
            &tools,
            &messages,
        );
        let items = |id: &str| {
            parts
                .iter()
                .find(|part| part.id == id)
                .unwrap()
                .items
                .clone()
        };
        let files = items("files");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].label, "read_file a.ts");
        assert_eq!(files[0].count, 2);
        assert_eq!(
            files.iter().map(|row| row.tokens).sum::<u64>(),
            parts.iter().find(|part| part.id == "files").unwrap().tokens
        );
        assert_eq!(items("shell")[0].label, "cargo test");
        assert_eq!(items("tools")[0].label, "read_file");
        let skills: Vec<String> = items("skills").into_iter().map(|row| row.label).collect();
        assert!(skills.contains(&"commit".to_string()) && skills.contains(&"review".to_string()));
    }
}
