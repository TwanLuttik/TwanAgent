# TwanAgent

Standalone Tauri app for the Grok coding workspace.

- Frontend: `src/`
- Rust: `src-tauri/src/`
- Data: app data dir (conversations, `secrets.json`, `projects-location.json`). The sidebar reads one index in `app.db` instead of every project database. See `docs/sidebar-index.md`.
- Projects: `~/twanagent/projects`. Existing app-support projects are migrated there and keep their conversations.
- Keychain service: `app.twanagent.desktop`

## Chats

Normal chats are the product. Grok plan mode lives there: the same `enter_plan_mode` / `exit_plan_mode` tools and `~/.grok/sessions/<cwd>/<conversation-id>/plan.md` files as the Grok CLI. It is Grok-only. Claude chats do not get those tools.

Terminal chats (`kind: "terminal"`) spawn the Grok CLI in a PTY. They are deprecated. Do not add features there. Keep them only so old terminal conversations still open.

This repo stands on its own. Do not depend on another app's source tree.

## File names

Command names do not use a `dev_` prefix. `list_conversations` is the invoke name and the Rust function name. Event names such as `dev-local-turn` stay.

## Phases

A phase is one value. Do not add a second boolean for the same lifecycle.

- Screens are one overlay: settings, docs, usage, servers, or one project's settings. Open and close that. Do not set the flags yourself.
- A cloud folder is one link phase in `src/lib/hosted.ts`. Send, the sidebar, and whether a turn stays on the server all read that phase.
- A speech download names the model it is fetching. A missing id is idle, not every row.
- A shell command the agent is running is one command phase. A background command is still running.
- Queue a follow-up with `chatShouldQueue`. It sees every chat that has a turn, not only the one on screen.

Leave wire formats, database columns, and the Grok CLI plan file alone. Those stay compatible with the server and the CLI.

## Bots

A bot runs on this Mac and on a paired server. Shared logic lives in `src-tauri/service/src/bot/`. The desktop and `twanagent-server` both call that module. Do not copy a bot helper into either side.

`src-tauri/src/workspace/bot/` is the desktop door. It places a bot on a machine and starts a task in a local project store. Those two are the only bot behaviors that stay in the app.

The notes folder is `bots/<id>/`. The record is `bot-records/<id>.json`. Task chats stay in the project store.

## File size

A view or component that keeps growing gets split into files. `MainView.tsx` wires the screen together. The shell, sidebar, chat stage, and each new screen live in `src/views/main/` as their own components. Do not add another screen inline in `MainView.tsx`.

Hooks live in `src/hooks/`. A new `use*` file goes there, not next to a view. The shell already shares state through `MainProvider`, so do not add a second state library for the same data.

## Git

Do not commit or push unless the user asks. Finish the change and leave it in the working tree.

## Public repo

This repository is public. Do not commit anything that comes from the machine it was written on. That includes home paths, usernames, email addresses, SSH hosts, LAN addresses, machine names, signing identities, and tokens. Docs and tests use placeholders such as `<user>`, `<machine>`, and `dev@example`. Build output stays out of git, including `src-tauri/patches/**/target`.
