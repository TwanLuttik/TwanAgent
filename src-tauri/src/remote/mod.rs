pub mod agent_server;
pub mod conv_cache;
pub mod client;
pub mod commands;
pub mod config;
pub mod direct;
pub mod discover;
pub mod exec;
pub mod files;
pub mod git;
pub mod host_check;
pub mod host_feed;
pub mod hosted;
pub mod identity;
pub mod machine_card;
pub mod mount;
pub mod platform;
pub mod seed;
pub mod server_release;
pub mod socket;
pub mod ssh;
pub mod sync_link;
pub mod turn_feed;
pub mod windows;
pub mod winproj;

use std::path::Path;

use crate::error::Result;
use crate::state::AppState;

pub use config::RemoteProject;

/// Look up a remote project whose mount path is this workspace. Local folders return None.
pub fn project_for_workspace(state: &AppState, workspace: &Path) -> Result<Option<RemoteProject>> {
    let conn = crate::appdb::open(&state.data_dir)?;
    config::remote_project_by_mount(&conn, workspace)
}
