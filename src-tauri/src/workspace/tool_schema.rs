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
            "description": "Open an http or https page in a hidden browser and return a screenshot. The picture is shown in the chat. Use this to look at a page, not to read its source.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "http or https link. Omit to recapture the page already open." },
                    "width": { "type": "number", "description": "Viewport width in points. Defaults to 1280. Clamped to 320–1600." },
                    "height": { "type": "number", "description": "Viewport height in points. Defaults to 800. Clamped to 240–1200." },
                    "settle_ms": { "type": "integer", "description": "Wait after load before the shot, in milliseconds. Defaults to 800. Capped at 5000." }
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
                        "path": { "type": "string" },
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
                "description": "Create or overwrite a UTF-8 text file in the workspace. Creates parent folders. Send the full contents. Do not copy an earlier write_file call; history keeps only the path.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "contents": { "type": "string" }
                    },
                    "required": ["path", "contents"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "edit_file",
                "description": "Replace one unique occurrence of old_string with new_string in a file. Send the exact text. Do not copy an earlier edit_file call; history keeps only the path.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "old_string": { "type": "string" },
                        "new_string": { "type": "string" }
                    },
                    "required": ["path", "old_string", "new_string"]
                }
            }
        },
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
                "description": "Start a child agent with its own context. Explore cannot edit files. Plan writes a plan. General-purpose may edit.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": { "type": "string", "description": "Full task prompt for the child." },
                        "description": { "type": "string", "description": "Short 3-5 word label shown in the UI." },
                        "subagent_type": {
                            "type": "string",
                            "enum": ["general-purpose", "explore", "plan"],
                            "description": "explore investigates, plan writes a plan, general-purpose can edit."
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
        {
            "type": "function",
            "function": {
                "name": "load_skill",
                "description": "Read one enabled skill's instructions. Call this before following a skill named in the system prompt.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Skill name from the system prompt." }
                    },
                    "required": ["name"]
                }
            }
        },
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

/// Tools only a captain turn is offered. Members do the editing.
pub(crate) fn captain_tools() -> Vec<serde_json::Value> {
    vec![
        serde_json::json!({
            "type": "function",
            "function": {
                "name": "assign",
                "description": "Hand work to a team member and return immediately. They work in the background and post in this conversation. role is scout (read and search), builder (edit files and run commands), or reviewer (read the result and report problems). Two members can run at once. Reply to the user after this returns. Do not wait.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "role": { "type": "string", "enum": ["scout", "builder", "reviewer"] },
                        "task": { "type": "string", "description": "What the member should do. Include what earlier members already reported." },
                        "name": { "type": "string", "description": "Optional display name. Defaults to the role title." }
                    },
                    "required": ["role", "task"]
                }
            }
        }),
        serde_json::json!({
            "type": "function",
            "function": {
                "name": "stop_member",
                "description": "Stop a member who is still working. Pass the name you assigned, such as Scout. Do not call this just because the user sent another message. Call it only when they want that work stopped or replaced.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Member name or id." }
                    },
                    "required": ["name"]
                }
            }
        }),
        serde_json::json!({
            "type": "function",
            "function": {
                "name": "ask_user",
                "description": "Ask the user when only a person can decide. options are buttons. Leave options empty when they should type the answer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "question": { "type": "string" },
                        "options": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["question"]
                }
            }
        }),
    ]
}

/// A captain round offers assign. Hide the tools a lead must not run.
pub(crate) fn without_captain_denied(tools: &mut Vec<serde_json::Value>) {
    let captain = tools
        .iter()
        .any(|tool| tool_function_name(tool) == "assign");
    if !captain {
        return;
    }
    tools.retain(|tool| {
        !matches!(
            tool_function_name(tool),
            "write_file"
                | "edit_file"
                | "git_commit"
                | "spawn_subagent"
                | "todo_write"
                | "enter_plan_mode"
                | "exit_plan_mode"
                | "create_chat"
                | "send_prompt"
        )
    });
}

fn tool_function_name(tool: &serde_json::Value) -> &str {
    tool.get("function")
        .and_then(|row| row.get("name"))
        .and_then(|name| name.as_str())
        .unwrap_or("")
}
