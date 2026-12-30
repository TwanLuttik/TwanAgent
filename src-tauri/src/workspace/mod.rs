mod opened;
pub use opened::{remember_roots, OpenedRoots};

pub mod chat;
pub(crate) mod cmd;
pub mod commands;
pub mod conv;
mod files;
mod git;
pub(crate) mod group;
mod chat_projects;
mod group_chats;
mod group_git;
pub mod keys;
pub mod local_turn;
pub mod mcp;
pub mod mcp_oauth;
pub(crate) mod paths;
pub(crate) mod project_location;
pub(crate) mod projects;
pub mod skills;
mod tool_schema;
pub(crate) mod types;
mod workspace_fs;

pub(crate) use types::{models_used_from_db, models_used_to_db};
pub use types::{Conversation, ConversationSummary, Journey, SidebarProject};

pub(crate) use commands::off_main;
pub(crate) use commands::same_project_path;
pub(crate) use mcp::open_path;

pub(crate) use paths::{expand_folder_path, path_string};
pub(crate) use projects::FolderSuggestion;
