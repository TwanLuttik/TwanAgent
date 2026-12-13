# Rust fix tracker

Fixes from the rust / service review. Each item is owned by one agent so the edits do not overlap.

Status: `pending` | `in_progress` | `done` | `blocked`

## Local turn, git, Windows URLs, desktop stream errors

| Id | Status | Fix |
| --- | --- | --- |
| git-switch | done | `git switch -c <name>`, not `git switch -c -- <name>` |
| stream-cancel | done | A replaced local turn must not reuse the old cancel flag, and must not remove the new one |
| commit-paths | done | Named-path commits record only those paths |
| win-open | done | Windows opens URLs without `cmd /C start` |
| desktop-stream-fail | done | A provider failure after reasoning is still a failure |

## Hosted turn engine

| Id | Status | Fix |
| --- | --- | --- |
| claude-thinking | done | Keep signed Claude thinking blocks and send them back |
| turn-race | done | One turn per conversation, claimed under the lock |
| stream-timeout | done | 10 minutes is idle time, not the whole request, and a flowing timeout is not an outage retry |
| thinking-error | done | An error during thinking is not saved as "Done." |
| shell-nonce | done | An ask-mode answer cannot approve the next command |
| bot-outcome | done | Bot success looks at the last assistant message only |
| double-error | done | A failed turn publishes one error |
| key-file-rename | done | Provider key save renames over the file and does not delete it first |

## SSH, remote files, updates, secrets

| Id | Status | Fix |
| --- | --- | --- |
| host-key | done | Host-key trust is checked before credentials are sent. No `accept-new` |
| ssh-user | done | SSH username cannot be an OpenSSH option. `--` before the destination |
| remote-delete | done | Remote delete quotes the path in the error text |
| remote-symlink | done | Remote read and write do not follow a symlink out of the project |
| ssh-exit | done | A missing exit status or a timeout is not success |
| ssh-alive | done | A dead SSH session is not reused, and `ssh -W` is killed on drop |
| update-digest | done | An update with no digest is refused |
| secret-storage | done | Provider keys and pairing tokens are not left in plaintext when the keychain save works. `app.db` is `0600`. Dropped files cannot read the app data dir |

## Skills and MCP

| Id | Status | Fix |
| --- | --- | --- |
| mcp-enable | done | A project MCP server does not start until it is enabled |
| mcp-token | done | OAuth tokens match `name:url` only |
| skill-symlink | done | Skill files cannot point outside the skill directory |
| mcp-length | done | MCP `Content-Length` is capped |
