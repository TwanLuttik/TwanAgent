# Rust structure

Tracking file for the app-crate split. IPC names, event names, and JSON fields stay as they are. React calls them from `src/lib/tauri.ts`.

Checked: `cargo test --offline --lib` in `src-tauri`. 337 passed, 0 failed, 1 ignored.

## Done

- Window size and the debug data directory moved from `lib.rs` to `window.rs`. `run()` still starts the app.
- App database commands moved to `appdb/commands.rs`. The handler calls `appdb::commands::dev_app_*`. The invoke names are still `dev_app_*`.
- `appdb::open` skips the full schema build when `schema_migrations` is already at the current version. Column and table fixes that were added after that stamp still run.
- `dev/commands.rs` is now the shared `off_main` helper plus four command files:
  - `project_cmds.rs` for the project list, open, create, clone, and delete
  - `file_cmds.rs` for files, MCP, and skills
  - `git_cmds.rs` for git
  - `shell_cmds.rs` for reveal, open-url, and `dev_run_command`
- File commands go through `dev/workspace_fs.rs`. One `WorkspaceFiles` value is local disk or SSH. The command signatures did not change.
- Tool JSON moved from `dev/chat.rs` to `dev/tool_schema.rs`. `chat` re-exports `tools_json` and `tools_json_for`, so provider call sites stay put.
- `dev/git.rs` keeps status, diff, commit, and the git process runner. Worktrees and removal sizes are `dev/git/worktree.rs`. Pull requests are `dev/git/pull_request.rs`.
- `twanagent_service::Error` converts into the app `Error` with `From`. `NotFound` stays `NotFound` instead of becoming a plain string.
- `command_surface.rs` lists every invoke name registered in `lib.rs` and checks the list is unique snake case.
- `remote/commands/` is split into machines, capabilities, and servers. `ServerWork` and the SSH helpers live in `commands/mod.rs`. Invoke names did not change.
- The running app reuses `app.db` connections. `appdb::open` checks one out for the startup data directory and returns it on drop. Other directories still open a fresh file.

## Kept

- Provider files (`anthropic.rs`, `grok_cli.rs`, `minimax.rs`) stay large. Login, catalog, and the HTTP call are one file on purpose.
- Command functions keep the `dev_` prefix. The invoke name is the function name. A `rename` attribute on every command would be a wide diff for no behavior change.

## Not done

Nothing in this split is still open. The turn worker is tracked in `docs/rust-overhaul.md`.

## Rule for the next command

Register it in `lib.rs` `generate_handler!` and add the same name to `REGISTERED` in `command_surface.rs`. The function name is the invoke name unless `rename` says otherwise.
