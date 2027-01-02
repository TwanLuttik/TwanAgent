# TwanAgent mobile

An Expo / React Native companion for controlling TwanAgent captains from a phone. It pairs with
TwanAgent on your computer and talks to it, and to your servers, over the encrypted protocol in
[`docs/mobile-protocol.md`](../docs/mobile-protocol.md).

This folder is self-contained: it has its own `package.json` and lockfile, and `metro.config.js`
refuses to bundle anything from outside it. Builds are local. There is no EAS project and there are
no over-the-air updates.

## Develop

```sh
cd mobile
npm ci
npm start            # Metro
npm run typecheck
npm test             # protocol, client, and helper tests under Node
```

`npm test` also checks `docs/mobile-protocol-vectors.json` when that file exists.
`npm run smoke -- '<pairing link>'` pairs with a real gateway, reads from it, and leaves again.
`npm run integration` builds the Rust demo gateway and exercises every method and event against it.
Pass the path of an already built debug `twanagent-server` to skip the build.

### Live on an iPhone

```sh
npm run dev:ios               # start Metro, build and install if needed, open the app
npm run dev:ios -- status     # is Metro up, and is a phone connected?
npm run dev:ios -- logs
npm run dev:ios -- restart
npm run dev:ios -- stop
```

This needs the signing setup below. Metro runs detached in the background and logs to
`~/Library/Logs/twanagent-mobile/metro.log`. Saved edits under `src/` reach the phone through
Fast Refresh. Shake the phone for the developer menu.

The debug app is a separate app, **TwanAgent Dev**, that installs beside the release app and leaves
it alone. It has its own bundle id (`app.twanagent.mobile.dev`, or your `MOBILE_BUNDLE_ID` plus
`.dev`), an amber icon, the URL scheme `twanagent-dev://`, and its own pairing. It only works while
Metro runs. Signing it needs a profile that covers that id, such as a wildcard profile.
`twanagent://pair` links open the release app, so pair the dev app by scanning, pasting, or address,
or open the link with the `twanagent-dev://` scheme.

Debug builds of the desktop listen on port 8743. When reconnecting, the dev app tries that port on
the desktop's known addresses before the usual one, with the same identity checks. To pair by
address, include the port, as in `100.101.102.103:8743`.

Both variants share the generated `ios/` folder. Switching between them regenerates it, and the
scripts refuse to install an app whose id or scheme doesn't match.

At launch the app tries this Mac's LAN addresses, its Bonjour `.local` name, and its Tailscale
address at once and uses the first that answers. `--tailscale` or `--host <host>` limits that.
`devicectl` needs USB or the same Wi-Fi to open the app; over Tailscale alone, open the app by hand.
`MOBILE_METRO_PORT` changes the port.

`dev:ios` rebuilds by itself when `app.config.js`, `package-lock.json`, the icons in `assets/`,
`plugins/`, `modules/`, the bundle id, or the port changed. Use `--rebuild` after other native changes and `--install` to put
the existing build back on the phone. Changes to `metro.config.js` need `restart`.

## Layout

| Path | Contents |
| --- | --- |
| `src/protocol/` | Encoding, crypto, pairing links, handshake, and the RPC session |
| `src/client/` | Connection manager: reconnects, relay fallback, dedupe, chat sync |
| `src/alerts/` | Captain events, notifications, Live Activity state, background policy, and the headless runtime |
| `src/demo/` | In-memory backend with fake captains |
| `src/platform/` | Secure storage, cache files, randomness, haptics, native alerts, the app runtime |
| `src/connect/` | Pairing by address, host addresses, and network changes |
| `src/dictation/` | Speech engine interface, dictation flow, languages, and transcript cleanup |
| `src/nav/` | Native stack, providers, and demo deep links |
| `src/screens/`, `src/chat/`, `src/team/`, `src/usage/`, `src/settings/`, `src/ui/` | Interface |
| `src/lib/` | Markdown, cards, avatar and tint helpers |
| `modules/`, `plugins/` | Local native modules and config plugins |
| `scripts/` | Local build, signing, install, and screenshot scripts |

`src/protocol`, `src/client`, and `src/alerts` have no React Native imports. `src/client/index.ts` is the entry
point for using them from Node; pass a `random` function and, if needed, a `socket` factory.

## Interface

Navigation is a native stack (`@react-navigation/native-stack`). The client holds one open chat, and
`src/lib/stack.ts` points it at whichever screen is on top. Screens underneath keep their last state
through `src/lib/scoped-client.ts` and can't act on another chat.

Animation runs on Reanimated; shared timings live in `src/hooks/useAnimate.ts` and follow Reduce
Motion. `src/ui/Sheet.tsx` is the draggable bottom sheet and `src/ui/Header.tsx` the screen header,
which uses Liquid Glass where iOS offers it. Add native libraries with `npx expo install`.

Long-press a message to copy, select, or share it. Unsent drafts are kept in memory per captain.

## Dictation

Tap the microphone in the composer to start and tap the check mark to finish, or hold the microphone
while you speak. The arrow finishes and sends. Words go in at the cursor, and a recording ends after
five minutes.

Recognition uses the phone's own service through `expo-speech-recognition`. It stays on the device
when that language supports it (`modules/speech-support` answers this per language on iOS) and
otherwise uses the system service, which may send audio to Apple or Google. The app never stores
audio and only listens in the foreground.

The language defaults to the phone's. Switch it while dictating; the choice is remembered.
`src/dictation/cleanup.ts` is ported from the desktop's `dictation-cleanup.ts` without lookbehind or
Unicode property escapes. Captain names are passed to the recognizer as hints.

Leaving the chat, switching apps, or an interruption keeps what was said in that chat's draft and
never sends it. To use another recognizer, implement `SpeechEngine` in `src/dictation/engine.ts`.

## Usage

The chart button on the captain list opens usage history and plan limits. Only the paired desktop
serves them, and its numbers include servers. The run-out forecast is computed on the phone in
`src/lib/forecast.ts`, with the desktop's pace logic.

`src/client/usage.ts` keeps the last answers in the app's cache folder, per pairing. They show at
once and are fetched again only after 5 minutes (limits) or 15 minutes (history), or on pull to
refresh. Switching ranges never uses the network. Leaving or revocation deletes them.

## Documents

Markdown files that a host lists in a message's `docs`, or marks with `doc_id` on an attachment,
open in a read-only viewer. The app only ever sends the opaque id. `src/lib/docs.ts` matches
references, `parseDocument` in `src/lib/markdown.ts` reads whole files, and `src/client/docs.ts`
keeps recently read ones in memory until you unpair. Images inside documents are never fetched.

## Settings and new captains

The gear on the captain list opens app settings, which also hold the connection details. App
preferences (notifications, Live Activity, haptics, avatar motion, default model for new captains) stay on the phone.

Hosts that announce the `settings` feature let you create captains with **+** and change a captain's
settings from its header or by long-pressing it in the list. Relayed hosts are probed on first use,
and one that refuses is asked again after a reconnect, on returning to the app, or a few minutes later.
`src/client/settings.ts` holds settings in memory only and sends changes one at a time per captain.
Toggles and pickers apply at once and roll back if refused; text is saved explicitly. A new memory or
routine whose reply got lost is looked up before it is sent again. Loosening an approval rule asks
first. The captain's own model goes through `captain.models` and `captain.set_model`, so settings
opened from the list don't open the chat. Labels and templates in `src/lib/settings.ts` follow the
desktop's `captain-settings.ts`.

## Notifications and background running

iOS only. Android hides these settings and keeps its old behavior. Notifications are local: there is
no push server and no APNs, so alerts arrive only while iOS lets the app run.

`src/alerts/events.ts` turns successive captain lists into events: replies and finished work,
questions, approvals, review findings, and failures. It uses `Captain.news` when the host sends it and
otherwise infers events from status changes. The first list from each host, after pairing, and after
three days away is only a baseline. What was seen is saved before anything is shown, so restarts and
reconnects don't repeat it. Bursts are merged, the chat on screen stays quiet, and opening a captain
clears its notifications. Tapping one opens that captain, also from a cold start.

iOS is asked for permission the first time you start work from the phone, or when you turn
notifications on in Settings.

The connection lives outside React in `src/alerts/runtime.ts`, started from `index.ts`. In the
background (`src/alerts/background.ts`, `modules/captain-alerts`):

- Leaving the app while a captain works holds the connection for the short time iOS grants (under 30
  seconds). With nothing active, or with notifications off and no Live Activity showing, connections
  close at once.
- Background app refresh (`BGAppRefreshTask`) reconnects and catches up when iOS chooses, at most
  every 15 minutes and often much less. It doesn't run after a force quit. A cold launch starts
  JavaScript without a view through a hook `plugins/with-captain-alerts.js` adds to `AppDelegate`.
- **Keep watching my tasks** (iOS 26+, off by default) uses `BGContinuedProcessingTask` for work you
  started from the phone that runs longer than 4 seconds. iOS shows its own progress view for it, which
  you can cancel, and may end it early. Leaving within those 4 seconds gets only the short window.
- Reconnects and pings slow down, and a native tick drives timers in case React Native pauses them.
  Returning to the app reconnects and catches up at once.

The plugin adds only `BGTaskSchedulerPermittedIdentifiers` (derived from the bundle id) and
`UIBackgroundModes`. No entitlements are needed.

To show captain activity elsewhere, implement `Sink` from `src/alerts/pipeline.ts` and add it to
`SINKS` in `src/platform/runtime.ts`. A sink gets every frame (all captains, new events, ended work),
presence, the user's actions, and preference changes, and can ask for background time with `wants()`.

## Live Activity

iOS only, on by default, with its own switch in Settings. One Live Activity covers all active work on
the Lock Screen and in the Dynamic Island. It features the most relevant captain (a question first,
then work started from this phone) with its avatar, status or current step, elapsed time, and how many
captains are active. Tapping it opens that captain through `twanagent://captain?id=…&host=…`.

`src/alerts/live.ts` maps frames to what is shown and `src/alerts/live-sink.ts` drives the activity.

- Work started from the phone shows at once, other work after 3 seconds. Muted captains are left out.
  iOS only lets an app start an activity while it is on screen.
- Progress comes from the captain's plan, which the app knows only for chats opened since launch.
  Without one, a row of fading dots stands in.
- Updates go out at most every 3 seconds (5 in the background). After 15 minutes without word, iOS
  marks the activity out of date and it reads as paused.
- When work ends away from the app, the outcome stays on the Lock Screen for 2 minutes, or 10 for a
  failure or findings. Turning the feature off, unpairing, and revocation remove it at once.
- Swiping it away hides that work until it ends or you start more from the phone. After a relaunch a
  running activity is picked up again and leftovers are removed.

`plugins/with-captain-live.js` generates the widget extension `CaptainLive` from
`plugins/captain-live/` and adds `NSSupportsLiveActivities`. Its bundle id is the app's plus `.live`.
There is no App Group: everything, including the avatar packed into 512 characters, travels in the
activity's state (`modules/captain-alerts/ios/CaptainActivity.swift`), kept under 2.6 KB.

## Local builds

`ios/` and `android/` are generated by `expo prebuild` and ignored by git. Configure native settings
in `app.config.js`. Output goes to `build/`, which is also ignored.

| Command | Result |
| --- | --- |
| `npm run build:sim` | Release build for the iOS simulator in `build/simulator/` |
| `npm run build:sim -- --run` | Same, then boots an idle simulator and opens the app |
| `npm run build:ios` | Signed Release build: `build/ios/TwanAgent.app` and `.ipa` |
| `npm run install:ios` | Installs that build on a connected iPhone with `xcrun devicectl` |
| `npm run build:ios -- --debug` | Signed dev app without a JS bundle in `build/ios-debug/` |
| `npm run build:android` | Release APK in `build/android/` |
| `npm run screenshots` | Simulator screenshots of the demo in `screenshots/` |

Every release build takes `--demo` to include the demo backend. Every build takes `--clean` to
regenerate native projects.
Set `MOBILE_SIMULATOR` to a name or UDID to choose a simulator. Pass a device id or name to
`install:ios` when several phones are connected.

### iOS signing

```sh
cp signing.local.env.example signing.local.env
```

Fill in the team id, signing identity, and an existing provisioning profile (name, UUID, or path).
`MOBILE_BUNDLE_ID` optionally overrides `app.twanagent.mobile`. Environment variables with the same
names take precedence over the file.

The script only uses a profile you already have. It never passes `-allowProvisioningUpdates` or
`-allowProvisioningDeviceRegistration`, so it can't change your developer account. The app requests
no capabilities that need an explicit App ID, so a wildcard development profile works.

`IOS_SIGNING_MODE` picks how signing happens:

- `xcode`: manual signing settings are applied to the app and extension targets' Release (or Debug)
  configuration only, for the length of the build. Pods keep their own settings.
- `codesign`: the app is built unsigned, then the profile is embedded in the app and the extension and
  each is signed with `codesign`, using entitlements derived from the profile for its own bundle id.
- `auto` (default): `codesign` for Xcode-managed profiles, which Xcode rejects with manual signing,
  and `xcode` otherwise.

The Live Activity extension (`<bundle id>.live`) reuses the same profile, which works with a wildcard
profile. With an explicit profile, set `IOS_EXTENSION_PROVISIONING_PROFILE` to an existing one for the
extension. The build stops early when no profile covers it.

### Android signing

Set `ANDROID_KEYSTORE`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEYSTORE_PASSWORD` to re-sign the APK.
Without them it carries the debug key generated by `expo prebuild`, which is fine for sideloading.

## Demo mode

Development builds and builds made with `--demo` (`EXPO_PUBLIC_DEMO=1`) include a demo backend with
fake captains. It runs behind the same session interface as a real host. Normal release builds leave
it out.

Open it from the pairing screen or with `twanagent://demo/<screen>`, where screen is `list`, `chat`,
`team`, `member`, `model`, `image`, `child`, `plain`, `choice`, `cards`, `replies`, `connection`,
`address`, or `pair`. `dictate`, `dictateidle`, `dictatedone`, `languages`, and `dictatedenied` show
dictation with simulated speech. `usage`, `limits`, `credits`, `usageday`, `usageweek`, `usagemodels`,
`usageprojects`, `usageoffline`, `usageempty`, `usageloading`, and `usageold` show usage. `docchat`, `doccards`, `docmember`, `doc`, `docmore`, `docsource`, `doclong`,
`docempty`, `docerror`, and `docloading` show documents. `alerts`, `alertsask`, and `alertsdenied`
show notification settings. `notify` posts a real notification, and `live`, `livesolo`, `liveask`, and
`livedone` start a real Live Activity; leave the app to see it. The same buttons sit under those
settings when the demo is opened from the pairing screen. `settings`, `settingsmore`, `listempty`,
`create`, `createproject`, `createmodel`, `createempty`, `createold`, `created`, `config`, `profile`,
`profilemodel`, `behavior`, `locked`, `roles`, `tools`, `approvals`, `commands`, `routines`, `routine`,
`routinetime`, `routinezone`, `macros`, `memory`, `configold`, `configloading`, `configoffline`, and `configfailing`
show settings and captain creation. The dev app uses `twanagent-dev://demo/<screen>`. On iOS you can also launch with `-demoScreen <screen>`.

## Networking and storage

- Pair by scanning or pasting a pairing link, or by entering the computer's Tailscale address and
  comparing a code on both screens.
- One connection per host. Its addresses are tried in a staggered race and the first that proves
  itself wins. Reconnects back off exponentially up to 30 seconds, and a network change
  (`expo-network`) retries at once.
- The connection part of Settings shows each host's addresses, lets you add your own, and can prefer Tailscale.
- A server that can't be reached directly is routed through a connected desktop when `relay` is true.
  Direct connections are retried in the background.
- The open captain resyncs from its cursor after a reconnect and when the app returns to the foreground.
- The device key and grant live in the keychain through `expo-secure-store` and never leave the
  device. On iOS they use `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, so background refresh can connect on
  a locked phone once it was unlocked after boot. The trade-off is that they stay readable by the app
  while the phone is locked. Items from older builds, readable only while unlocked, move over on the
  first read (`src/lib/vault.ts`): copied to a new key, read back, and only then deleted. A read that
  fails or happens while locked is never taken for a missing pairing; the app waits and retries. They
  are wiped only on an authenticated `revoked` denial or when you leave. Installing an older build
  afterwards asks you to pair again.
- App Transport Security allows plain `ws://` only for Tailscale ranges, `*.ts.net`, and private LAN
  ranges. The protocol encrypts and authenticates every frame itself.
