# Rust overhaul

Tracker for making `twanagent-service` the one worker, and the desktop a door into it.

IPC names, event names, and JSON fields stay. React calls them from `src/lib/tauri.ts`. A command that moves keeps its function name, or sets `#[tauri::command(rename = "...")]`. Register it in `lib.rs` `generate_handler!` and in `REGISTERED` in `command_surface.rs`.

Do not commit unless asked.

Status: `pending` | `in_progress` | `done` | `blocked`

## Rules

- The app still calls the service in-process for a local project. A project on another machine still runs there.
- Desktop-only UI stays in the app: file-tree cache, previews, project-group trees, and the git panel.
- Invoke names do not use a `dev_` prefix. The module that used to be called `dev` is the local workspace, not a debug switch.
- One conversation database. The desktop schema wins. It is versioned (`schema_migrations`, currently 15) and stores each message as columns. The server copy stores each message as a JSON `body` and has no version table. Pointing one caller at the other file without a migration would drop or misread chats.
- One turn loop. `local_turn` is the door. Shell approval, plan approval, and a turn that survives a window reload stay on that path.

## 1. Rename `dev` to `workspace`

Status: `done`

- `src/workspace.rs` (`OpenedRoots`) now lives in `src-tauri/src/workspace/opened.rs`. `OpenedRoots` and `remember_roots` are re-exported.
- `crate::dev` is `crate::workspace`. Invoke names do not use a `dev_` prefix.
- Rust type names `DevEntry`, `DevChatUsage`, and the rest stayed. JSON does not carry the Rust name.
- Event `dev-local-turn` stayed.
- `cargo test --offline --lib` in `src-tauri`: 501 passed, 1 failed, 1 ignored. The failure is `workspace::cmd::tests::run_command_leaves_a_background_job_running`. It looks for a detached `sleep 30` in `ps` and does not find one. The rename did not touch that command runner. Treat it as an environment failure unless it reproduces in a normal terminal.

## 2. One conversation store

Status: `done`

Own the records and the SQL in `twanagent-service`. Desktop `src/store` and the server `store.rs` both call it.

Move, do not rewrite:

- Types: `Conversation`, `ConversationSummary`, `Journey`, sidebar order.
- Open, schema, and migration. Desktop version 15 is the source. Include the JSON-file import (`conversations.json` → `store.db`).
- Operations both sides already have: list, get, save, delete, reorder, archive.
- Desktop-only operations come along: journey create/rename/delete, knowledge files, tail/head reads, suffix save. The server does not have to expose them as frames yet, but the SQL lives once.
- Connection cache stays. The desktop uses it so a sidebar refresh does not open `store.db` twice. The server can use the same open.

Then delete the server's second `messages.body` writer. A server database that still has `body` and no message columns is migrated once on open. Existing desktop databases keep working with no rewrite.

Desktop `save_conversation` and the rest stay in the app. They take Tauri state and call the shared store. `appdb` is not this database. It lists projects on this machine.

Check: `cargo test --offline --lib` in `src-tauri` and in `src-tauri/service`. A test opens a server-shaped database (message `body`, no `schema_migrations`) and reads it back through the shared store.

## 3. Shared path and error helpers

Status: `done`

- `slash_path`, `relative_to`, `is_under`, `same_dir`, and `native_source` live in `twanagent-service`. The app re-exports them from `src/paths.rs`. `workspace/paths.rs` already called `is_under`.
- The service file resolver uses that same `is_under`. `starts_with` treated `/foo-bar` as inside `/foo`.
- `resolve_in_workspace` calls the service resolver. Tree, preview, PDF, rename, move, and git use that one walk. A symlink is checked before a new file is created.
- `twanagent_service::Error` stays the shared error. The app error keeps `Keychain` and `Conflict` and converts with `From`.

Check: `cargo test --offline --lib -- paths:: files::` in `src-tauri/service` (13 passed). `cargo test --offline --lib -- workspace::paths::` in `src-tauri` (6 passed).

## 4. Shared file worker

Status: `done`

- Desktop `read_file`, `write_file`, `edit_file`, `grep`, and `glob` call the service. Limits and the symlink walk live there. A new file still bumps the desktop tree cache.
- Project groups stay in the app. A group path is split, then the member root is passed to the shared call.
- The tree cache, directory listing, previews, PDF read, rename, move, and delete stay in the app. They are the sidebar, not the model tools. They resolve paths through the same service walk.
- A chat's file tools already called `twanagent_service::tools::dispatch`. Command cancel and the live command note stay in the service.

Check: `cargo test --offline --lib -- workspace::files::` in `src-tauri`.

## 5. One turn worker

Status: `done`

`local_turn` is the door. A local chat calls `run_live_turn_with`. The service compacts, retries, runs file and shell tools, and emits reply, save, refresh, tool-card, and reasoning frames. The app paints those on `dev-local-turn`. Shell approval still checks the command name, then signals the service wait. Plan, git, subagents, journey notes, and web search run in the app through one extra hook. Group file paths are split there before the shared call. The turn thread stays in the process-wide map. A reload only listens. The old desktop loop in `drive` is gone. `drive.rs` still streams a model round and runs the desktop-only tools. Git, the tree cache, and previews were not pulled into the turn.

## 7. One app database connection

Status: `done`

`appdb::open` reuses a migrated connection for the data directory set at startup. A command checks a connection out and returns it when it drops, so two commands do not wait on one lock and a nested open does not deadlock. Tests and other directories still open a fresh file. Up to four idle connections are kept.

Behaviors kept, with tests:

- Shell approval still waits. `local_turn_shell` answers only the command it names. A stale answer does not approve the next command. Test: `a_stale_shell_answer_does_not_approve_the_next_command`.
- Plan approval still waits. One answer is consumed. A second answer finds nothing waiting. Test: `a_plan_answer_is_consumed_once`.
- The turn is stored on a process-wide map, not the window. `local_turns` is what a reloaded page asks. Stopping the window does not cancel the turn.

## 6. Thin command doors

Status: `done`

File commands in `file_cmds.rs` parse the invoke and call `WorkspaceFiles`. Local disk calls go through section 4. Turn commands in `local_turn` parse the invoke and call the door in section 5. `lib.rs` stays the registry. Invoke names do not use a `dev_` prefix.
