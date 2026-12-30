//! Read and create chats stored for a project.
//!
//! A normal project names chats by id. A group names the member alias too, because a chat id
//! is only unique inside one project. `create_chat` can also name any other saved project
//! (see `chat_projects`). The other tools never take a filesystem path.

use std::path::Path;

use serde::Serialize;
use serde_json::{json, Value};

use super::group::GroupLayout;
use super::paths::path_string;
use super::types::Conversation;
use crate::error::{Error, Result};

const TRANSCRIPT_CAP: usize = 24_000;
const TRANSCRIPT_HEAD: usize = 20_000;
const TRANSCRIPT_TAIL: usize = 2_000;

pub const PROMPT_LINE: &str = "Member projects keep their own chats. Call list_chats or read_chat only when another chat is relevant to the request. Do not call them at the start of a conversation. Use create_chat only when the user asked for another chat, or when the request is a separate task that belongs in its own chat. message is that chat's first prompt. To start it outside this group, pass that project's name as alias. Use send_prompt to send a prompt into a chat that already exists. Pass the alias and the id from list_chats. The current chat does not move and does not wait for the reply.";

pub const PROJECT_PROMPT_LINE: &str = "This project has other chats. Call list_chats or read_chat only when another chat is relevant to the request. Do not call them at the start of a conversation. Use create_chat only when the user asked for another chat, or when the request is a separate task that belongs in its own chat. Pass project with the name of another project to start that chat there, with no project group needed. Pass worktree to start that chat on a new branch in that project's worktree folder. Omit worktree to stay in the current checkout. The current chat does not move. Use send_prompt to send a prompt into a chat that already exists, including a chat stored on a linked worktree. Pass the id from list_chats. Pass worktree only when that id is on more than one checkout. The current chat does not move and does not wait for the reply.";

const CREATE_WHEN: &str = "Only call this when the user asked for another chat, or when their request is a separate task that belongs in its own chat. Do not use it for the work already happening in this chat.";

const SEND_WHEN: &str = "Sends a prompt to a chat that already exists and starts that chat. The chat may be on this checkout or on a linked worktree. Pass worktree, the branch name, when that id is on more than one checkout. Do not use this for the current chat, and do not use create_chat when the chat already exists. The current chat does not move and does not wait for the reply. The reply stays in the other chat.";

const READ_WHEN: &str = "Only call this when another chat is relevant to the request. Do not call it at the start of a conversation.";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct ListedChat {
    pub alias: String,
    pub id: String,
    pub title: String,
    pub updated_at: String,
}

pub fn tool_defs() -> Vec<Value> {
    let list_description = format!(
        "List chats that belong to the projects in this group. Returns alias, id, title, and updated time. Does not return messages. Pass an alias to limit the list to one project. Omit it to list every project. {READ_WHEN}"
    );
    let read_description = format!(
        "Read one chat that belongs to a project in this group. Read-only. alias is the project name from list_chats, and id is that chat's id. {READ_WHEN}"
    );
    let create_description = format!(
        "Create a new chat in one project and start it. The project can be in this group or be any other saved project. {CREATE_WHEN} It appears in that project's chat list while it runs. message is the first prompt."
    );
    let send_description = "Send a prompt to an existing chat in one project in this group. Starts that chat. Do not use this for the current chat, and do not use create_chat when the chat already exists. The current chat does not move and does not wait for the reply. The reply stays in the other chat.".to_string();
    json!([
        {
            "type": "function",
            "function": {
                "name": "list_chats",
                "description": list_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "alias": { "type": "string", "description": "Project alias, such as api. Empty lists every project in the group." },
                        "archived": { "type": "boolean", "description": "Include archived chats. Omit to leave them out." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_chat",
                "description": read_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "alias": { "type": "string", "description": "Project alias, such as api." },
                        "id": { "type": "string", "description": "Chat id from list_chats." }
                    },
                    "required": ["alias", "id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "create_chat",
                "description": create_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "alias": { "type": "string", "description": "Project alias, such as api. The name of a saved project outside this group also works." },
                        "title": { "type": "string", "description": "Sidebar title. Omit to use the first line of message." },
                        "message": { "type": "string", "description": "Opening note stored in the new chat." }
                    },
                    "required": ["alias", "message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "send_prompt",
                "description": send_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "alias": { "type": "string", "description": "Project alias from list_chats." },
                        "id": { "type": "string", "description": "Chat id from list_chats." },
                        "message": { "type": "string", "description": "Prompt to send into that chat." }
                    },
                    "required": ["alias", "id", "message"]
                }
            }
        }
    ])
    .as_array()
    .cloned()
    .unwrap_or_default()
}

pub fn project_tool_defs() -> Vec<Value> {
    let list_description = format!(
        "List other chats in this project, including chats stored on a linked worktree. Returns id, title, and updated time. A worktree chat also ends with its branch. Does not return messages. The current chat is omitted. Pass archived to include archived chats. {READ_WHEN}"
    );
    let read_description =
        format!("Read one chat in this project, including a chat stored on a linked worktree. Read-only. id comes from list_chats. Pass worktree, the branch name, when that id is on more than one checkout. {READ_WHEN}");
    let create_description = format!(
        "Create a new chat in this project, or in another project, and start it. {CREATE_WHEN} message is the first prompt. Pass project to start the chat in a different project. No project group is needed. Write message so it stands alone there. Pass worktree to start that chat on a new branch. That name is both the branch and the folder. Omit worktree to stay in the current checkout, or in the main checkout of the other project. The current chat does not move."
    );
    let send_description =
        format!("Send a prompt to an existing chat in this project. {SEND_WHEN}");
    json!([
        {
            "type": "function",
            "function": {
                "name": "list_chats",
                "description": list_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "archived": { "type": "boolean", "description": "Include archived chats. Omit to leave them out." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_chat",
                "description": read_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "Chat id from list_chats." }
                    },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "create_chat",
                "description": create_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string", "description": "Sidebar title. Omit to use the first line of message." },
                        "message": { "type": "string", "description": "Opening note stored in the new chat." },
                        "project": { "type": "string", "description": "Optional name of another local TwanAgent project, such as billing, or its folder path. Omit to stay in this project. An unknown name returns the list of available projects." },
                        "worktree": { "type": "string", "description": "Optional branch. The folder uses the same name. Omit to stay in the current checkout." }
                    },
                    "required": ["message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "send_prompt",
                "description": send_description,
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "Chat id from list_chats." },
                        "message": { "type": "string", "description": "Prompt to send into that chat." },
                        "worktree": { "type": "string", "description": "Branch of the checkout that stores the chat. Omit when the id is on only one checkout." }
                    },
                    "required": ["id", "message"]
                }
            }
        }
    ])
    .as_array()
    .cloned()
    .unwrap_or_default()
}

pub fn list_member_chats(
    data_dir: &Path,
    layout: &GroupLayout,
    alias: &str,
    archived: bool,
) -> Result<String> {
    let rows = member_rows(data_dir, layout, alias, archived)?;
    if rows.is_empty() {
        return Ok("No chats.".into());
    }
    let mut lines = Vec::new();
    for row in rows {
        lines.push(format!(
            "{}\t{}\t{}\t{}",
            row.alias,
            row.id,
            one_line(&row.title),
            row.updated_at
        ));
    }
    Ok(lines.join("\n"))
}

pub struct CreatedChat {
    pub alias: String,
    pub workspace: String,
    pub summary: super::types::ConversationSummary,
}

pub fn create_member_chat(
    data_dir: &Path,
    layout: &GroupLayout,
    alias: &str,
    title: &str,
    message: &str,
    model: &str,
    effort: &str,
    context_window: Option<u64>,
    permission: &str,
    provider_account: &str,
) -> Result<CreatedChat> {
    let member = require_member(layout, alias)?;
    let key = path_string(&member.path);
    save_new_chat(
        data_dir,
        &key,
        &member.alias,
        title,
        message,
        model,
        effort,
        context_window,
        permission,
        provider_account,
    )
}

/// Chats stored for one project that is not a group. `current_id` is left off the list.
pub fn list_project_chats(
    data_dir: &Path,
    workspace: &str,
    archived: bool,
    current_id: &str,
) -> Result<String> {
    let rows = project_rows(data_dir, workspace, archived, current_id)?;
    if rows.is_empty() {
        return Ok("No chats.".into());
    }
    let mut lines = Vec::new();
    for row in rows {
        lines.push(format!(
            "{}\t{}\t{}",
            row.id,
            one_line(&row.title),
            row.updated_at
        ));
    }
    Ok(lines.join("\n"))
}

pub fn read_project_chat(data_dir: &Path, workspace: &str, id: &str) -> Result<String> {
    let conversation = load_project_chat(data_dir, workspace, id)?;
    Ok(cap_transcript(&render_chat("", &conversation)))
}

pub struct PromptedChat {
    pub created: CreatedChat,
    pub messages: Vec<Value>,
}

/// Add a user prompt to a chat that already exists. The sidebar clock stays put
/// until that chat's reply finishes.
pub fn prompt_project_chat(
    data_dir: &Path,
    workspace: &str,
    id: &str,
    message: &str,
    current_id: &str,
) -> Result<PromptedChat> {
    let workspace = workspace.trim();
    if workspace.is_empty() {
        return Err(Error::Other("project path is empty".into()));
    }
    prompt_saved_chat(data_dir, workspace, "", id, message, current_id)
}

pub fn prompt_member_chat(
    data_dir: &Path,
    layout: &GroupLayout,
    alias: &str,
    id: &str,
    message: &str,
    current_id: &str,
) -> Result<PromptedChat> {
    let member = require_member(layout, alias)?;
    let key = path_string(&member.path);
    prompt_saved_chat(data_dir, &key, &member.alias, id, message, current_id)
}

fn prompt_saved_chat(
    data_dir: &Path,
    workspace: &str,
    alias: &str,
    id: &str,
    message: &str,
    current_id: &str,
) -> Result<PromptedChat> {
    let message = message.trim();
    if message.is_empty() {
        return Err(Error::Other("message is empty".into()));
    }
    let id = id.trim();
    if id.is_empty() {
        return Err(Error::Other("chat id is empty".into()));
    }
    if !current_id.trim().is_empty() && current_id.trim() == id {
        return Err(Error::Other("that is this chat".into()));
    }
    let mut conversation = load_project_chat(data_dir, workspace, id)?;
    if conversation.archived {
        return Err(Error::Other("that chat is archived".into()));
    }
    conversation
        .messages
        .push(json!({ "role": "user", "content": message }));
    super::conv::with_store(data_dir, workspace, |conn| {
        crate::store::save_conversation(conn, &conversation)
    })?;
    let _ = super::conv::index_saved_conversation(data_dir, workspace, &conversation.id);
    let summary = super::conv::with_store(data_dir, workspace, |conn| {
        crate::store::conversation_summary(conn, &conversation.id)
    })?;
    Ok(PromptedChat {
        created: CreatedChat {
            alias: alias.to_string(),
            workspace: workspace.to_string(),
            summary,
        },
        messages: conversation.messages,
    })
}

pub fn create_project_chat(
    data_dir: &Path,
    workspace: &str,
    title: &str,
    message: &str,
    model: &str,
    effort: &str,
    context_window: Option<u64>,
    permission: &str,
    provider_account: &str,
) -> Result<CreatedChat> {
    let workspace = workspace.trim();
    if workspace.is_empty() {
        return Err(Error::Other("project path is empty".into()));
    }
    save_new_chat(
        data_dir,
        workspace,
        "",
        title,
        message,
        model,
        effort,
        context_window,
        permission,
        provider_account,
    )
}

fn save_new_chat(
    data_dir: &Path,
    workspace: &str,
    alias: &str,
    title: &str,
    message: &str,
    model: &str,
    effort: &str,
    context_window: Option<u64>,
    permission: &str,
    provider_account: &str,
) -> Result<CreatedChat> {
    let message = message.trim();
    if message.is_empty() {
        return Err(Error::Other("message is empty".into()));
    }
    let title = chat_title(title, message);
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let id = uuid::Uuid::new_v4().to_string();
    let conversation = Conversation {
        id: id.clone(),
        title: title.clone(),
        created_at: now.clone(),
        updated_at: now,
        kind: "chat".into(),
        messages: vec![json!({ "role": "user", "content": message })],
        context_usage: None,
        compaction: None,
        journey_id: None,
        sort_order: 0,
        effort: nonempty(effort),
        model: nonempty(model),
        models_used: Vec::new(),
        context_window: context_window.filter(|value| *value > 0),
        permission: nonempty(permission),
        archived: false,
        instructions: String::new(),
        parent_id: None,
        provider_account: named_provider_account(provider_account),
    };
    super::conv::with_store(data_dir, workspace, |conn| {
        crate::store::save_conversation(conn, &conversation)
    })?;
    let _ = super::conv::index_saved_conversation(data_dir, workspace, &id);
    let summary = super::conv::with_store(data_dir, workspace, |conn| {
        crate::store::conversation_summary(conn, &id)
    })?;
    Ok(CreatedChat {
        alias: alias.to_string(),
        workspace: workspace.to_string(),
        summary,
    })
}

fn project_rows(
    data_dir: &Path,
    workspace: &str,
    archived: bool,
    current_id: &str,
) -> Result<Vec<ListedChat>> {
    let workspace = workspace.trim();
    if workspace.is_empty() {
        return Err(Error::Other("project path is empty".into()));
    }
    let current_id = current_id.trim();
    let _ = super::conv::import_conversations_json(data_dir, workspace);
    let summaries = super::conv::with_store(
        data_dir,
        workspace,
        crate::store::list_conversation_summaries,
    )?;
    let mut rows = Vec::new();
    for summary in summaries {
        if summary.archived && !archived {
            continue;
        }
        if !current_id.is_empty() && summary.id == current_id {
            continue;
        }
        rows.push(ListedChat {
            alias: String::new(),
            id: summary.id,
            title: summary.title,
            updated_at: summary.updated_at,
        });
    }
    rows.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(rows)
}

fn load_project_chat(data_dir: &Path, workspace: &str, id: &str) -> Result<Conversation> {
    let workspace = workspace.trim();
    if workspace.is_empty() {
        return Err(Error::Other("project path is empty".into()));
    }
    let id = id.trim();
    if id.is_empty() {
        return Err(Error::Other("chat id is empty".into()));
    }
    match super::conv::with_store(data_dir, workspace, |conn| {
        crate::store::get_conversation(conn, id)
    }) {
        Ok(conversation) => Ok(conversation),
        Err(Error::NotFound(_)) => Err(Error::Other(format!("no chat {id} in this project"))),
        Err(err) => Err(err),
    }
}

fn named_provider_account(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() || value == "default" {
        None
    } else {
        Some(value.to_string())
    }
}

fn nonempty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn chat_title(title: &str, message: &str) -> String {
    let given = one_line(title.trim());
    let source = if given.is_empty() {
        one_line(message)
    } else {
        given
    };
    let trimmed = source.trim();
    let title: String = trimmed.chars().take(80).collect();
    if title.is_empty() {
        "New chat".into()
    } else {
        title
    }
}

pub fn read_member_chat(
    data_dir: &Path,
    layout: &GroupLayout,
    alias: &str,
    id: &str,
) -> Result<String> {
    let member = require_member(layout, alias)?;
    let id = id.trim();
    if id.is_empty() {
        return Err(Error::Other("chat id is empty".into()));
    }
    let key = path_string(&member.path);
    let conversation = match super::conv::with_store(data_dir, &key, |conn| {
        crate::store::get_conversation(conn, id)
    }) {
        Ok(conversation) => conversation,
        Err(Error::NotFound(_)) => {
            return Err(Error::Other(format!("no chat {id} in {}", member.alias)))
        }
        Err(err) => return Err(err),
    };
    Ok(cap_transcript(&render_chat(&member.alias, &conversation)))
}

fn member_rows(
    data_dir: &Path,
    layout: &GroupLayout,
    alias: &str,
    archived: bool,
) -> Result<Vec<ListedChat>> {
    let alias = alias.trim();
    let members: Vec<_> = if alias.is_empty() {
        layout.members.iter().collect()
    } else {
        vec![require_member(layout, alias)?]
    };
    let mut rows = Vec::new();
    for member in members {
        let key = path_string(&member.path);
        let _ = super::conv::import_conversations_json(data_dir, &key);
        let summaries =
            super::conv::with_store(data_dir, &key, crate::store::list_conversation_summaries)?;
        for summary in summaries {
            if summary.archived && !archived {
                continue;
            }
            rows.push(ListedChat {
                alias: member.alias.clone(),
                id: summary.id,
                title: summary.title,
                updated_at: summary.updated_at,
            });
        }
    }
    rows.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.alias.cmp(&b.alias))
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(rows)
}

pub fn has_member(layout: &GroupLayout, alias: &str) -> bool {
    require_member(layout, alias).is_ok()
}

fn require_member<'a>(
    layout: &'a GroupLayout,
    alias: &str,
) -> Result<&'a super::group::GroupMember> {
    let alias = alias.trim();
    if alias.is_empty() {
        return Err(Error::Other("name the project alias".into()));
    }
    layout
        .members
        .iter()
        .find(|member| member.alias.eq_ignore_ascii_case(alias))
        .ok_or_else(|| Error::Other(format!("no project named {alias} in this group")))
}

fn render_chat(alias: &str, conversation: &Conversation) -> String {
    let mut out = if alias.is_empty() {
        format!("{}\n{}", conversation.id, conversation.title)
    } else {
        format!("{alias} {}\n{}", conversation.id, conversation.title)
    };
    if conversation.archived {
        out.push_str("\narchived");
    }
    out.push_str(&format!("\nupdated {}\n", conversation.updated_at));
    if conversation.messages.is_empty() {
        out.push_str("\nNo messages.");
        return out;
    }
    for message in &conversation.messages {
        out.push('\n');
        out.push_str(&render_message(message));
        out.push('\n');
    }
    out
}

fn render_message(message: &Value) -> String {
    let role = message
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("message");
    let mut body = content_text(message.get("content"));
    if let Some(reasoning) = message
        .get("reasoning")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        if !body.is_empty() {
            body.push('\n');
        }
        body.push_str("reasoning:\n");
        body.push_str(reasoning);
    }
    if message
        .get("images")
        .and_then(Value::as_array)
        .is_some_and(|rows| !rows.is_empty())
    {
        if !body.is_empty() {
            body.push('\n');
        }
        body.push_str("image attached");
    }
    if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            let name = call
                .get("function")
                .and_then(|row| row.get("name"))
                .and_then(Value::as_str)
                .or_else(|| call.get("name").and_then(Value::as_str))
                .unwrap_or("tool");
            if !body.is_empty() {
                body.push('\n');
            }
            body.push_str("tool: ");
            body.push_str(name);
        }
    }
    format!("{role}:\n{body}")
}

fn one_line(text: &str) -> String {
    text.replace(['\t', '\n', '\r'], " ")
}

fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                part.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| part.as_str())
                    .map(str::to_string)
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn cap_transcript(text: &str) -> String {
    let len = text.chars().count();
    if len <= TRANSCRIPT_CAP {
        return text.to_string();
    }
    let head: String = text.chars().take(TRANSCRIPT_HEAD).collect();
    let tail: String = text.chars().skip(len - TRANSCRIPT_TAIL).collect();
    let omitted = len - TRANSCRIPT_HEAD - TRANSCRIPT_TAIL;
    format!("{head}\n… omitted {omitted} characters …\n{tail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::group::create_group;
    use std::fs;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn chat(id: &str, title: &str, updated: &str, body: &str, archived: bool) -> Conversation {
        Conversation {
            id: id.into(),
            title: title.into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: updated.into(),
            kind: "chat".into(),
            messages: vec![json!({ "role": "user", "content": body })],
            context_usage: None,
            compaction: None,
            journey_id: None,
            sort_order: 0,
            effort: None,
            model: None,
            models_used: Vec::new(),
            context_window: None,
            permission: None,
            archived,
            instructions: String::new(),
            parent_id: None,
            provider_account: None,
        }
    }

    fn save(data_dir: &Path, workspace: &Path, conversation: &Conversation) {
        let key = path_string(workspace);
        super::super::conv::with_store(data_dir, &key, |conn| {
            crate::store::save_conversation(conn, conversation)
        })
        .unwrap();
    }

    fn grouped() -> (
        tempfile::TempDir,
        tempfile::TempDir,
        tempfile::TempDir,
        tempfile::TempDir,
        GroupLayout,
    ) {
        let data = temp_dir();
        let projects = temp_dir();
        let api_root = temp_dir();
        let web_root = temp_dir();
        let api = api_root.path().join("api");
        let web = web_root.path().join("web");
        fs::create_dir(&api).unwrap();
        fs::create_dir(&web).unwrap();
        let created = create_group(data.path(), projects.path(), "apps", &[api, web]).unwrap();
        let layout = crate::workspace::group::layout(std::path::Path::new(&created.path)).unwrap();
        (data, projects, api_root, web_root, layout)
    }

    #[test]
    fn list_and_read_stay_inside_the_named_project() {
        let (data, _projects, _api_root, _web_root, layout) = grouped();
        let api = layout
            .members
            .iter()
            .find(|member| member.alias == "api")
            .unwrap();
        let web = layout
            .members
            .iter()
            .find(|member| member.alias == "web")
            .unwrap();
        save(
            data.path(),
            &api.path,
            &chat(
                "shared",
                "Api login",
                "2026-02-02T00:00:00Z",
                "api token check",
                false,
            ),
        );
        save(
            data.path(),
            &web.path,
            &chat(
                "shared",
                "Web login",
                "2026-03-03T00:00:00Z",
                "web token check",
                false,
            ),
        );
        save(
            data.path(),
            &web.path,
            &chat(
                "old",
                "Old web",
                "2026-01-01T00:00:00Z",
                "archived body",
                true,
            ),
        );
        save(
            data.path(),
            &layout.root,
            &chat(
                "group-chat",
                "Group only",
                "2026-04-04T00:00:00Z",
                "not a member",
                false,
            ),
        );

        let listed = list_member_chats(data.path(), &layout, "", false).unwrap();
        assert!(listed.contains("web\tshared\tWeb login"), "{listed}");
        assert!(listed.contains("api\tshared\tApi login"), "{listed}");
        assert!(!listed.contains("Old web"), "{listed}");
        assert!(!listed.contains("Group only"), "{listed}");
        assert!(!listed.contains("api token"), "{listed}");

        let only_api = list_member_chats(data.path(), &layout, "api", false).unwrap();
        assert!(only_api.contains("Api login"), "{only_api}");
        assert!(!only_api.contains("Web login"), "{only_api}");

        let with_archived = list_member_chats(data.path(), &layout, "web", true).unwrap();
        assert!(with_archived.contains("Old web"), "{with_archived}");

        let api_text = read_member_chat(data.path(), &layout, "api", "shared").unwrap();
        assert!(api_text.contains("api token check"), "{api_text}");
        assert!(!api_text.contains("web token check"), "{api_text}");
        let web_text = read_member_chat(data.path(), &layout, "web", "shared").unwrap();
        assert!(web_text.contains("web token check"), "{web_text}");
        let mut reasoned = chat("note", "Line\nbreak", "2026-02-01T00:00:00Z", "seen", false);
        reasoned.messages[0]
            .as_object_mut()
            .unwrap()
            .insert("reasoning".into(), json!("thought about it"));
        save(data.path(), &api.path, &reasoned);
        let note = read_member_chat(data.path(), &layout, "api", "note").unwrap();
        assert!(note.contains("reasoning:\nthought about it"), "{note}");
        let titles = list_member_chats(data.path(), &layout, "api", false).unwrap();
        assert!(titles.contains("Line break"), "{titles}");
        assert!(!titles.contains("Line\nbreak"), "{titles}");
        assert!(read_member_chat(data.path(), &layout, "api", "old").is_err());
        let created = create_member_chat(
            data.path(),
            &layout,
            "web",
            "Handoff\nplan",
            "Look at the login page.",
            "grok-4.6",
            "high",
            Some(512_000),
            "approve-all",
            "",
        )
        .unwrap();
        assert_eq!(created.alias, "web");
        assert_eq!(created.summary.title, "Handoff plan");
        let after = list_member_chats(data.path(), &layout, "web", false).unwrap();
        assert!(
            after.contains(&format!("web\t{}\tHandoff plan", created.summary.id)),
            "{after}"
        );
        let note = read_member_chat(data.path(), &layout, "web", &created.summary.id).unwrap();
        assert!(note.contains("Look at the login page."), "{note}");
        let group_only = list_member_chats(data.path(), &layout, "", false).unwrap();
        assert!(!group_only.contains("Group only"), "{group_only}");
        assert!(create_member_chat(
            data.path(),
            &layout,
            "missing",
            "Nope",
            "text",
            "",
            "",
            None,
            "",
            "",
        )
        .is_err());
        assert!(
            create_member_chat(data.path(), &layout, "api", "Nope", "  ", "", "", None, "", "")
                .is_err()
        );
        assert!(read_member_chat(data.path(), &layout, "missing", "shared").is_err());
        assert!(list_member_chats(data.path(), &layout, "missing", false).is_err());
    }

    #[test]
    fn a_long_transcript_keeps_the_start_and_the_end() {
        let (data, _projects, _api_root, _web_root, layout) = grouped();
        let api = layout
            .members
            .iter()
            .find(|member| member.alias == "api")
            .unwrap();
        let body = "x".repeat(30_000);
        save(
            data.path(),
            &api.path,
            &chat("long", "Long", "2026-02-02T00:00:00Z", &body, false),
        );
        let text = read_member_chat(data.path(), &layout, "api", "long").unwrap();
        assert!(text.contains("omitted"), "{text}");
        assert!(text.chars().count() < 30_000);
        assert!(text.starts_with("api long"));
        assert!(text.trim_end().ends_with('x'));
    }

    fn tool_named<'a>(tools: &'a [Value], name: &str) -> &'a Value {
        tools
            .iter()
            .find(|tool| tool.pointer("/function/name").and_then(Value::as_str) == Some(name))
            .unwrap_or_else(|| panic!("missing {name}"))
    }

    fn required_names(tool: &Value) -> Vec<&str> {
        tool.pointer("/function/parameters/required")
            .and_then(Value::as_array)
            .map(|rows| rows.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    }

    #[test]
    fn a_normal_project_lists_and_reads_its_other_chats() {
        let data = temp_dir();
        let project = temp_dir();
        let key = path_string(project.path());
        save(
            data.path(),
            project.path(),
            &chat(
                "current",
                "This chat",
                "2026-04-04T00:00:00Z",
                "mine",
                false,
            ),
        );
        save(
            data.path(),
            project.path(),
            &chat(
                "other",
                "Login\nbug",
                "2026-03-03T00:00:00Z",
                "token check",
                false,
            ),
        );
        save(
            data.path(),
            project.path(),
            &chat(
                "old",
                "Old note",
                "2026-01-01T00:00:00Z",
                "archived body",
                true,
            ),
        );

        let listed = list_project_chats(data.path(), &key, false, "current").unwrap();
        assert!(listed.contains("other\tLogin bug\t"), "{listed}");
        assert!(!listed.contains("This chat"), "{listed}");
        assert!(!listed.contains("Old note"), "{listed}");
        assert!(!listed.contains("token check"), "{listed}");
        assert!(!listed.contains("api\t"), "{listed}");

        let with_archived = list_project_chats(data.path(), &key, true, "current").unwrap();
        assert!(with_archived.contains("Old note"), "{with_archived}");
        assert!(!with_archived.contains("This chat"), "{with_archived}");

        let text = read_project_chat(data.path(), &key, "other").unwrap();
        assert!(text.starts_with("other\n"), "{text}");
        assert!(text.contains("token check"), "{text}");
        assert!(read_project_chat(data.path(), &key, "missing").is_err());
        assert!(read_project_chat(data.path(), &key, "  ").is_err());
    }

    #[test]
    fn a_normal_project_can_create_a_chat() {
        let data = temp_dir();
        let project = temp_dir();
        let key = path_string(project.path());
        let created = create_project_chat(
            data.path(),
            &key,
            "Handoff\nplan",
            "Look at the login page.",
            "grok-4.6",
            "high",
            Some(512_000),
            "approve-all",
            "",
        )
        .unwrap();
        assert!(created.alias.is_empty());
        assert_eq!(created.workspace, key);
        assert_eq!(created.summary.title, "Handoff plan");
        assert_eq!(created.summary.model.as_deref(), Some("grok-4.6"));
        let listed = list_project_chats(data.path(), &key, false, "not-this").unwrap();
        assert!(
            listed.contains(&format!("{}\tHandoff plan", created.summary.id)),
            "{listed}"
        );
        let note = read_project_chat(data.path(), &key, &created.summary.id).unwrap();
        assert!(note.contains("Look at the login page."), "{note}");
        assert!(create_project_chat(data.path(), &key, "Nope", "  ", "", "", None, "", "").is_err());
    }

    #[test]
    fn a_prompt_is_added_to_an_existing_chat() {
        let data = temp_dir();
        let project = temp_dir();
        let key = path_string(project.path());
        save(
            data.path(),
            project.path(),
            &chat(
                "other",
                "Login bug",
                "2026-03-03T00:00:00Z",
                "token check",
                false,
            ),
        );
        let prompted = prompt_project_chat(
            data.path(),
            &key,
            "other",
            "Check the token again.",
            "current",
        )
        .unwrap();
        assert_eq!(prompted.created.summary.id, "other");
        assert_eq!(prompted.created.summary.title, "Login bug");
        assert_eq!(prompted.created.summary.updated_at, "2026-03-03T00:00:00Z");
        assert_eq!(prompted.messages.len(), 2);
        let text = read_project_chat(data.path(), &key, "other").unwrap();
        assert!(text.contains("token check"), "{text}");
        assert!(text.contains("Check the token again."), "{text}");
        let listed = list_project_chats(data.path(), &key, false, "current").unwrap();
        assert!(
            listed.contains("other\tLogin bug\t2026-03-03T00:00:00Z"),
            "{listed}"
        );
    }

    #[test]
    fn a_prompt_does_not_land_in_the_wrong_chat() {
        let data = temp_dir();
        let project = temp_dir();
        let key = path_string(project.path());
        save(
            data.path(),
            project.path(),
            &chat(
                "other",
                "Login bug",
                "2026-03-03T00:00:00Z",
                "token check",
                false,
            ),
        );
        save(
            data.path(),
            project.path(),
            &chat(
                "old",
                "Old note",
                "2026-01-01T00:00:00Z",
                "archived body",
                true,
            ),
        );
        let empty = prompt_project_chat(data.path(), &key, "other", "  ", "current");
        assert!(empty.is_err(), "a blank prompt is not a message");
        let missing = prompt_project_chat(data.path(), &key, "missing", "hello", "current");
        assert!(missing.is_err());
        let itself = prompt_project_chat(data.path(), &key, "other", "hello", "other");
        assert!(itself.is_err(), "a chat cannot prompt itself");
        let archived = prompt_project_chat(data.path(), &key, "old", "hello", "current");
        assert!(archived.is_err(), "an archived chat stays archived");
        let text = read_project_chat(data.path(), &key, "other").unwrap();
        assert!(!text.contains("hello"), "{text}");
    }

    #[test]
    fn project_chat_tools_do_not_ask_for_an_alias() {
        let tools = project_tool_defs();
        let names: Vec<_> = tools
            .iter()
            .filter_map(|tool| tool.pointer("/function/name").and_then(Value::as_str))
            .collect();
        assert_eq!(
            names,
            vec!["list_chats", "read_chat", "create_chat", "send_prompt"]
        );
        let send = tool_named(&tools, "send_prompt");
        let send_description = send
            .pointer("/function/description")
            .and_then(Value::as_str)
            .unwrap();
        assert!(
            send_description.contains("existing chat"),
            "{send_description}"
        );
        assert!(
            send_description.contains("does not wait"),
            "{send_description}"
        );
        let send_required = required_names(send);
        assert!(send_required.contains(&"id"), "{send_required:?}");
        assert!(send_required.contains(&"message"), "{send_required:?}");
        assert!(!send_required.contains(&"alias"), "{send_required:?}");
        assert!(PROJECT_PROMPT_LINE.contains("send_prompt"));
        let create = tool_named(&tools, "create_chat");
        let description = create
            .pointer("/function/description")
            .and_then(Value::as_str)
            .unwrap();
        assert!(
            description.contains("user asked for another chat"),
            "{description}"
        );
        assert!(description.contains("separate task"), "{description}");
        let required = required_names(create);
        assert!(required.contains(&"message"), "{required:?}");
        assert!(!required.contains(&"alias"), "{required:?}");
        let read_required = required_names(tool_named(&tools, "read_chat"));
        assert_eq!(read_required, vec!["id"]);
        assert!(PROJECT_PROMPT_LINE.contains("list_chats"));
        assert!(PROJECT_PROMPT_LINE.contains("only when another chat is relevant"));
        assert!(PROJECT_PROMPT_LINE.contains("Do not call them at the start of a conversation"));
        assert!(!PROJECT_PROMPT_LINE.contains("Use list_chats and read_chat to read them"));
        assert!(PROJECT_PROMPT_LINE.contains("user asked for another chat"));
        let list = tool_named(&tools, "list_chats");
        let list_description = list
            .pointer("/function/description")
            .and_then(Value::as_str)
            .unwrap();
        assert!(
            list_description.contains("Do not call it at the start of a conversation"),
            "{list_description}"
        );
    }

    #[test]
    fn group_create_chat_says_when_to_use_it() {
        let group_tools = tool_defs();
        let create = tool_named(&group_tools, "create_chat");
        let description = create
            .pointer("/function/description")
            .and_then(Value::as_str)
            .unwrap();
        assert!(
            description.contains("user asked for another chat"),
            "{description}"
        );
        assert!(description.contains("separate task"), "{description}");
        assert!(PROMPT_LINE.contains("user asked for another chat"));
        assert!(PROMPT_LINE.contains("Do not call them at the start of a conversation"));
        assert!(!PROMPT_LINE.contains("Use list_chats and read_chat to read them"));
        let required = required_names(create);
        assert!(required.contains(&"alias"), "{required:?}");
        assert!(required.contains(&"message"), "{required:?}");
        let send = tool_named(&group_tools, "send_prompt");
        let send_required = required_names(send);
        assert!(send_required.contains(&"alias"), "{send_required:?}");
        assert!(send_required.contains(&"id"), "{send_required:?}");
        assert!(send_required.contains(&"message"), "{send_required:?}");
        assert!(PROMPT_LINE.contains("send_prompt"));
        assert!(
            create
                .pointer("/function/parameters/properties/worktree")
                .is_none(),
            "a group has no single checkout to branch"
        );
    }

    #[test]
    fn create_chat_can_name_a_worktree() {
        let tools = project_tool_defs();
        let create = tool_named(&tools, "create_chat");
        let description = create
            .pointer("/function/description")
            .and_then(Value::as_str)
            .unwrap();
        assert!(
            description.contains("branch and the folder"),
            "{description}"
        );
        assert!(description.contains("current checkout"), "{description}");
        assert!(description.contains("does not move"), "{description}");
        assert!(
            create
                .pointer("/function/parameters/properties/worktree")
                .is_some(),
            "create_chat needs an optional worktree name"
        );
        let hint = create
            .pointer("/function/parameters/properties/worktree/description")
            .and_then(Value::as_str)
            .unwrap_or("");
        assert!(hint.contains("branch"), "{hint}");
        let required = required_names(create);
        assert!(required.contains(&"message"), "{required:?}");
        assert!(!required.contains(&"worktree"), "{required:?}");
        assert!(PROJECT_PROMPT_LINE.contains("worktree"));
        assert!(PROJECT_PROMPT_LINE.contains("current checkout"));
    }

    #[test]
    fn create_chat_can_name_another_project() {
        let tools = project_tool_defs();
        let create = tool_named(&tools, "create_chat");
        assert!(create
            .pointer("/function/parameters/properties/project")
            .is_some());
        assert!(!required_names(create).contains(&"project"));
        assert!(PROJECT_PROMPT_LINE.contains("Pass project"));
    }
}
