# Bots on a server

A bot is not tied to a project. It can answer on its own, and it can start a normal conversation on any project this app already knows, on this Mac or on a paired server. The machine chosen for the bot is where the bot runs. That machine stores the thread and the notes folder.

## Home

A bot has one home: this Mac, or one paired server. The id does not change when the bot moves.

On this Mac the notes stay at `app data/bots/<id>/`. The record is `app data/bot-records/<id>.json`, outside the notes folder, so the bot cannot edit its own record with its file tools.

On a server the same two paths live under the server data directory (`--data`, normally `~/.twanagent`).

The record holds the title, instructions, transcript, model, effort, permission, context window, and a task index. Each index entry is a task id, the project path, and the title. Task transcripts stay in the project store.

A bot that still lives as a `kind: bot` row inside a project store is lifted into the local bot home the first time bots are listed. Its notes folder is already in app data and stays there. Its existing task rows stay in that project and are written into the index. The bot row is then removed from the project store. Task rows are not removed.

The desktop lists local records plus `list_bots` on each paired server.

## Turns

A general question is a reply in the bot thread. File tools may only touch that bot's notes folder. There is no shell and no project edit from the bot thread.

A request that names a project calls `start_task` with a title, a prompt, and a project path. The path must be one of the projects in the catalog given to that turn. Anything else is refused.

The catalog is the app's project list. Each line has the project name, the path, and whether that path is on the machine running the bot.

- Same machine as the bot: that machine creates the conversation in the project store and starts a normal turn there.
- Any other machine: the bot asks this app to start it, and waits. A folder on this Mac runs here. A project on another server runs on that server. The wait is the same shape as a shell approval.

The bot prompt lists the catalog and the task index. A hidden `[[bot-status]]` note still means a task finished or failed, and the bot says so in one sentence without starting another task.

## Protocol

Do not change `PROTOCOL_VERSION`. Existing project turns must keep working on a server that has not been updated.

Add frames:

- Client: `list_bots`, `get_bot`, `save_bot`, `delete_bot`, `submit_bot_prompt`, `put_bot_file`, `list_bot_files`, `start_task_result`, `append_bot_status`.
- Server: `bots`, `bot`, `bot_files`, `start_task`, `task_started`.

`submit_bot_prompt` carries the prompt, model settings, the project catalog, and the task lines. `put_bot_file` writes one relative path inside the notes folder. `..` and an absolute path are refused. `list_bot_files` returns each relative path, size, and sha256.

`start_task` is the server waiting. The desktop answers with `start_task_result`. `task_started` is how a same-machine server task tells the desktop a conversation exists. `append_bot_status` appends the hidden note and runs one bot turn.

A server that does not know these frames cannot host a bot. The app says to update that server. It does not send these frames for an ordinary project chat.

## Migration

Changing the home machine copies the record and every file under the notes folder. Relative paths are preserved. The copy is checked (same paths, same size, same sha256) before the source record and source notes are removed. Task conversations stay where they are.

The move is refused when a task in the index is running, or the destination server is offline or not paired. A failed copy deletes the partial destination and leaves the source in place. The id stays the same.

Deleting a bot still deletes its task conversations and its notes folder. Migration is not deletion.

## UI

Creating a bot asks for the name, the instructions, and the machine. The machines are This Mac and each paired server. There is no project field.

The bot sidebar row shows the machine name. This Mac is shown as "This Mac".

The bot info pane shows the machine. Changing it runs the migration. The control is disabled while a task is running. A refused or failed move shows the error and leaves the bot where it was.

Opening a bot does not require a project workspace. The thread still shows only the user's messages, the bot's replies, and one row per task. Opening a task row still opens that project conversation.

## Failures

- Unknown project path: `start_task` returns an error to the model. No task row.
- Destination offline, unpaired, or a task still running: migration does not start.
- Copy mismatch or a write error: source remains, partial destination is removed.
- Notes write outside the folder: refused, as it is today.
- Server has no bot frames: the machine cannot be chosen until that server is updated.

## Testing

- A notes path outside `bots/<id>/` is refused, on the desktop and on the server.
- `start_task` accepts a catalog path and refuses any other path.
- A same-machine task is created on that project with `parent_id` set to the bot.
- A cross-machine `start_task` frame is answered with `start_task_result` before the bot turn continues.
- Migration copies the record and the notes, checks hashes, then removes the source.
- A failed copy leaves the source and removes the partial destination.
- A running task refuses the move.
- Listing bots lifts an old project-scoped bot row once, and keeps its task rows on the project.
- New frames round-trip. A normal prompt frame still round-trips with `PROTOCOL_VERSION` unchanged.
- The create dialog has a machine field and no project field.

## Out of scope

No schedules. No steering a running task. No copying the project files. No second copy of a task transcript. The bot still cannot edit a project from its own thread.
