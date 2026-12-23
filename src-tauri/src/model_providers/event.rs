use serde::{Deserialize, Serialize};

use crate::workspace::types::{DevChatUsage, DevToolCall};

/// Signed thinking that must be replayed unchanged. Only Anthropic emits it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThinkingBlock {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub thinking: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub signature: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub data: String,
}

/// One piece of a provider stream, after that provider has parsed its own wire format.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamPiece {
    /// A Claude text block opened. Its text follows as `Delta`.
    TextStart {
        index: u32,
    },
    Delta(String),
    Reasoning(String),
    /// `u64::MAX` means "keep the previous count" for that side.
    /// Cache counts are already folded into `prompt_tokens`.
    Usage {
        prompt_tokens: u64,
        completion_tokens: u64,
        cache_read_tokens: u64,
        cache_creation_tokens: u64,
    },
    ToolStart {
        index: u32,
        id: String,
        name: String,
    },
    ToolDelta {
        index: u32,
        partial: String,
    },
    ThinkingStart {
        index: u32,
    },
    RedactedThinking {
        index: u32,
        data: String,
    },
    ThinkingSignature {
        index: u32,
        signature: String,
    },
    /// Output items to replay, in arrival order.
    ReasoningItem(serde_json::Value),
    /// The provider finished this chunk with an error and no usable reply.
    Failed(String),
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenTool {
    pub index: u32,
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ToolAccum {
    pub(crate) rows: Vec<OpenTool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OpenThinking {
    index: u32,
    redacted: bool,
    thinking: String,
    signature: String,
    data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ThinkingAccum {
    rows: Vec<OpenThinking>,
}

pub fn merge_usage(
    prev: Option<(u64, u64)>,
    prompt_tokens: u64,
    completion_tokens: u64,
) -> (u64, u64) {
    let (prev_prompt, prev_completion) = prev.unwrap_or((0, 0));
    (
        if prompt_tokens == u64::MAX {
            prev_prompt
        } else {
            prompt_tokens
        },
        if completion_tokens == u64::MAX {
            prev_completion
        } else {
            completion_tokens
        },
    )
}

pub fn apply_tool(tools: &mut ToolAccum, piece: &StreamPiece) {
    match piece {
        StreamPiece::ToolStart { index, id, name } => {
            if let Some(row) = tools.rows.iter_mut().find(|row| row.index == *index) {
                if !id.is_empty() {
                    row.id = id.clone();
                }
                if !name.is_empty() {
                    row.name = name.clone();
                }
                return;
            }
            tools.rows.push(OpenTool {
                index: *index,
                id: id.clone(),
                name: name.clone(),
                arguments: String::new(),
            });
        }
        StreamPiece::ToolDelta { index, partial } => {
            if let Some(row) = tools.rows.iter_mut().find(|row| row.index == *index) {
                row.arguments.push_str(partial);
                return;
            }
            tools.rows.push(OpenTool {
                index: *index,
                id: String::new(),
                name: String::new(),
                arguments: partial.clone(),
            });
        }
        _ => {}
    }
}

/// Each named tool block's content index and the id `finished_tools` gives it.
pub fn tool_ids(tools: &ToolAccum) -> Vec<(u32, String)> {
    finished_tool_rows_indexed(tools)
        .into_iter()
        .map(|(index, call)| (index, call.id))
        .collect()
}

pub fn finished_tools(tools: &ToolAccum) -> Vec<DevToolCall> {
    finished_tool_rows_indexed(tools)
        .into_iter()
        .map(|(_, call)| call)
        .collect()
}

fn finished_tool_rows_indexed(tools: &ToolAccum) -> Vec<(u32, DevToolCall)> {
    let mut rows = tools.rows.clone();
    rows.sort_by_key(|row| row.index);
    rows.into_iter()
        .filter(|row| !row.name.is_empty())
        .map(|row| {
            (
                row.index,
                DevToolCall {
                    id: if row.id.is_empty() {
                        format!("tool_{}", row.index)
                    } else {
                        row.id
                    },
                    name: row.name,
                    arguments: row.arguments,
                },
            )
        })
        .collect()
}

pub fn apply_thinking(blocks: &mut ThinkingAccum, piece: &StreamPiece) {
    match piece {
        StreamPiece::ThinkingStart { index } => {
            if blocks.rows.iter().any(|row| row.index == *index) {
                return;
            }
            blocks.rows.push(OpenThinking {
                index: *index,
                redacted: false,
                thinking: String::new(),
                signature: String::new(),
                data: String::new(),
            });
        }
        StreamPiece::Reasoning(text) => {
            if let Some(row) = blocks.rows.iter_mut().rev().find(|row| !row.redacted) {
                row.thinking.push_str(text);
            }
        }
        StreamPiece::ThinkingSignature { index, signature } => {
            if let Some(row) = blocks
                .rows
                .iter_mut()
                .find(|row| row.index == *index && !row.redacted)
            {
                row.signature.push_str(signature);
                return;
            }
            if let Some(row) = blocks
                .rows
                .iter_mut()
                .rev()
                .find(|row| !row.redacted && row.signature.is_empty())
            {
                row.signature.push_str(signature);
            }
        }
        StreamPiece::RedactedThinking { index, data } => {
            if data.is_empty() {
                return;
            }
            if let Some(row) = blocks.rows.iter_mut().find(|row| row.index == *index) {
                row.redacted = true;
                row.data = data.clone();
                return;
            }
            blocks.rows.push(OpenThinking {
                index: *index,
                redacted: true,
                thinking: String::new(),
                signature: String::new(),
                data: data.clone(),
            });
        }
        _ => {}
    }
}

/// MiniMax can finish a tool block, then send the rest of its JSON on the next
/// thinking block. That fragment belongs to the tool that is still open.
pub fn claim_late_tool_delta(
    tools: &mut ToolAccum,
    thinking: &ThinkingAccum,
    index: u32,
    partial: &str,
) -> bool {
    if !thinking.rows.iter().any(|row| row.index == index) {
        return false;
    }
    let Some(row) = tools.rows.iter_mut().rev().find(|row| !row.name.is_empty()) else {
        return false;
    };
    let trimmed = row.arguments.trim();
    if trimmed.is_empty() || serde_json::from_str::<serde_json::Value>(trimmed).is_ok() {
        return false;
    }
    row.arguments.push_str(partial);
    true
}

/// Blocks worth sending back. A thinking block without its signature is dropped.
pub fn finished_thinking(blocks: &ThinkingAccum) -> Vec<ThinkingBlock> {
    finished_thinking_indexed(blocks)
        .into_iter()
        .map(|(_, block)| block)
        .collect()
}

/// `finished_thinking` with each block's content index.
pub fn finished_thinking_indexed(blocks: &ThinkingAccum) -> Vec<(u32, ThinkingBlock)> {
    let mut rows = blocks.rows.clone();
    rows.sort_by_key(|row| row.index);
    rows.into_iter()
        .filter_map(|row| {
            if row.redacted {
                if row.data.is_empty() {
                    return None;
                }
                return Some((
                    row.index,
                    ThinkingBlock {
                        kind: "redacted_thinking".into(),
                        thinking: String::new(),
                        signature: String::new(),
                        data: row.data,
                    },
                ));
            }
            if row.signature.is_empty() {
                return None;
            }
            Some((
                row.index,
                ThinkingBlock {
                    kind: "thinking".into(),
                    thinking: row.thinking,
                    signature: row.signature,
                    data: String::new(),
                },
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_argument_tail_on_a_thinking_block_stays_with_the_tool() {
        let mut tools = ToolAccum::default();
        let mut thinking = ThinkingAccum::default();
        apply_tool(
            &mut tools,
            &StreamPiece::ToolStart {
                index: 1,
                id: "toolu_1".into(),
                name: "edit_file".into(),
            },
        );
        apply_tool(
            &mut tools,
            &StreamPiece::ToolDelta {
                index: 1,
                partial: r#"{"path":"events.rs","old_string":""#.into(),
            },
        );
        apply_thinking(&mut thinking, &StreamPiece::ThinkingStart { index: 2 });
        assert!(claim_late_tool_delta(
            &mut tools,
            &thinking,
            2,
            r#"fn main() {","new_string":"fn main() {}"}"#
        ));
        let calls = finished_tools(&tools);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "edit_file");
        assert_eq!(
            calls[0].arguments,
            r#"{"path":"events.rs","old_string":"fn main() {","new_string":"fn main() {}"}"#
        );
    }

    #[test]
    fn a_delta_on_a_new_tool_is_not_stolen_by_the_previous_one() {
        let mut tools = ToolAccum::default();
        let thinking = ThinkingAccum::default();
        apply_tool(
            &mut tools,
            &StreamPiece::ToolStart {
                index: 1,
                id: "toolu_1".into(),
                name: "read_file".into(),
            },
        );
        apply_tool(
            &mut tools,
            &StreamPiece::ToolDelta {
                index: 1,
                partial: r#"{"path":"a.rs""#.into(),
            },
        );
        assert!(!claim_late_tool_delta(&mut tools, &thinking, 2, r#"}"#));
        apply_tool(
            &mut tools,
            &StreamPiece::ToolDelta {
                index: 2,
                partial: r#"{"path":"b.rs"}"#.into(),
            },
        );
        apply_tool(
            &mut tools,
            &StreamPiece::ToolStart {
                index: 2,
                id: "toolu_2".into(),
                name: "read_file".into(),
            },
        );
        let calls = finished_tools(&tools);
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].arguments, r#"{"path":"a.rs""#);
        assert_eq!(calls[1].arguments, r#"{"path":"b.rs"}"#);
    }
}

/// `prompt_tokens` is the whole prompt the next call has to fit, cache included.
pub fn usage_event_with_cache(
    prompt_tokens: u64,
    completion_tokens: u64,
    cache_read_tokens: u64,
    cache_creation_tokens: u64,
) -> DevChatUsage {
    DevChatUsage {
        prompt_tokens,
        completion_tokens,
        total_tokens: prompt_tokens.saturating_add(completion_tokens),
        cache_read_tokens,
        cache_creation_tokens,
    }
}
