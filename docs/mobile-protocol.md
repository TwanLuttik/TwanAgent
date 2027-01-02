# TwanAgent mobile protocol v1

The phone talks to a gateway limited to captains, creating them and editing their settings, and
read-only usage. The desktop runs one for local
captains and usage, and each `twanagent-server` runs one for its own captains. Deterministic test vectors are in
[`mobile-protocol-vectors.json`](mobile-protocol-vectors.json).

## Conventions

- JSON with `snake_case` keys. All binary values are base64url without padding.
- Times are Unix milliseconds. `?` marks an optional field. Optional fields are omitted, not `null`,
  except where `null` is listed (`plan`, `choice`, `context_window`, and the fields marked so under
  [Captain settings](#captain-settings)).
- Receivers ignore unknown fields.
- WebSocket at `ws://host:8742/mobile/v1`. Default port 8742. IPv6 hosts are bracketed:
  `ws://[fd7a:115c:a1e0::1]:8742/mobile/v1`. Every entry in an `endpoints` list is a full URL like this.
  Debug builds of the desktop listen on 8743, so they can run beside a release build.
- Confidentiality and authentication come from the handshake below, not from TLS.

## Signed envelopes

`Signed = { payload, sig }`

- `payload` = base64url(UTF-8 JSON).
- `sig` = Ed25519(owner key, UTF-8(`"twanagent-mobile-v1:" + kind + ":"`) || raw payload bytes).
- Verify the signature over the raw bytes before parsing them. Never re-serialize.

| kind | payload |
| --- | --- |
| `host` | `{ v:1, host_id, name, kind:"desktop"\|"server", key, issued_at }` |
| `device` | `{ v:1, device_id, name, key, scope:"captains", issued_at }` |

`key` is a 32-byte Ed25519 public key. Reject `v != 1`, an unknown host kind, or a scope other than `captains`.

The owner fingerprint shown on the desktop is the first 8 bytes of SHA-256(owner public key) as
lowercase hex in groups of four: `1a2b-3c4d-5e6f-7a8b`.

## Pairing link

`twanagent://pair?d=` + base64url(JSON `{ v:1, identity, identity_name, endpoints:string[], secret, expires_at }`)

`identity` is the owner public key the phone pins. `secret` is 32 random bytes, single use, valid for
5 minutes. Only the desktop gateway accepts pairing. The phone keeps the secret in memory only.

A link carries at most 6 endpoints. The phone rejects a link with more, and before dialing shows every
endpoint it may dial, each labeled by its own network (Tailscale, local network, this device, internet).

## Handshake

`hello` and `challenge` are WebSocket text frames.

1. C→S `{ t:"hello", v:1, eph, nonce }` — `eph` is a fresh X25519 public key, `nonce` 32 random bytes.
2. S→C `{ t:"challenge", v:1, eph, nonce, cert:Signed, sig }`

```
T = SHA256(UTF8("twanagent-mobile-v1:hs") || c_eph || c_nonce || s_eph || s_nonce || SHA256(raw cert payload bytes))
challenge.sig = Ed25519(host key, UTF8("twanagent-mobile-v1:host-hs:") || T)
```

The client verifies `cert` against the pinned identity and `sig` against `cert.key`. When reconnecting
it checks that `cert.host_id`, `cert.kind`, and `cert.key` equal the `Host` it holds: the desktop's key
is pinned at pairing and each server's key comes from the desktop's directory. Pairing requires
`cert.kind == "desktop"`.

```
shared = X25519(own ephemeral secret, peer eph)   // reject an all-zero result
c2s = HKDF-SHA256(ikm=shared, salt=T, info="twanagent-mobile-v1:c2s", length=32)
s2c = HKDF-SHA256(ikm=shared, salt=T, info="twanagent-mobile-v1:s2c", length=32)
```

Every later frame is a binary WebSocket frame: ChaCha20-Poly1305 (IETF) `ciphertext || tag` of UTF-8 JSON.
The 12-byte nonce is 4 zero bytes || u64 big-endian counter. Each direction counts from 0 and adds 1 per
frame. AAD is empty. Any decryption failure, or a text frame after the challenge, closes the connection.
WebSocket ping/pong control frames are not counted.

```
devsig = Ed25519(device key, UTF8("twanagent-mobile-v1:dev-hs:") || T)
```

3. First encrypted C→S frame, one of:
   - `{ t:"auth", grant:Signed, sig:devsig }`
   - `{ t:"join", … }`, pairing by address (below).
   - `{ t:"pair", key, name, platform, proof, sig:devsig }` with
     `proof = HMAC-SHA256(secret, UTF8("twanagent-mobile-v1:pair:") || T || raw device public key)`.
     `name` is clipped to 60 characters; `platform` is a short string such as `ios` or `android`.
4. S→C `{ t:"ready", grant:Signed, host:Host, hosts:Host[], features:string[] }`
   or `{ t:"denied", code, message }` followed by close.

`features` currently contains `"captains"`, `"liveness"`, and `"settings"`, plus `"relay"` and `"usage"` on the desktop. With
`"liveness"` the host answers `ping` at once, ahead of requests still running, so a client can use a
short timeout to notice a dead connection. Without it `ping` queues behind earlier requests. On reconnect the client
keeps the grant it already holds.

| code | meaning |
| --- | --- |
| `revoked` | Desktop only. The grant was revoked or is unknown. Sent only after the device proved it holds the key. |
| `unknown` | Server only. The desktop hasn't listed this device there, or removed it. The client keeps its credentials and retries. |
| `expired` | The pairing secret expired, was already used, or no pairing is open. |
| `invalid` | Bad signature, grant, proof, or malformed frame. |
| `unsupported` | Wrong protocol version, or pairing on a server. |
| `declined` | Pairing by address only. The user declined on the desktop. |
| `cancelled` | Pairing by address only. The desktop closed or replaced the pairing offer. |
| `busy` | Pairing by address only. Another request is waiting, or too many were made. |

Errors before encryption may arrive as a plain text `{ t:"denied", code, message }`. That frame is not
authenticated, so the client must not wipe credentials because of it. Only an authenticated `revoked`
from the pinned desktop wipes credentials; the client treats `revoked` from a server as `unknown`.

### Pairing by address

Without a link the phone knows neither the owner key nor a secret. Trust comes from the user comparing
a short code on both screens. The phone accepts a typed Tailscale address (100.64.0.0/10,
fd7a:115c:a1e0::/48, bare IPv6 allowed), a MagicDNS name (`*.ts.net` or a single label), a private LAN
address, a `.local` name, or loopback, with an optional port. It rejects every other address and always
dials `ws://host:port/mobile/v1`.

`hello` and `challenge` are unchanged. The phone reads the certificate payload without verifying it,
requires `kind == "desktop"`, and verifies `challenge.sig` against its `key`. All later frames are
encrypted as usual. Each `tag:` below is UTF-8(`"twanagent-mobile-v1:" + tag + ":"`).

1. C→S `{ t:"join", key, name, platform, commit, sig:devsig }`. The phone draws 32 random bytes
   `c_secret` and sends `commit = SHA256(tag("join-commit") || T || device key || c_secret)`.
2. S→C `{ t:"join_nonce", nonce:s_secret, identity, identity_name, expires_at }`. The desktop checks
   `sig`, that a pairing offer is open, and the limits below, then draws 32 random bytes `s_secret`.
   The phone now verifies `cert` against `identity`.
3. C→S `{ t:"join_reveal", nonce:c_secret }`. The desktop checks it against `commit`.
4. Both compute
   `D = SHA256(tag("join-code") || T || identity || host key || device key || c_secret || s_secret)`
   and show `u64 big-endian(D[0..8]) mod 1000000` as six digits. `T` covers both ephemeral keys and
   nonces and the certificate. The phone is bound to `c_secret` before it sees `s_secret`, and the
   desktop picks `s_secret` before it sees `c_secret`, so neither side, nor anyone in between, can
   search for a matching code. Each attempt is one guess in a million.
5. C→S `{ t:"join_confirm" }` when the user confirms on the phone, or `{ t:"join_cancel" }`.
   S→C `{ t:"join_approved" }` when the user approves on the desktop. Either may come first.
6. Once both have agreed, the desktop uses up the offer and answers `ready` with the same grant as QR
   pairing. The phone must refuse a `ready` that arrives before it sent `join_confirm`, and pins
   `identity` and the host key only then.

The desktop shows the code only after a valid reveal. It accepts `join` only while a pairing offer is
open, holds one request at a time, and allows 5 attempts per offer (counted when `s_secret` is sent)
and a burst of 8 across offers, refilling one every 15 seconds. The reveal must arrive within 10
seconds and both answers within 2 minutes or before the offer expires, whichever is first. Declining,
cancelling on the phone, or timing out ends that request and leaves the offer open for another attempt.
Closing or replacing the offer, or using its QR secret, ends the request with `cancelled`. Failed
attempts don't count against the QR secret. A desktop that predates this answers `invalid`.

### Choosing an address

A client may race several endpoints of one host, starting them a few hundred milliseconds apart and
keeping at most 3 open. It races only up to a verified `challenge`. The first verified one wins, the
others are closed, and only the winner sends its first encrypted frame, so a pairing secret is never
spent twice.

The desktop's own entry in `hosts.changed` carries its current endpoints, so a phone connected over the
local network learns a Tailscale address that appears later. A client may remember earlier endpoints
and let the user add addresses. An address only decides where to dial; every check above still applies.

## RPC

```
C→S  { id:number, method, params, host? }
S→C  { id, result } | { id, error:{ code, message } }
push { event, data, host? }
```

`id` is a non-negative integer chosen by the client. Requests on one connection are handled in order,
except the `usage.*` methods, which are answered beside the others and may arrive later.
A reply to `captain.open` arrives before any event for that subscription.

Error codes: `forbidden`, `not_found`, `invalid`, `conflict`, `unavailable`, `rate_limited`, `internal`.
Unknown methods return `forbidden`. Unknown or mistyped params return `invalid`.

### Routing

`host` is accepted only by the desktop gateway, to relay to a server whose `Host.relay` is `true`.
Omit it to talk to the host on the other end of the socket. Events for a relayed host carry the same
`host`. `ping`, `hosts.list`, `device.leave`, `usage.accounts`, and `usage.history` are never relayed; sending them with
`host` returns `invalid`. A `host` on a server connection, or one that is not relayable, returns `forbidden`.

The desktop marks every server it owns `relay: true`, including servers that also have
direct endpoints, unless its latest attempt to reach that server failed. A relayed call wakes a
dropped link, and returns `unavailable` if the server can't be reached. The phone should prefer a direct connection when `endpoints` is non-empty and fall
back to the relay when that fails.

### Host directory

The desktop's `hosts` list (in `ready`, `hosts.list`, and `hosts.changed`) is authoritative. The client
pins each server's `key` from it, ignores entries without a key or of kind `desktop`, and drops every
host the list leaves out or lists with another key, closing its connection. A server's own `hosts`
list is a copy of the desktop's last sync with `relay: false`; the client ignores it. While the desktop
is away the client uses the last directory it stored.

## Types

```ts
Host     { id, name, kind:"desktop"|"server", endpoints:string[], relay:boolean, key }
Captain  { id, name, project, avatar, color, seed, status:"idle"|"working"|"needs_you"|"error",
           status_text, preview, updated_at, unread:boolean, approvals:number, members_active:number,
           parent_id?, child_phase?, color_id?, news?:News }
News     { id, kind?:"reply"|"finished"|"findings"|"error", text?, at?, seen?:true,
           ask?:{id,kind:"question"|"approval"|"desktop",text}, muted?:true, pending?:true }
Tool     { name, label, status:"running"|"done"|"error" }
Message  { id, role:"user"|"captain"|"member"|"system", author, text, at, tools?:Tool[],
           card?:{kind,title,data}, suggestions?:string[], images?:Image[], feed?:Feed, docs?:Doc[] }
Live     { running:boolean, status, text, tools:Tool[], activity? }
Image    { id, name, width, height, member_id?, url?, file?:true, doc_id? }
Doc      { id, ref, name, path?, member_id? }
Member   { id, name, role, status:"queued"|"working"|"done"|"failed"|"stopped", goal, activity,
           started_at, ended_at? }
Plan     { title, steps:{text,status:"todo"|"active"|"done"|"skipped",member?}[] }
Approval { id, who, member_id?, title, detail, at, desktop_only?:true }
Choice   { id, question, options:{label,detail?}[], multiple:boolean, recommended? }
Snapshot { captain, messages:Message[], from:number, reset:boolean, has_more:boolean, cursor,
           live, members:Member[], plan:Plan|null, approvals:Approval[], choice:Choice|null,
           model?:ModelSettings }
ModelSettings { model, effort, context_window:number|null, provider }
ModelGroup    { id, label, available:boolean, models:ModelOption[] }
ModelOption   { id, name, efforts:{id,label}[], default_effort, context_window:number|null,
                context_windows:number[] }
```

- All ids, `cursor`, and `Live.status` are strings. `cursor` is opaque.
- `Captain.color` is `#rrggbb`. `color_id` is the desktop palette name (`blue`, `tide`, `dusk`, …), which
  tells apart gradients that start with the same color. Ignore unknown names. `avatar` is the desktop's stored mark name (may be empty; the desktop
  draws every captain as a sphere from `color` and `seed`). `seed` is an integer.
- `project` is a display name. `child_phase` is `active`, `paused`, `done`, or `closed`.
- `Captain.news` is the latest thing worth a notification, so a client need not open every chat. Hosts
  that support it always send it; an empty `id` means nothing yet. A new `id` is a new occurrence, and
  the user's own messages never produce one. `seen` means it was already read, `ask` is the newest
  thing waiting for the user, `muted` that the captain's notifications are off, and `pending` that
  queued work will carry on. Older hosts, and older desktops relaying for a server, leave it out.
- `Message.text` is markdown and may be empty when `tools` or `card` is present. `tools` ran before
  `text`, so draw them above it. A message holding only tools gains its text later under the same id. `author` is a display
  name. `at` falls back to the nearest known time when a stored row has none.
- `Message.id` is stable while the transcript is append-only.
- `Approval.detail` is plain text, shown whole and left to right, never clipped. Without `desktop_only`
  it is the complete action; the only rewrite allowed is `~` for the host user's own home folder.
  `desktop_only` is set when the text was redacted or shortened (over 4,000 characters), is empty, or
  holds control, bidi, invisible, or right-to-left characters or long runs of blank space. `detail` is
  then a scrubbed preview, the client tells the user to review it on the desktop, and only denying works.
- `Choice.recommended` is the label of one option. `options` may be empty (free-text question).
- `Member.role` is `scout`, `builder`, `tester`, `reviewer`, or `macro`.
- Steps that need a credential or an interactive terminal appear as a `system` message (and in
  `Live.status`) saying they must be finished on the desktop. They are never an `Approval` or `Choice`.

### Model settings

`Snapshot.model` is present only on hosts that support `captain.models` and `captain.set_model`. Hide
the control without it. `model` is empty when none was chosen, and may name a model the host no longer
lists. `provider` and `ModelGroup.id` are `xai`, `anthropic`, `minimax`, `openai`, or `deepseek`; groups
come in the desktop picker's order. `available` is false when the host has no access to that provider.
`context_windows` is empty when there is nothing to choose. No credentials or accounts are exposed here. Account limits
and labels appear only in the read-only [usage](#usage) view.

### Cards

`card.data` has the shape of the `show_card` / `set_plan` arguments, including `kind` and `title`:

```ts
stats    { kind, title, note?, stats:{label,value,change?,tone?:"good"|"bad"|"neutral"}[] }
chart    { kind, title, note?, chart?:"bar"|"line", unit?, points:{label,value:number}[] }
findings { kind, title, note?, action?, findings:{title,detail?,severity?:"high"|"medium"|"low"|"info",path?}[] }
files    { kind, title, note?, files:{path,note?}[] }
plan     { title, steps:{text,status,member?}[] }
```

`stats[].value` is always a string. To act on findings, send a normal `captain.send`.

Findings in a feed also carry `after` (`open`, `taken`, or `answered`) and `picked`, the titles
already acted on.

### Feed

`Message.feed` describes the item as the desktop captain chat draws it. The host builds it with the same
rules as `src/lib/captain-timeline.ts`: which messages show, their order, grouping, and folding of working
notes. `role`, `text`, `tools`, and `card` stay filled for older clients. Draw an unknown `kind`, or a
message without `feed`, the plain way. Empty fields and `false` flags are left out.

```ts
user     { quote?:{who,text} }                       // text and images on the message
captain  { ask?:{id,open,answered,picked:string[]}, failed?, retry? }
handoff  { id }                                      // author is the other captain
brief    { id }                                      // author is the parent captain
note     { detail? }
steps    { count, notes?:{at,text}[], trailing? }    // text is the summary; note goes before tools[at]
event    { type, label, subject?, detail?, trigger? }
plan     { title, steps:{text,status,member?,state,member_id?}[], current?, moving? }
card     {}                                          // card on the message
team     { runs:Run[] }
child    { id, task?, summary?, phase? }             // author is the child's name
macro    { what:"run"|"proposal", id, name, status?, reason?, description?, error?,
           started_at?, ended_at?, steps?:{title,status,ms?,error?}[], approval_id? }
Run      { key, id, name, role?, task?, resumed?, by_user?, later?, started?, stands?, started_at?,
           ended_at?, report?, outcome?:"done"|"failed"|"stopped", notes?:{from,text}[],
           work?:{steps?,files?,additions?,deletions?,paths?,checks?:{kind,ok,label}[]},
           images?:Image[], plan?:Plan, cards?:Card[] }
```

- Any item may have `untimed: true`: `at` is a fallback, so show no time divider.
- `steps` with `trailing` belongs to the running turn and is drawn inside the status line.
  `Live.activity` is that line. Replies appear once saved, so `Live.text` is not drawn.
- `ask.id` matches `Choice.id` while the question is open. `retry` is the text to send to try again.
- A run without `outcome` takes its live state from `members` and `approvals` by `id`. Draw those
  approvals, and a macro's `approval_id`, inside the card.
- `event.type` is `memory`, `forgot`, `job`, `routine`, `follow_up`, `unscheduled`, or `handoff`.
- Plan step `state` is `todo`, `done`, `skipped`, `working`, `checking`, `queued`, `waiting`, `failed`,
  `stopped`, or `paused`.
- Items change in place as work goes on and arrive again through `captain.update`.

### Images

`Image.id` is opaque. It resolves only among the images in that captain's transcript, or in the
transcript of its member named by `member_id`. `url` is the page a screenshot shows. `file` marks an
attachment that isn't a picture and can't be fetched with `captain.image`. When it is a readable
markdown file, `doc_id` opens it with `captain.doc`, passing the image's `member_id`.

### Documents

`Message.docs` lists the markdown files (`.md`, `.markdown`, any case) that message refers to and that
`captain.doc` will serve. It appears on captain messages from `captain.open`, `captain.history`, and
`captain.update`, and on `member.open` messages. Desktop and server gateways both serve documents, also
through `host`, under the usual `captains` grant. There is no feature flag: older hosts omit `docs`.

- `id` is opaque and stable for one file in one conversation. The phone never sends a path.
- `ref` is the reference exactly as it stands in a string of that same message, for literal matching:
  - inline code: the trimmed content between the backticks, with any `:12` or `#L12` suffix;
  - a link `[x](target)`: the target as written, without `<>` or a title, with any `#anchor` or `?query`;
  - a bare mention: the path without surrounding punctuation;
  - `files[].path`, `findings[].path`, and `Run.work.paths[]`: the whole string.
- Each `ref` appears once per message and several may share an `id`. One list of at most 40 covers the
  whole message, including nested feed text, runs, and cards.
- `name` is the file name. `path` is relative to the project (`alias/rest` in a project group) and is
  absent for attachments and scratch files.
- `member_id` is set on documents listed by `member.open`. Pass it back to `captain.doc`.

The host recognizes these forms, `file://` links, and `scratch://` files, and skips fenced code, web
links, and globs. Absolute paths inside the project arrive already shortened to project paths, and
absolute scratch paths as `scratch://<folder>/<file>`. A short name such as `plan.md` that isn't at the
project root matches the one file of that name the conversation's tools read or wrote, or an attachment.

Only text written by the captain or its team counts. User messages, `quote`, `retry`, `suggestions`,
tool labels, failures, notes, macros, incoming handoffs, and tasks or notes the user gave a member never
add documents. Attachments on user messages do, since a phone can't attach files.

`captain.doc` works out the allowed set again from that conversation on every call. It reads only
regular markdown files inside the captain's project, the scratch folders of the captain and its members,
or their attachment folders. Links are resolved first and the target must itself be a markdown file
inside the same folder. `.git` and app data are refused.

### Applying messages

- `reset: true` — replace everything held with `messages`. `from` is 0.
- `reset: false` — keep the first `from` messages held and append `messages`.
- `from` counts from the oldest message delivered by the last reset, so messages fetched with
  `captain.history` are kept in front of that window and are not counted. On a reset, drop them too.
- In `captain.update`, `messages` always comes with `from`, `reset`, and `cursor`. When `reset` is true
  there, the optional `has_more` field is included too.
- Store `cursor` together with the window it describes.

## Methods

| method | params | result |
| --- | --- | --- |
| `ping` | `{}` | `{ at }` |
| `hosts.list` | `{}` | `{ hosts }` |
| `captains.list` | `{}` | `{ captains }` |
| `captain.open` | `{ captain_id, cursor?, limit? }` | `Snapshot` |
| `captain.history` | `{ captain_id, before, limit? }` | `{ messages, has_more }` |
| `captain.close` | `{ captain_id }` | `{}` |
| `captain.send` | `{ captain_id, text, client_id }` | `{ queued:boolean }` |
| `captain.stop` | `{ captain_id, member_id? }` | `{}` |
| `captain.approve` | `{ captain_id, approval_id, allow:boolean }` | `{}` |
| `captain.choose` | `{ captain_id, choice_id, answers:string[] }` | `{}` |
| `captain.seen` | `{ captain_id }` | `{}` |
| `member.open` | `{ captain_id, member_id }` | `{ member, messages, live }` |
| `captain.image` | `{ captain_id, image_id, member_id?, size?:"thumb"\|"full" }` | `{ mime, data, width, height }` |
| `captain.doc` | `{ captain_id, doc_id, member_id? }` | `{ id, name, path?, text, bytes, modified_at?, truncated?:true, docs?:Doc[] }` |
| `captain.models` | `{ captain_id }` | `{ groups:ModelGroup[], current:ModelSettings }` |
| `captain.set_model` | `{ captain_id, model, effort?, context_window? }` | `ModelSettings` |
| `captain.setup` | `{}` | `{ projects:Project[], groups:ModelGroup[], default_model }` |
| `captain.create` | `{ client_id, name, project_id, color_id?, seed?, job?, model?, routine?:NewRoutine, utc_offset_minutes? }` | `{ captain:Captain, warning? }` |
| `captain.settings` | `{ captain_id }` | `CaptainConfig` |
| `captain.tools` | `{ captain_id }` | `{ skills:string[], connectors:string[] }` |
| `captain.update_settings` | `{ captain_id, patch:Patch, utc_offset_minutes? }` | `CaptainConfig` |
| `captain.memory_save` | `{ captain_id, memory_id?, text }` | `{ memories:Memory[] }` |
| `captain.memory_delete` | `{ captain_id, memory_id }` | `{ memories:Memory[] }` |
| `captain.routine_save` | `{ captain_id, routine_id?, title?, prompt?, trigger?, enabled?, quiet?, utc_offset_minutes? }` | `{ routines:Routine[] }` |
| `captain.routine_delete` | `{ captain_id, routine_id }` | `{ routines:Routine[] }` |
| `captain.routine_run` | `{ captain_id, routine_id }` | `{ routines:Routine[] }` |
| `usage.accounts` | `{ refresh?:boolean }` | `{ fetched_at, accounts:UsageAccount[] }` |
| `usage.history` | `{ refresh?:boolean, utc_offset_minutes?:number }` | `{ generated_at, reports:UsageReport[] }` |
| `device.leave` | `{}` | `{}` |

- `captain.open` subscribes. One captain is open per connection; opening another (on any host) replaces it.
- `limit` defaults to 50 and is capped at 200. `before` is the id of the oldest held message.
  History is oldest first.
- `captain.send`: `text` up to 20,000 characters. `client_id` is a client-chosen string up to 128
  characters. Repeating it for the same device and captain returns the first result without sending
  again. The host remembers its latest 1,000 across restarts, whether they came directly or relayed.
  `queued` is true when the captain is busy and the message waits for the current turn. Queued
  messages survive a restart of the host and are delivered once. Several queued messages arrive
  together as one user message, joined by blank lines. The host may rewrite text, for example to hide
  a home path, so a delivered message is not always identical to what was sent.
- `captain.stop` without `member_id` stops the captain and its team and drops its queued messages.
- `captain.choose`: one answer unless `multiple`. An answer is normally an option label; free text is
  accepted, as on the desktop. Several answers are joined with newlines.
- `captain.approve` and `captain.choose` return `conflict` when the item was already settled.
  Approving a `desktop_only` approval returns `forbidden`.
- `member.open` returns the latest 100 messages and does not subscribe. Call it again after
  `member.update` to refresh.
- `captain.image` returns standard base64 `data` as PNG, JPEG, or GIF. `thumb` (default) fits 800 px
  and about 160 KiB, `full` 2048 px and about 1.2 MiB. An id outside that conversation is `not_found`.
- `captain.doc` returns the markdown source in `text`, scrubbed like chat text. `bytes` is the size on
  disk. At most 256 KiB is sent, cut at a line or character boundary with `truncated`. `docs` lists
  references inside `text`, resolved against the document's folder first, and only those already
  reachable from the same conversation. An unknown or out-of-scope id is `not_found`; an unreadable or
  non-text file is `unavailable`. The reply may arrive after replies to later requests.
- `captain.set_model` stores the choice through the same path as the desktop composer. An unlisted
  model is `not_found`, an unavailable provider `unavailable`, and an `effort` or `context_window` the
  model doesn't offer `invalid`. Omitted values carry over when the model offers them, else fall back to
  its defaults. During a turn the change applies from the next one.
- `device.leave` revokes this device, replies, and closes.

## Captain settings

Desktop and server gateways both serve these methods, also through the relay. Hosts that support them
list `"settings"` in `features`. A relayed host sends no `ready`, so the client just calls: a relay to an
older server answers `forbidden`. For `captain.setup`, `captain.settings`, and `captain.tools` that means
the host is too old. On writes, `forbidden` means a locked field was sent.

Here `null` appears only where written and means default, all, or inherit.

```
Project    { id, name }
RuleValue  = "" | "allow" | "ask" | "deny"
RuleKey    = "shell" | "edits" | "commit" | "mcp" | "routines" | "handoff"
Rules      { shell, edits, commit, mcp, routines, handoff: RuleValue,
             allow_commands:string[], ask_commands:string[] }
RoleKey    = "scout" | "builder" | "tester" | "reviewer" | "small" | "wake"
RoleModel  { model, effort }
Memory     { id, text, updated_at, locked?:true }
Routine    { id, title, prompt, trigger, utc_offset_minutes, enabled, quiet,
             next_run?, last_run?, last_status?, locked?:("title"|"prompt")[] }
NewRoutine { title?, prompt, trigger, quiet }
Macro      { id, name, description, ask_first:boolean,
             steps:{ title, type:"shell"|"script"|"edit"|"commit"|"ai" }[],
             last_run?:{ status, at } }

CaptainConfig {
  captain:Captain, job:string, skills:string[]|null, connectors:string[]|null, rules:Rules,
  max_followups:number|null, muted:boolean, max_members:number|null,
  role_models:{ [RoleKey]?:RoleModel }, memories:Memory[], routines:Routine[], macros:Macro[],
  locked?:("name"|"job"|"rules.allow_commands"|"rules.ask_commands")[]
}

Patch { name?, color_id?, seed?, job?, skills?:string[]|null, connectors?:string[]|null,
        rules?:Partial<Rules>, max_followups?:number|null, muted?, max_members?:number|null,
        role_models?:{ [RoleKey]?:RoleModel|null } }
```

- An empty `RuleValue` follows the chat's permissions. An empty `RoleModel` field inherits.
- `skills` and `connectors` are `null` for everything enabled in the project.
- `max_followups`: `null` is automatic (4), 0 is off, at most 12. `max_members`: `null` is the default
  (2), otherwise 1 to 6. `role_models` is always present, `{}` when empty.
- `macros` are read-only and list the macros this captain created. Commands, scripts, and output stay
  on the host; a step named after its command gets a generic title. `last_run.status` is `waiting`,
  `running`, `done`, `failed`, `stopped`, `interrupted`, or `declined`.
- Lists come in the host's order.

### Creating

- `captain.setup` lists projects the user already has in TwanAgent on that host. On the desktop these
  are the local projects in its sidebar that aren't missing. On a server they are the projects the
  desktop has added there, sent along with each sync and kept while the desktop sleeps; a server that
  never received that list offers the projects its captains use. `projects` may be empty.
- `Project.id` is opaque and stays valid across reconnects to the same running host. The host never
  accepts a path. `name` is for display; two projects with one name get a parent folder or a number.
- `groups` is `[]` and `default_model` is `""` when the host offers no models. The default follows the
  desktop's default for new captains.
- `captain.create`: `client_id` (up to 128 characters) is idempotent per device, like `captain.send`,
  and survives a restart. The host generates the id. `color_id` defaults to `blue`, `seed` to a random
  one, and `model` to `default_model`. An unlisted model is `not_found`. `warning` is set when the
  captain exists but its model or routine couldn't be saved. The captain can be opened at once and
  starts with the host's default permissions.

### Editing

- The captain's own model stays on `captain.models` and `captain.set_model`.
- `patch` holds only changed fields. `rules` and `role_models` merge per key, and a `null` role clears
  it. Everything is checked before anything is written. Unknown keys are `invalid`.
- A non-empty role `model` must be listed by the host unless it is unchanged. The host picks the context
  window and a valid effort. An empty `model` with an `effort` keeps the captain's model at that effort.
- `skills` and `connectors` entries must be available on the host or already stored for that captain,
  at most 100 each. Names that scrubbing would alter are left out and kept when a list is saved.
- `utc_offset_minutes` is minutes east of UTC, -840 to 840, and is stored as the captain's clock. For
  routines it applies to new ones and whenever `trigger` is sent; otherwise the stored one stays.
- `captain.routine_save` without `routine_id` creates one: `prompt` and `trigger` are required,
  `enabled` defaults to true and `quiet` to false, and an empty title is taken from the prompt. With
  `routine_id`, omitted fields keep their values, so `{ captain_id, routine_id, enabled }` just toggles.
- Triggers: `every 30m`, `every 2h` (5 minutes to 7 days), `daily 09:00`, `weekdays 09:00`,
  `weekly mon 09:00` (`mon` to `sun`), `once 2027-01-31 09:00`, `ci_failed`, `new_issue`, `new_pr`,
  `new_commit`, and `once <event>`.
- A locked field holds text that was scrubbed or cut. The client shows it read-only, and sending it is
  `forbidden`. Locked memories and routines can still be deleted, and locked routines toggled,
  rescheduled, and run. Text whose only change is the host user's home folder shown as `~` stays
  editable, and the host restores the folder on save. A command list longer than 50 is locked too.
- Changes to name, color, or seed also arrive through `captains.changed` and `captain.update`. The
  desktop window follows them, for servers within about 15 seconds.

### Bounds

`name` 1 to 48 characters after trimming; `job` up to 6,000; a memory 1 to 1,000, 80 per captain; a
routine title up to 80 and prompt 1 to 4,000, 20 per captain; each command list up to 50 entries of up
to 200 characters; `color_id` one of `blue`, `violet`, `rose`, `amber`, `green`, `cyan`, `tide`, `dusk`,
`flare`, `aurora`; `seed` an integer from 0 to 2147483647. Input over a limit is `invalid`, a full
memory or routine list `conflict`, and an unknown id `not_found`. Error messages are safe to show.

Deleting a captain, moving one to another project, and running or editing macros are not offered.

## Usage

Read-only plan limits and token history. Only a desktop that lists `"usage"` in `features` offers it.
It already copies server usage into its own log, so it is the single source. Servers answer
`forbidden`, and the desktop answers `invalid` when `host` is set. Existing `captains` grants cover it.

```
UsageAccount { id, provider, name, detail?, connected:boolean, windows:UsageWindow[],
               balance_cents?, balance_currency?, credit_status?:"available"|"exhausted"|"api", fetched_at? }
UsageWindow  { id, label, used_percent:number, resets_at?, window_ms? }
UsageReport  { range:"24h"|"7d"|"30d"|"90d", tokens, usd, buckets:UsageBucket[],
               providers:UsageProviderGroup[], projects:UsageGroup[],
               mix:{ input, cached, output, saved_usd }, unpriced_tokens, chats:number, avg_turn_ms? }
UsageBucket  { at, tokens, usd, by_provider:{ [provider]: { tokens, usd } } }
UsageGroup   { id, name, provider, tokens, usd, server_tokens, priced:boolean }
UsageProviderGroup = UsageGroup & { models:UsageGroup[] }
```

`provider` is `xai`, `anthropic`, `minimax`, `openai`, `deepseek`, or `other`. Credentials, workspace
paths, conversation ids, chat titles, raw log rows, and provider errors are never sent.

### Accounts

- One entry per saved Claude login and one per other provider, in the order Grok, Claude, MiniMax,
  OpenAI. Providers without a login on the desktop are left out.
- `id` is opaque and stable for a login. `name` is the provider's display name. `detail` is the label
  the desktop shows under it, such as a plan, an email address, or the name given to a saved login.
- `connected: false` means the login exists but can't be read. It has no windows, balance, or `fetched_at`.
- `used_percent` is 0–100 spent for every provider. `windows` are the ones the desktop's limits view
  shows, in its order: all of Claude's, MiniMax's session and weekly ones, and the single most relevant
  one elsewhere. Labels are short, such as `5h`, `Week`, `Opus week`, `Extra usage`. `id` is unique
  within the account. A Claude window that has reset since the reading comes back empty without `resets_at`.
- `window_ms` is the length of the allowance. For an unrecognized window it is only the time left
  until the reset. The phone computes any forecast itself.
- `fetched_at` on an account is when that reading was taken. The top-level one is the newest of them,
  or the current time when there are none.
- The desktop reuses readings for 2 minutes, or 30 seconds with `refresh`. Saved Claude logins keep
  their 15-minute cache unless `refresh` is set. Providers are asked concurrently and the reply waits
  at most 8 seconds. A slower provider is answered from its last reading and keeps loading. A failed
  read keeps the last good reading for up to a day.

### History

- `reports` always holds `24h`, `7d`, `30d`, and `90d`, in that order. Numbers match the desktop's
  usage overview over the same 90 days. Prices and model names come from `src/lib/model-rates.json`.
- `utc_offset_minutes` is whole minutes east of UTC, from -840 to 840, and defaults to the desktop's
  offset. It fixes day boundaries for the whole report.
- Buckets are oldest first and `at` is the start. `24h` has 24 one-hour buckets ending at
  `generated_at`, so they don't sit on clock hours. Other ranges have one bucket per day ending today.
  `by_provider` lists only providers with usage in that bucket.
- `usd` is an estimate at list prices. `unpriced_tokens` had no price. `priced` is false when nothing
  in a group had one. `server_tokens` is the part recorded on servers.
- `mix.input` is uncached input, `mix.cached` cached input, `mix.output` generated tokens, and
  `mix.saved_usd` what caching saved. `chats` counts chats in the range. `avg_turn_ms` is rounded.
- Groups are sorted by tokens, largest first. `projects` holds at most 30, with `provider: "other"`,
  an opaque `id`, and a display name. A provider lists at most 60 models.
- Reports are reused for 30 seconds, or 5 with `refresh`. New server usage is copied in the background
  from servers already connected, at most every 5 minutes. With `refresh` that is once a minute and
  the reply waits up to 2 seconds for it. `unavailable` means the log couldn't be read.

One connection may have 6 usage requests under way. More return `rate_limited`.

## Events

| event | data |
| --- | --- |
| `captains.changed` | `{ captains }` full list for that host, debounced |
| `hosts.changed` | `{ hosts }` |
| `captain.live` | `{ captain_id, live }` |
| `captain.update` | `{ captain_id, captain?, messages?, from?, reset?, cursor?, members?, plan?, approvals?, choice?, model? }` |
| `member.update` | `{ captain_id, member }` |

Present fields replace. `captains.changed` for the connected host needs no subscription. For a relayed
host it starts after the first `captains.list` with that `host`. The other captain and member events
are only for the open captain.

## Limits

- Handshake: 10 seconds in total. Waiting for approval when pairing by address is not counted.
- Client frames: 128 KiB (16 KiB during the handshake). Server frames: at most 4 MiB.
- 32 authenticated connections per gateway, 4 per device.
- 16 unauthenticated connections, 4 per source address (per /64 for LAN IPv6; loopback has no separate
  cap). When either is full the oldest unauthenticated one is closed to make room.
- Requests: burst of 40, refilling 10 per second. `captain.send`, `captain.choose`, `captain.create`, and
  `captain.routine_run`: burst of 10,
  refilling 1 every 3 seconds per device. `captain.doc`: burst of 20, refilling 1 per second per device,
  with 3 under way per connection and 8 per gateway.
- A client that falls 256 frames behind is disconnected.
- The gateway sends a WebSocket ping every 25 seconds and closes after 90 seconds of silence.

## Trust and revocation

The owner private key never leaves the desktop. Each host has its own Ed25519 key, certified by the
owner over the desktop's existing SSH channel. The desktop creates its identity on startup but claims
servers only while mobile access is on. Debug builds keep a separate identity and settings file.

A server refuses enrollment by a different owner. The user can explicitly take over such a server over
the SSH channel, confirming the current owner's fingerprint. Takeover, release, and "Sign everyone out"
all stop the gateway, forget its devices, and discard the host id and key, so certificates issued
before can't be used again.

Removing a server from the desktop, deleting its login, or moving its entry to another machine releases
it first. If the server can't be reached, removal stops with a warning. Going ahead keeps a pending
release, with the server's login in secure storage, and retries it in the background until it lands or
the user dismisses it.

While mobile access is on, the desktop connects to its configured servers in the background: when
access is turned on, on pairing, on revocation, and again with backoff (10 seconds up to 5 minutes)
when one can't be reached. This only reaches servers that are already running. It never installs,
updates, starts, or restarts one, and never asks for credentials.

Hosts accept **only devices the desktop currently lists**. The desktop pushes the full list of device
ids and keys on every sync, and it replaces the one held before. A validly signed grant that isn't
listed is refused. This fails closed: if the desktop loses its settings but keeps its key, it checks
every server, even with mobile access off, and clears earlier devices. The cost is that a newly paired
phone can't reach a server directly until the desktop has synced with it; meanwhile it uses the relay.
A revoked device keeps access to a server that has not heard about the revocation yet. The desktop
connects to every owned server to push a revocation, or the turning off of mobile access, and keeps
retrying until it lands. `device.leave` on a server revokes there at once and reaches the desktop and
other servers on the desktop's next sync.

The gateway listens only on Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48) by default, and on
private LAN addresses when the user opts in. It rechecks interfaces every 10 seconds.

## Demo gateway

Debug builds include a demo gateway with seeded captains, settings, usage, and a scripted model:

```
cd src-tauri/service && cargo run --target-dir ../target/mobile-demo --bin twanagent-server -- mobile-demo [--port 8742] [--bind 127.0.0.1] [--pace 120] [--control]
```

The separate target directory keeps the desktop app from picking this build up for real servers.

It prints a pairing link and prints a new one after each pairing. It keeps everything in memory and is
compiled out of release builds. For an Android emulator use `--bind` with a LAN address of the machine.

`--control` is for integration tests. The relayed server then runs the real captain backend over a
temporary store, and stdin takes `revoke`, `host`, `rewrite`, and `quit`, plus `direct`, `mispin`,
`refuse`, `accept`, and `drop` for a second, directly reachable server. `approve` and `decline` answer
a request to pair by address, whose code is printed as `Join code 123456`, and `learn` adds an endpoint
to the desktop's own entry. Closing stdin stops it. Without `--control` the demo prints the code and
approves by itself after 3 seconds.
`npm run integration` in `mobile/` builds this and exercises every method and event.

Sample documents in `demo-atlas`: `demo-doc-checkout` (ref `docs/checkout.md`, inline code and card),
`demo-doc-index` (ref `docs/plans/index.md#rollout`, a link), `demo-doc-readme` (ref `README.md`, a files
card), and `demo-doc-brief` (the `doc_id` of attachment `demo-brief`). `demo-doc-checkout` links to
`demo-doc-index` as `plans/index.md#rollout`. Members of `demo-atlas` list `demo-doc-checkout` with their
`member_id`. The relayed `demo-orion` has `demo-doc-nightly` (ref `docs/nightly.md`). With `--control`,
`real-orion` lists `docs/changes.md` in a member report, a files card, and `member.open` of `real-m1`,
and has an attached `brief.md`. Its ids are generated, so read them from the messages.

Sample settings: the desktop offers projects `storefront`, `website`, and `api` (ids `prj_storefront`
and so on), and the relayed server `release` and `infra`. New captains default to `grok-4.7`. Every
captain can use the skills `code-review`, `release-notes`, and `test-driven-development` and the
connectors `github` and `linear`. `demo-atlas`, `demo-orion`, and with `--control` `real-orion` each have:

- a job, two chosen skills, `shell` and `commit` set to `ask`, command lists, `max_members` 3, and role
  models for `scout` and `reviewer`;
- three memories, the third locked (`demo-atlas-mem3`, `demo-orion-mem3`);
- routines "Morning check" (`weekdays 09:00`), "Broken builds" (`ci_failed`, quiet), and "Weekly
  summary" (`weekly fri 16:00`, off), with ids like `demo-atlas-rt1`;
- the macro "Deploy to staging" (`macro-demo-atlas`) with three steps and a finished last run.

Other demo captains start with empty settings. With `--control`, project, memory, and routine ids are
generated.
