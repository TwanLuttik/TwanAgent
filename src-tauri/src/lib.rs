mod access;
mod appdb;
mod browser;
mod browser_shot;
mod env_path;
mod error;
mod model_providers;
mod remote;

pub use model_providers::anthropic;
pub use model_providers::deepseek;
pub use model_providers::grok_cli;
pub use model_providers::minimax;
pub use model_providers::openai;
mod attachment;
mod command_surface;
mod credentials;
mod heic;
mod image;
mod owner;
mod paths;
mod perf;
mod ports;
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
    speech::prepare_process();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .menu(|app| window::install_menu(app))
        .on_menu_event(|app, event| window::on_menu_event(app, event))
        .setup(|app| {
            twanagent_service::shell_env::warm();
            let data_dir = isolate_data_dir(app.path().app_data_dir()?);
            std::fs::create_dir_all(&data_dir)?;
            let state = AppState::load(data_dir);
            // Resolve saved folder grants before any file command can trip a new prompt.
            access::restore_all(&state.data_dir);
            model_providers::custom::load(&state.data_dir);
            update::clear_old_installers(&state);
            state.allow_persisted_assets(app);
            let attachments = state.data_dir.join("attachments");
            std::fs::create_dir_all(&attachments)?;
            let _ = app
                .asset_protocol_scope()
                .allow_directory(&attachments, true);
            window::restore_window_size(app, &state.data_dir);
            let data_dir = state.data_dir.clone();
            app.manage(state);
            workspace::local_turn::captains::start(app.handle(), &data_dir);
            owner::start(app.handle(), &data_dir);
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
            workspace::keys::key_status,
            workspace::keys::runtime,
            workspace::keys::runtime_cached,
            workspace::keys::cli_info,
            workspace::keys::claude_cli_info,
            workspace::keys::minimax_cli_info,
            workspace::keys::cli_update,
            workspace::keys::set_key,
            workspace::keys::clear_key,
            workspace::keys::anthropic_key_status,
            workspace::keys::set_anthropic_key,
            workspace::keys::clear_anthropic_key,
            workspace::keys::claude_accounts,
            workspace::keys::claude_account_save,
            workspace::keys::claude_account_use,
            workspace::keys::claude_account_remove,
            workspace::keys::provider_accounts,
            workspace::keys::provider_account_save,
            workspace::keys::provider_account_remove,
            model_providers::custom::custom_models,
            model_providers::custom::custom_model_add,
            model_providers::custom::custom_model_rename,
            model_providers::custom::custom_model_remove,
            workspace::keys::minimax_key_status,
            workspace::keys::set_minimax_key,
            workspace::keys::clear_minimax_key,
            workspace::keys::openai_key_status,
            workspace::keys::set_openai_key,
            workspace::keys::clear_openai_key,
            workspace::keys::deepseek_key_status,
            workspace::keys::set_deepseek_key,
            workspace::keys::clear_deepseek_key,
            workspace::commands::project_cmds::projects_root,
            workspace::commands::project_cmds::projects_location,
            workspace::commands::project_cmds::list_projects,
            workspace::commands::project_cmds::opened_workspaces,
            workspace::commands::project_cmds::forget_workspace,
            workspace::commands::project_cmds::relocate_project,
            workspace::commands::project_cmds::open_folder,
            workspace::commands::project_cmds::suggest_folders,
            workspace::commands::project_cmds::create_project,
            workspace::commands::project_cmds::delete_project,
            workspace::commands::project_cmds::project_removal,
            workspace::commands::project_cmds::delete_project_worktrees,
            workspace::commands::project_cmds::project_cleanable,
            workspace::commands::project_cmds::clean_project,
            workspace::commands::project_cmds::scan_project_storage,
            workspace::commands::project_cmds::cancel_storage_scan,
            workspace::commands::project_cmds::clone_repo,
            workspace::commands::project_cmds::list_project_groups,
            workspace::commands::project_cmds::create_project_group,
            workspace::commands::project_cmds::add_group_member,
            workspace::commands::project_cmds::remove_group_member,
            workspace::commands::project_cmds::delete_project_group,
            workspace::commands::file_cmds::tree_signature,
            workspace::commands::file_cmds::list_dir,
            workspace::commands::file_cmds::grep,
            workspace::commands::file_cmds::glob,
            workspace::commands::file_cmds::read_file,
            workspace::commands::file_cmds::read_pdf,
            workspace::commands::file_cmds::read_user_mcp,
            workspace::commands::file_cmds::write_user_mcp,
            workspace::commands::file_cmds::open_user_mcp,
            workspace::commands::file_cmds::mcp_auth_names,
            workspace::commands::file_cmds::mcp_clear_auth,
            workspace::commands::file_cmds::mcp_sign_in,
            appdb::commands::mcp_catalog,
            appdb::commands::mcp_add,
            appdb::commands::mcp_set_default,
            appdb::commands::mcp_set_project,
            appdb::commands::mcp_remove,
            appdb::commands::skill_states,
            appdb::commands::skill_set_project,
            workspace::commands::file_cmds::list_skill_files,
            workspace::commands::file_cmds::load_skill,
            workspace::commands::file_cmds::read_user_skill,
            workspace::commands::file_cmds::write_user_skill,
            workspace::commands::file_cmds::resolve_file,
            workspace::commands::file_cmds::existing_files,
            workspace::commands::file_cmds::file_preview,
            workspace::commands::file_cmds::rename_path,
            workspace::commands::file_cmds::move_paths,
            workspace::commands::file_cmds::delete_paths,
            workspace::commands::file_cmds::create_dir,
            workspace::commands::file_cmds::write_file,
            workspace::commands::file_cmds::edit_file,
            workspace::commands::git_cmds::git_status,
            workspace::commands::git_cmds::git_ignored,
            workspace::commands::git_cmds::git_diff,
            workspace::commands::git_cmds::git_branches,
            workspace::commands::git_cmds::git_summary,
            workspace::commands::git_cmds::git_project_summary,
            workspace::commands::git_cmds::git_switch,
            workspace::commands::git_cmds::git_create_branch,
            workspace::commands::git_cmds::git_stage,
            workspace::commands::git_cmds::git_unstage,
            workspace::commands::git_cmds::git_discard,
            workspace::commands::git_cmds::git_commit,
            workspace::commands::git_cmds::git_identity,
            workspace::commands::git_cmds::git_set_identity,
            workspace::commands::git_cmds::git_sync,
            workspace::commands::git_cmds::git_stash,
            workspace::commands::git_cmds::git_log,
            workspace::commands::git_cmds::git_show,
            workspace::commands::git_cmds::git_file_at,
            workspace::commands::git_cmds::git_worktrees,
            workspace::commands::git_cmds::git_pull_requests,
            workspace::commands::git_cmds::git_pull_requests_cached,
            workspace::commands::git_cmds::git_pull_request_checkout,
            workspace::commands::git_cmds::git_branch_pull_request,
            workspace::commands::git_cmds::git_pull_request_page,
            workspace::commands::git_cmds::git_pull_request_draft,
            workspace::commands::git_cmds::git_create_pull_request,
            workspace::commands::git_cmds::git_actions_cached,
            workspace::commands::git_cmds::git_actions,
            workspace::commands::git_cmds::git_worktree_add,
            workspace::commands::git_cmds::git_worktree_rename,
            workspace::commands::git_cmds::git_worktree_remove,
            workspace::commands::shell_cmds::run_command,
            workspace::commands::shell_cmds::stop_command,
            workspace::commands::shell_cmds::live_commands,
            workspace::commands::shell_cmds::open_url,
            workspace::commands::shell_cmds::reveal_folder,
            workspace::conv::sidebar_snapshot,
            workspace::conv::list_conversations,
            workspace::conv::get_conversation,
            workspace::conv::conversation_todos,
            workspace::conv::save_conversation,
            workspace::conv::reorder_conversations,
            workspace::conv::delete_conversation,
            workspace::conv::archive_conversation,
            workspace::conv::list_journeys,
            workspace::conv::create_journey,
            workspace::conv::rename_journey,
            workspace::conv::delete_journey,
            workspace::conv::set_journey_collapsed,
            workspace::conv::set_journey_color,
            workspace::conv::move_conversation,
            workspace::conv::reorder_sidebar,
            workspace::conv::get_journey_knowledge,
            workspace::conv::save_journey_knowledge,
            workspace::conv::update_journey_knowledge,
            workspace::chat::chat_start,
            workspace::chat::chat_cancel,
            workspace::chat::web_search,
            workspace::local_turn::local_turn_start,
            workspace::local_turn::local_turn_stop,
            workspace::local_turn::captains::captain_control,
            workspace::local_turn::captains::analytics::captain_analytics,
            workspace::local_turn::credentials::credential_control,
            owner::mobile_control,
            workspace::local_turn::local_turns,
            workspace::local_turn::local_turn_shell,
            workspace::local_turn::local_turn_plan,
            workspace::local_turn::inspect::context_inspect,
            grok_cli::grok_plan,
            grok_cli::grok_plan_edit,
            grok_cli::grok_plan_set,
            grok_cli::grok_plan_write,
            pty::pty_open,
            pty::pty_write,
            pty::pty_write_bytes,
            pty::pty_resize,
            pty::pty_kill,
            ports::list_listening_ports,
            ports::stop_listening_port,
            remote::commands::discover_ssh,
            remote::commands::ssh_defaults,
            remote::commands::remote_home,
            remote::commands::list_machines,
            remote::commands::machine_card,
            remote::commands::save_machine,
            remote::commands::delete_machine,
            remote::commands::list_remote_projects,
            remote::commands::test_machine,
            remote::commands::accept_host,
            remote::commands::create_remote_project,
            remote::commands::seed_project_on_server,
            remote::commands::clone_remote_repo,
            remote::commands::workspace_remote,
            remote::commands::warm_workspace_link,
            remote::commands::list_agent_servers,
            remote::commands::probe_agent_server,
            remote::commands::agent_server_status,
            remote::commands::agent_server_online,
            remote::commands::install_agent_binary,
            remote::commands::install_agent_server,
            remote::commands::pair_agent_server,
            remote::commands::rename_agent_server,
            remote::commands::inspect_agent_server,
            remote::commands::trust_agent_host,
            remote::commands::check_agent_host,
            remote::commands::add_agent_server,
            remote::commands::repoint_agent_server,
            remote::commands::recognize_agent_hosts,
            remote::commands::remove_agent_server,
            remote::commands::server_storage,
            remote::commands::server_host,
            remote::commands::watch_server_host,
            remote::commands::server_clis,
            remote::commands::server_provider_keys,
            remote::commands::update_server_cli,
            remote::commands::copy_server_provider_keys,
            remote::commands::server_github_token,
            remote::commands::workspace_server_id,
            remote::commands::workspace_capabilities,
            remote::commands::server_capabilities,
            remote::commands::server_projects,
            remote::commands::server_git,
            remote::commands::install_server_git,
            remote::commands::sync_server_capabilities,
            remote::commands::write_workspace_grok_config,
            remote::hosted::hosted_turn,
            remote::hosted::hosted_cancel,
            remote::hosted::hosted_shell_answer,
            remote::hosted::hosted_follow,
            remote::hosted::hosted_unfollow,
            remote::hosted::hosted_stream,
            remote::hosted::hosted_call,
            remote::hosted::usage_sync,
            remote::hosted::hosted_sidebar_cached,
            remote::hosted::hosted_conversation_cached,
            appdb::commands::app_list_projects,
            appdb::commands::app_add_project,
            appdb::commands::app_reorder_projects,
            appdb::commands::app_remove_project,
            appdb::commands::app_get_setting,
            appdb::commands::app_set_setting,
            anthropic::refresh_account_usage,
            anthropic::account_usage_cached,
            anthropic::claude_accounts_usage,
            anthropic::claude_accounts_usage_cached,
            minimax::minimax_account_usage,
            minimax::minimax_account_usage_cached,
            grok_cli::xai_account_usage,
            grok_cli::xai_account_usage_cached,
            openai::openai_account_usage,
            openai::openai_account_usage_cached,
            appdb::commands::account_usage_history,
            usage::usage_record,
            usage::usage_list,
            usage::usage_cloud,
            usage::usage_for_conversation,
            usage::usage_db_info,
            usage::usage_db_reset,
            usage::usage_db_open,
            image::prepare_chat_image,
            image::prepare_image_path,
            image::prepare_chat_file,
            image::prepare_file_path,
            image::stage_drop_path,
            image::finalize_image,
            image::chat_image_data_url,
            speech::microphone_info,
            speech::microphone_ready,
            speech::speech_models,
            speech::speech_download,
            speech::speech_cancel_download,
            speech::speech_remove,
            speech::speech_prepare,
            speech::transcribe,
            speech::speech_stream_start,
            speech::speech_stream_push,
            speech::speech_stream_finish,
            speech::speech_stream_cancel,
            speech::speech_transcribe_file,
            speech::speech_cancel,
            speech::speech_rewrite,
            speech::speech_history,
            speech::speech_history_add,
            speech::speech_history_remove,
            speech::speech_screenshot,
            speech::speech_find_hex,
            browser::browser_open,
            browser::browser_close,
            browser::browser_place,
            browser::browser_back,
            browser::browser_forward,
            browser::browser_reload,
            browser::browser_go,
            browser::browser_reset,
            browser::browser_configure,
            browser::browser_act,
            browser::browser_state,
            browser::browser_zoom,
            browser::browser_find,
            browser::browser_selection,
            browser::browser_capture,
            browser::browser_reachable,
            browser::browser_clear_data,
            browser::browser_reveal_download,
        ])
        .build(tauri::generate_context!())
        .expect("error while running TwanAgent")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event {
                speech::shutdown();
            }
        });
}
