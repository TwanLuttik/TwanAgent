# Bots

A bot is a conversation on one project or one project group. You talk to it in a message thread. It answers questions itself. When the request needs work in the project, it starts a normal coding chat in the background and keeps that task in the thread. Tool calls stay hidden.

## What a bot is

A project or project group can have many bots. Each bot has:

- A name, stored as the conversation title.
- Written instructions, the persona. A new column on the conversation row.
- The same model, effort, context window, and permission picker as a normal chat.

The thread shows three kinds of things: your messages, the bot's replies, and one row per background task. It does not show tool calls.

Bots are listed in the sidebar above projects and normal conversations. A row shows the bot name, the project or group it belongs to, and a mark when a task needs you. If nothing needs you and a task is still running, the mark says running. The Bots section has the control that creates a bot.

Creating a bot asks for the name, the instructions, and the project or group. The bot is stored in that workspace, the same store a chat on that workspace uses. A group workspace is the group's own path, not one member repo. Opening a bot opens this thread.

## Background tasks

The bot model can reply with text, write inside its own folder, or call `start_task`. A text reply is a bubble and does not start work. `start_task` takes a title and a prompt. It creates a normal conversation on the same project or group, starts a normal coding turn with that prompt, and adds a running row to the bot thread.

Several tasks can run at once. A new request that needs work starts another task. It does not steer a task that is already running.

A task conversation has `parent_id` set to the bot. That column is new. Subagent parents stay in browser storage; a task has to survive a restart, so the link lives on the conversation row. Task rows stay out of the project chat list, the same way a bot does. A task row in the bot thread opens that conversation, with the normal tool view.

The bot cannot edit the project from its own thread. Project work happens only in a task.

## The bot folder

App data has one `bots` directory. Each bot gets `bots/<bot id>/`, created when the bot is created. The bot's system prompt includes that path and tells the model it may keep a tracker and other notes there.

In its own thread the bot may call `list_dir`, `read_file`, `write_file`, and `edit_file`, and only with paths inside that folder. A path outside it is refused. It has no shell and no project file tools. The background task does not receive the folder. The bot copies any notes the task needs into the task prompt.

Writes in this folder are saved on the transcript and hidden in the thread, the same as `start_task`.

## When a task needs you

The background chat uses the existing tool loop and the bot's permission setting.

If it needs a shell approval, the wait is posted on that task's row in the bot thread as Allow or Deny. It is not asked in the hidden chat. Allow runs the command. Deny skips it, using the same skip result a normal chat already records. The existing 600 second wait still applies. On timeout the command is denied, and the row says so.

If the task needs a real answer, that question is shown on the task row, with a text field on the row. Two tasks can ask at once, and each answer goes to the row that asked. Sending a normal message to the bot does not answer a waiting task. The answer is shown in the thread as your message and written into the background chat as the next user message. The task then continues.

When a task finishes or fails, the row updates. The app appends a hidden status note to the bot transcript and runs one bot turn. The note is not shown as a user bubble. The bot can then say what happened in the thread.

## Failures

If `start_task` cannot create the chat, the thread shows that failure as a bot message and no task row is added.

If the background chat stops with an error, the row becomes failed. That error text is the hidden status note, and the bot turn runs as it does for any other finish.

If a write in the bot folder fails, the tool error goes back to the bot model. The thread does not show the tool call. The model can say that the note was not saved.

Deleting a bot deletes its task conversations and removes `bots/<bot id>/`. It does not change the project.

## Testing

- A bot does not appear in the project chat list. A task does not appear there either.
- `start_task` creates a conversation on the same project or group with `parent_id` set to the bot, and the bot thread gains a running row.
- The bot's file tools accept a path inside `bots/<bot id>/` and refuse a path outside it.
- A shell approval for a task is delivered to the bot thread. Allow runs the command. Deny records a skip.
- An answer typed on a waiting task row is appended to that background chat, and that turn continues. A normal message to the bot does not.
- The bot thread renderer omits tool calls and shows task rows.
- The bot system prompt includes the instructions and the folder path.

## Out of scope

No schedules, routines, or memory beyond the bot folder. No steering a running task. No bot icon. No separate model picker. No file list in the bot screen. The bot folder is not inside the project and is not committed. The bot does not edit the project itself.
