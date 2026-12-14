mod access;
mod appdb;
mod env_path;
mod error;
mod model_providers;
mod remote;

pub use model_providers::anthropic;
pub use model_providers::grok_cli;
pub use model_providers::minimax;
pub use model_providers::openai;
mod attachment;
mod command_surface;
mod heic;
mod image;
mod paths;
mod perf;
mod process;
mod pty;
mod secrets;
mod speech;
mod state;
mod store;
mod update;
mod usage;
mod web_search;
mod window;
mod workspace;

use tauri::Manager;

use state::AppState;
use window::isolate_data_dir;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = isolate_data_dir(app.path().app_data_dir()?);
            std::fs::create_dir_all(&data_dir)?;
            let state = AppState::load(data_dir);
            // Resolve saved folder grants before any file command can trip a new prompt.
            access::restore_all(&state.data_dir);
            state.allow_persisted_assets(app);
            let attachments = state.data_dir.join("attachments");
            std::fs::create_dir_all(&attachments)?;
            let _ = app
                .asset_protocol_scope()
                .allow_directory(&attachments, true);
            let space_corner = state.data_dir.join(image::SPACE_CORNER_DIR);
            std::fs::create_dir_all(&space_corner)?;
            let _ = app
                .asset_protocol_scope()
                .allow_directory(&space_corner, true);
            window::restore_window_size(app, &state.data_dir);
            let data_dir = state.data_dir.clone();
            app.manage(state);
            if let Some(window) = app.get_webview_window("main") {
                let data_dir = data_dir.clone();
                window.clone().on_window_event(move |event| {
                    if let tauri::WindowEvent::Resized(size) = event {
                        window::note_window_resize(&window, &data_dir, *size);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            state::app_version,
            state::app_dev_build,
            update::app_update_check,
            update::app_update_install,
            update::app_update_relaunch,
            perf::app_perf_snapshot,
            workspace::keys::dev_key_status,
            workspace::keys::dev_runtime,
            workspace::keys::dev_runtime_cached,
            workspace::keys::dev_cli_info,
            workspace::keys::dev_claude_cli_info,
            workspace::keys::dev_minimax_cli_info,
            workspace::keys::dev_cli_update,
            workspace::keys::dev_set_key,
            workspace::keys::dev_clear_key,
            workspace::keys::dev_anthropic_key_status,
            workspace::keys::dev_set_anthropic_key,
            workspace::keys::dev_clear_anthropic_key,
            workspace::keys::dev_minimax_key_status,
            workspace::keys::dev_set_minimax_key,
            workspace::keys::dev_clear_minimax_key,
            workspace::keys::dev_openai_key_status,
            workspace::keys::dev_set_openai_key,
            workspace::keys::dev_clear_openai_key,
            workspace::commands::project_cmds::dev_projects_root,
            workspace::commands::project_cmds::dev_projects_location,
            workspace::commands::project_cmds::dev_list_projects,
            workspace::commands::project_cmds::dev_opened_workspaces,
            workspace::commands::project_cmds::dev_forget_workspace,
            workspace::commands::project_cmds::dev_open_folder,
            workspace::commands::project_cmds::dev_suggest_folders,
            workspace::commands::project_cmds::dev_create_project,
            workspace::commands::project_cmds::dev_delete_project,
            workspace::commands::project_cmds::dev_project_removal,
            workspace::commands::project_cmds::dev_delete_project_worktrees,
            workspace::commands::project_cmds::dev_clone_repo,
            workspace::commands::project_cmds::dev_list_project_groups,
            workspace::commands::project_cmds::dev_create_project_group,
            workspace::commands::project_cmds::dev_add_group_member,
            workspace::commands::project_cmds::dev_remove_group_member,
            workspace::commands::project_cmds::dev_delete_project_group,
            workspace::commands::file_cmds::dev_tree_signature,
            workspace::commands::file_cmds::dev_list_dir,
            workspace::commands::file_cmds::dev_grep,
            workspace::commands::file_cmds::dev_glob,
            workspace::commands::file_cmds::dev_read_file,
            workspace::commands::file_cmds::dev_read_pdf,
            workspace::commands::file_cmds::dev_read_user_mcp,
            workspace::commands::file_cmds::dev_write_user_mcp,
            workspace::commands::file_cmds::dev_open_user_mcp,
            workspace::commands::file_cmds::dev_mcp_auth_names,
            workspace::commands::file_cmds::dev_mcp_clear_auth,
            workspace::commands::file_cmds::dev_mcp_sign_in,
            appdb::commands::dev_mcp_catalog,
            appdb::commands::dev_mcp_add,
            appdb::commands::dev_mcp_set_default,
            appdb::commands::dev_mcp_set_project,
            appdb::commands::dev_mcp_remove,
            appdb::commands::dev_skill_states,
            appdb::commands::dev_skill_set_project,
            workspace::commands::file_cmds::dev_list_skill_files,
            workspace::commands::file_cmds::dev_load_skill,
            workspace::commands::file_cmds::dev_read_user_skill,
            workspace::commands::file_cmds::dev_write_user_skill,
            workspace::commands::file_cmds::dev_resolve_file,
            workspace::commands::file_cmds::dev_existing_files,
            workspace::commands::file_cmds::dev_file_preview,
            workspace::commands::file_cmds::dev_rename_path,
            workspace::commands::file_cmds::dev_move_paths,
            workspace::commands::file_cmds::dev_delete_paths,
            workspace::commands::file_cmds::dev_create_dir,
            workspace::commands::file_cmds::dev_write_file,
            workspace::commands::file_cmds::dev_edit_file,
            workspace::commands::git_cmds::dev_git_status,
            workspace::commands::git_cmds::dev_git_ignored,
            workspace::commands::git_cmds::dev_git_diff,
            workspace::commands::git_cmds::dev_git_branches,
            workspace::commands::git_cmds::dev_git_summary,
            workspace::commands::git_cmds::dev_git_project_summary,
            workspace::commands::git_cmds::dev_git_switch,
            workspace::commands::git_cmds::dev_git_create_branch,
            workspace::commands::git_cmds::dev_git_stage,
            workspace::commands::git_cmds::dev_git_unstage,
            workspace::commands::git_cmds::dev_git_discard,
            workspace::commands::git_cmds::dev_git_commit,
            workspace::commands::git_cmds::dev_git_identity,
            workspace::commands::git_cmds::dev_git_set_identity,
            workspace::commands::git_cmds::dev_git_sync,
            workspace::commands::git_cmds::dev_git_stash,
            workspace::commands::git_cmds::dev_git_log,
            workspace::commands::git_cmds::dev_git_show,
            workspace::commands::git_cmds::dev_git_file_at,
            workspace::commands::git_cmds::dev_git_worktrees,
            workspace::commands::git_cmds::dev_git_pull_requests,
            workspace::commands::git_cmds::dev_git_pull_requests_cached,
            workspace::commands::git_cmds::dev_git_pull_request_checkout,
            workspace::commands::git_cmds::dev_git_branch_pull_request,
            workspace::commands::git_cmds::dev_git_actions_cached,
            workspace::commands::git_cmds::dev_git_actions,
            workspace::commands::git_cmds::dev_git_worktree_add,
            workspace::commands::git_cmds::dev_git_worktree_rename,
            workspace::commands::git_cmds::dev_git_worktree_remove,
            workspace::commands::shell_cmds::dev_run_command,
            workspace::commands::shell_cmds::dev_stop_command,
            workspace::commands::shell_cmds::dev_open_url,
            workspace::commands::shell_cmds::dev_reveal_folder,
            workspace::conv::dev_sidebar_snapshot,
            workspace::conv::dev_list_conversations,
            workspace::conv::dev_get_conversation,
            workspace::conv::dev_save_conversation,
            workspace::conv::dev_reorder_conversations,
            workspace::conv::dev_delete_conversation,
            workspace::conv::dev_archive_conversation,
            workspace::conv::dev_list_journeys,
            workspace::conv::dev_create_journey,
            workspace::conv::dev_rename_journey,
            workspace::conv::dev_delete_journey,
            workspace::conv::dev_set_journey_collapsed,
            workspace::conv::dev_set_journey_color,
            workspace::conv::dev_move_conversation,
            workspace::conv::dev_reorder_sidebar,
            workspace::conv::dev_get_journey_knowledge,
            workspace::conv::dev_save_journey_knowledge,
            workspace::conv::dev_update_journey_knowledge,
            workspace::chat::dev_chat_start,
            workspace::chat::dev_chat_cancel,
            workspace::chat::dev_web_search,
            workspace::local_turn::dev_local_turn_start,
            workspace::local_turn::dev_local_turn_stop,
            workspace::local_turn::dev_local_turns,
            workspace::local_turn::dev_local_turn_shell,
            workspace::local_turn::dev_local_turn_plan,
            workspace::bot_home::dev_list_bots,
            workspace::bot_home::dev_list_bot_machines,
            workspace::bot_home::dev_create_bot,
            workspace::bot_home::dev_get_bot,
            workspace::bot_home::dev_move_bot,
            workspace::bot_home::dev_bot_prompt,
            workspace::bot_home::dev_bot_cancel,
            workspace::bot_home::dev_delete_bot,
            grok_cli::dev_grok_plan,
            grok_cli::dev_grok_plan_edit,
            grok_cli::dev_grok_plan_set,
            grok_cli::dev_grok_plan_write,
            pty::dev_pty_open,
            pty::dev_pty_write,
            pty::dev_pty_write_bytes,
            pty::dev_pty_resize,
            pty::dev_pty_kill,
            remote::commands::dev_discover_ssh,
            remote::commands::dev_ssh_defaults,
            remote::commands::dev_remote_home,
            remote::commands::dev_list_machines,
            remote::commands::dev_machine_card,
            remote::commands::dev_save_machine,
            remote::commands::dev_delete_machine,
            remote::commands::dev_list_remote_projects,
            remote::commands::dev_test_machine,
            remote::commands::dev_accept_host,
            remote::commands::dev_create_remote_project,
            remote::commands::dev_seed_project_on_server,
            remote::commands::dev_clone_remote_repo,
            remote::commands::dev_workspace_remote,
            remote::commands::dev_warm_workspace_link,
            remote::commands::dev_list_agent_servers,
            remote::commands::dev_probe_agent_server,
            remote::commands::dev_agent_server_status,
            remote::commands::dev_agent_server_online,
            remote::commands::dev_install_agent_binary,
            remote::commands::dev_install_agent_server,
            remote::commands::dev_pair_agent_server,
            remote::commands::dev_rename_agent_server,
            remote::commands::dev_remove_agent_server,
            remote::commands::dev_server_storage,
            remote::commands::dev_server_host,
            remote::commands::dev_server_clis,
            remote::commands::dev_server_provider_keys,
            remote::commands::dev_update_server_cli,
            remote::commands::dev_copy_server_provider_keys,
            remote::commands::dev_workspace_server_id,
            remote::commands::dev_workspace_capabilities,
            remote::commands::dev_server_capabilities,
            remote::commands::dev_server_projects,
            remote::commands::dev_server_git,
            remote::commands::dev_install_server_git,
            remote::commands::dev_sync_server_capabilities,
            remote::commands::dev_write_workspace_grok_config,
            remote::hosted::dev_hosted_turn,
            remote::hosted::dev_hosted_cancel,
            remote::hosted::dev_hosted_shell_answer,
            remote::hosted::dev_hosted_follow,
            remote::hosted::dev_hosted_unfollow,
            remote::hosted::dev_hosted_call,
            remote::hosted::dev_usage_sync,
            remote::hosted::dev_hosted_sidebar_cached,
            remote::hosted::dev_hosted_conversation_cached,
            appdb::commands::dev_app_list_projects,
            appdb::commands::dev_app_add_project,
            appdb::commands::dev_app_reorder_projects,
            appdb::commands::dev_app_remove_project,
            appdb::commands::dev_app_get_setting,
            appdb::commands::dev_app_set_setting,
            anthropic::dev_account_usage,
            anthropic::dev_account_usage_cached,
            minimax::dev_minimax_account_usage,
            minimax::dev_minimax_account_usage_cached,
            grok_cli::dev_xai_account_usage,
            grok_cli::dev_xai_account_usage_cached,
            openai::dev_openai_account_usage,
            openai::dev_openai_account_usage_cached,
            appdb::commands::dev_account_usage_history,
            usage::dev_usage_record,
            usage::dev_usage_list,
            usage::dev_usage_cloud,
            usage::dev_usage_for_conversation,
            usage::dev_usage_db_info,
            usage::dev_usage_db_reset,
            usage::dev_usage_db_open,
            image::dev_prepare_image,
            image::dev_prepare_image_path,
            image::dev_prepare_file,
            image::dev_prepare_file_path,
            image::dev_stage_drop_path,
            image::dev_finalize_image,
            image::dev_image_data_url,
            image::dev_set_space_corner_image,
            image::dev_space_corner_image,
            image::dev_clear_space_corner_image,
            speech::dev_microphone_info,
            speech::dev_microphone_ready,
            speech::dev_speech_models,
            speech::dev_speech_download,
            speech::dev_transcribe,
        ])
        .run(tauri::generate_context!())
        .expect("error while running TwanAgent");
}
