//! Tool definitions sent to the model.
//!
//! The names and argument shapes are the contract the React client and the turn loop share.
//! Adding a tool means a schema here and a match arm in `local_turn`.

const PLAN_TOOL_NAMES: &[&str] = &["enter_plan_mode", "exit_plan_mode"];

pub(crate) fn tools_json(include_journey: bool) -> serde_json::Value {
    tools_json_for(include_journey, true)
}

/// Claude chats do not get Grok's plan-mode tools. The gate lives in the client too.
/// `include_journey` is ignored. Journeys are no longer part of the product.
pub(crate) fn tools_json_for(_include_journey: bool, include_plan: bool) -> serde_json::Value {
    let mut tools = base_tools_json();
    if !include_plan {
        if let Some(list) = tools.as_array_mut() {
            list.retain(|tool| {
                tool.get("function")
                    .and_then(|row| row.get("name"))
                    .and_then(|name| name.as_str())
                    .is_none_or(|name| !PLAN_TOOL_NAMES.contains(&name))
            });
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(list) = tools.as_array_mut() {
        let at = list
            .iter()
            .position(|tool| {
                tool.get("function")
                    .and_then(|row| row.get("name"))
                    .and_then(|name| name.as_str())
                    == Some("web_search")
            })
            .map(|index| index + 1)
            .unwrap_or(list.len());
        list.insert(at, browser_tool());
    }
    tools
}

#[cfg(target_os = "macos")]
fn browser_tool() -> serde_json::Value {
    serde_json::json!({
        "type": "function",
        "function": {
            "name": "browser_screenshot",
            "description": "Open an http or https page in a hidden browser and return a screenshot. The picture is shown in the chat. Use this to look at a page, not to read its source. The result also reports redirects, HTTP errors, a blank page, and script errors on local pages.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "http or https link. Omit to reload and recapture the last page this chat captured." },
                    "width": { "type": "number", "description": "Viewport width in points. Defaults to 1280. Clamped to 320–1600." },
                    "height": { "type": "number", "description": "Viewport height in points. Defaults to 800. Clamped to 240–1200." },
                    "settle_ms": { "type": "integer", "description": "Minimum wait after load before the shot, in milliseconds. Defaults to 800. Capped at 5000. The browser then waits a few more seconds for pending requests, images, and animations, or for a blank page to render. 0 skips that." }
                }
            }
        }
    })
}

fn base_tools_json() -> serde_json::Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "list_dir",
                "description": "List files and folders relative to the workspace root.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Relative folder path. Empty for the workspace root." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "grep",
                "description": "Search file contents in the workspace. The pattern is a case-insensitive substring, not a regular expression.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Literal text to find. Matched case-insensitively. Not a regular expression: dots and brackets match themselves." },
                        "path": { "type": "string", "description": "Folder or file relative to the workspace. Empty searches the whole workspace." },
                        "glob": { "type": "string", "description": "Optional file glob, such as *.rs, *.ts, or src/**/*.tsx. * matches any file name, including .ts and .tsx. Empty searches every text file." }
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "glob",
                "description": "Find files and folders by path pattern. Returns workspace-relative paths.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Glob such as **/*.ts or src/**/mod.rs. * stays in one segment. ** crosses folders." },
                        "path": { "type": "string", "description": "Folder relative to the workspace. Empty starts at the workspace root." }
                    },
                    "required": ["pattern"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a UTF-8 text file in the workspace. Optional offset and limit return a 1-based line range.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": twanagent_service::tools::PATH_HELP },
                        "offset": { "type": "integer", "description": "1-based starting line. Omit to start at line 1." },
                        "limit": { "type": "integer", "description": "Max number of lines to return. Omit to read to the end." }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "Create or overwrite a UTF-8 text file in the workspace. Creates parent folders. Send the full contents.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": twanagent_service::tools::PATH_HELP },
                        "contents": { "type": "string" }
                    },
                    "required": ["path", "contents"]
                }
            }
        },
        twanagent_service::tools::edit_file_def(),
        {
            "type": "function",
            "function": {
                "name": "git_status",
                "description": "Show git status for the workspace.",
                "parameters": { "type": "object", "properties": {} }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_diff",
                "description": "Show the git diff. Pass a relative path to limit it to one file. Pass a commit hash to show that commit.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "commit": { "type": "string", "description": "Optional commit hash. Omit for the working tree." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_log",
                "description": "Recent commits for this workspace: hash, author, date, subject.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": { "type": "integer", "description": "How many commits. Defaults to 20, max 80." }
                    }
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "git_commit",
                "description": "Stage the given paths and commit them. Only call this when the user asked to commit. Requires a message.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "message": { "type": "string" },
                        "paths": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Workspace-relative paths to stage. Empty stages everything already listed by git status."
                        }
                    },
                    "required": ["message"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the web for current information. Returns a short answer with source URLs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "The search query. Be specific and include versions or dates when they matter."
                        },
                        "allowed_domains": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Optional domains to limit the search to, at most 5. Omit to search the whole web. Ignored when the user configured a domain policy."
                        }
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_command",
                "description": "Run a shell command in the workspace. End the command with & only when it should keep running after the tool returns.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string" },
                        "description": { "type": "string", "description": "One short sentence shown in the chat, such as \"Run membership UI tests\"." }
                    },
                    "required": ["command", "description"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "spawn_subagent",
                "description": "Start a child agent with its own context. Explore and plan are read-only: they can read and search files, read git history, and search the web, but cannot edit files or run shell commands. Use general-purpose for any task that needs a shell command, such as running a script, tests, or a CLI like gh, even when nothing is changed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": { "type": "string", "description": "Full task prompt for the child." },
                        "description": { "type": "string", "description": "Short 3-5 word label shown in the UI." },
                        "subagent_type": {
                            "type": "string",
                            "enum": ["general-purpose", "explore", "plan"],
                            "description": "explore investigates and plan writes a plan, both without shell commands or edits. general-purpose (the default) can run shell commands and edit."
                        }
                    },
                    "required": ["prompt", "description"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "enter_plan_mode",
                "description": "Switch to plan mode. In plan mode, you can only read the codebase and write a plan. The user approves the plan before you change any code. Use this tool only when the user asks for a plan.",
                "parameters": { "type": "object", "properties": {}, "required": [] }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "exit_plan_mode",
                "description": "Show your plan to the user for approval. Plan mode ends when the user approves the plan.",
                "parameters": { "type": "object", "properties": {}, "required": [] }
            }
        },
        twanagent_service::tools::load_skill_def(),
        {
            "type": "function",
            "function": {
                "name": "todo_write",
                "description": "Create or update the step list shown above the input. Keep at most one item in_progress.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "merge": {
                            "type": "boolean",
                            "description": "If true, merge by id into the current list. If false, replace the list. Defaults to true."
                        },
                        "todos": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "id": { "type": "string" },
                                    "content": { "type": "string" },
                                    "status": {
                                        "type": "string",
                                        "enum": ["pending", "in_progress", "completed", "cancelled"]
                                    }
                                },
                                "required": ["id", "content", "status"]
                            }
                        }
                    },
                    "required": ["todos"]
                }
            }
        }
    ])
}

const SUBAGENT_KEY: &str = "subagent_scope";

/// Marks a round as a subagent's. `without_subagent_denied` reads and drops it.
pub(crate) fn subagent_scope_marker(child_type: &str) -> serde_json::Value {
    serde_json::json!({ SUBAGENT_KEY: child_type })
}

/// The one rule for what a subagent may run. It decides both what is offered and what runs.
pub(crate) fn subagent_denies(child_type: &str, name: &str) -> bool {
    matches!(
        name,
        "spawn_subagent"
            | "update_journey_knowledge"
            | "todo_write"
            | "enter_plan_mode"
            | "exit_plan_mode"
    ) || (subagent_reads_only(child_type)
        && matches!(
            name,
            "write_file"
                | "edit_file"
                | "run_command"
                | "git_commit"
                | "create_chat"
                | "send_prompt"
        ))
}

pub(crate) fn subagent_reads_only(child_type: &str) -> bool {
    child_type == "explore" || child_type == "plan"
}

/// A subagent round only offers the tools its type may run. This has to see the merged
/// list, because the base tools are added after the turn hands over its extras.
pub(crate) fn without_subagent_denied(tools: &mut Vec<serde_json::Value>, extra: &[serde_json::Value]) {
    if let Some(child_type) = extra.iter().find_map(|tool| tool.get(SUBAGENT_KEY)?.as_str()) {
        tools.retain(|tool| {
            let name = tool["function"]["name"].as_str().unwrap_or("");
            !subagent_denies(child_type, name)
        });
    }
}

const SCOPE_KEY: &str = "captain_scope";

/// Marks a round as a captain's or member's. `without_captain_denied` reads and drops it.
pub(crate) fn captain_scope_marker(conversation_id: &str) -> serde_json::Value {
    serde_json::json!({ SCOPE_KEY: conversation_id })
}

/// A captain or member round only offers the tools that role may run.
pub(crate) fn without_captain_denied(tools: &mut Vec<serde_json::Value>, extra: &[serde_json::Value]) {
    if let Some(id) = extra.iter().find_map(|tool| tool.get(SCOPE_KEY)?.as_str()) {
        twanagent_service::captain_runtime::filter_for(id, tools);
    }
}

