# Development

TwanAgent is a [Tauri](https://tauri.app) 2 app. The interface is React and TypeScript in `src/`. The native shell, chat streaming, files, git, and SSH are Rust in `src-tauri/`.

## Requirements

- macOS or Windows
- Node.js 22 or newer
- Rust stable (`rustup` toolchain)
- A C toolchain and the system packages Tauri needs for your OS ([Tauri prerequisites](https://tauri.app/start/prerequisites/))
- [Grok CLI](https://x.ai/cli) signed in (`grok login`), or an xAI API key in Settings
- Optional: an Anthropic API key in Settings, or Claude Code signed in with `claude auth login`. Without a key, chats run through the `claude` binary (`src-tauri/src/model_providers/providers/anthropic/code/`). The plan limits it reports feed the Limits page (`anthropic/usage/live.rs`). `cargo test --lib live_claude_code -- --ignored` in `src-tauri` checks that path against your own login.

On Windows, use the `x86_64-pc-windows-msvc` Rust toolchain and Visual Studio 2022
Build Tools with **Desktop development with C++**, MSVC x64 tools, and the Windows
10 or 11 SDK. Install CMake and LLVM (including `libclang.dll`); the speech library
uses CMake for C++ and Clang for Rust bindings. Run native commands in a Developer
PowerShell for VS 2022 so the SDK headers are available. If another Visual Studio
installation is selected, set `$env:CMAKE_GENERATOR = 'Visual Studio 17 2022'`.
Set `$env:LIBCLANG_PATH` to your LLVM `bin` directory. If Clang cannot find its
standard headers, use `clang --print-resource-dir` and the MSVC include directory
in `BINDGEN_EXTRA_CLANG_ARGS`, as shown in the Windows release workflow.

Windows also needs the [Microsoft Edge WebView2 Evergreen Runtime](https://v2.tauri.app/start/prerequisites/#webview2).

## Install

```bash
npm install
```

For Windows release development, install [Bun](https://bun.sh/) and use the
committed `package-lock.json` without adding another repository lockfile:

```powershell
bun install --frozen-lockfile --no-save
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
git diff --exit-code -- package-lock.json
if ($LASTEXITCODE -ne 0) { throw 'The committed lockfile changed' }
if (Test-Path 'bun.lock') { Remove-Item -LiteralPath 'bun.lock' }
```

The Windows release installs with `bun install --frozen-lockfile`. Both
`package-lock.json` and `bun.lock` are committed. A version bump has to update
the root `version` in `package-lock.json` as well, or the frozen install fails.
Use `bun run test` for the frontend tests and `bun x tsc --noEmit` for typechecking.

## Run

```bash
npm run tauri dev
```

That starts the Vite dev server on port 1430 and opens the desktop window. `npm run dev` starts only the web frontend.

On macOS, local network access for SSH needs a signed debug bundle. Quit the dev window, then:

```bash
npm run dev:mac
```

The debug binary has to exist first, so run `npm run tauri dev` once before `npm run dev:mac`. Signing details are in [docs/signing.md](docs/signing.md).

## Test

Frontend tests use the Node test runner and do not need a browser:

```bash
npm test
```

Typecheck:

```bash
npx tsc --noEmit
```

Rust tests, from the repo root:

```bash
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

One speech test is ignored because it needs a downloaded model.

## Build

Frontend only:

```bash
npm run build
```

Desktop bundle. On macOS this also signs the app:

```bash
npm run bundle
```

`npm run tauri build` produces the same app. `npm run bundle` then renames the disk image and updater archives so the file name carries the build id, for example `TwanAgent_1.0.0-beta.2+0ab7051_aarch64.dmg`. The id is the short git commit. The app version inside the bundle stays `1.0.0-beta.2`. The `twanagent-server` version is separate and is not part of that name.

The macOS app lands in `src-tauri/target/release/bundle/macos/TwanAgent.app`.

The server binary is separate. `scripts/build-server.sh` (or `npm run build:server`) builds it into the folder the app copies from. A Linux arm64 machine needs `scripts/build-server.sh linux`, and a Linux x86_64 machine needs `scripts/build-server.sh linux-x64`. `scripts/build-all-servers.sh` builds every CI server target locally for testing. The steps are in [docs/twanagent-server.md](docs/twanagent-server.md#build).

Build an unsigned Windows x64 NSIS installer from the repo root:

```powershell
cargo check --manifest-path src-tauri/Cargo.toml --locked --target x86_64-pc-windows-msvc
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib
bun run test
bun run tauri build --target x86_64-pc-windows-msvc --bundles nsis --no-sign --ci
```

The installer lands in
`src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/TwanAgent_*-setup.exe`.
The release workflow builds that installer and runs the Windows tests at the
same time. Tests do not block the compile. The installer is attached only after
the tests pass. Signing credentials are not needed for Windows; SmartScreen may
warn because the installer is unsigned.

The existing Tauri configuration uses the default WebView2
[`downloadBootstrapper` mode](https://v2.tauri.app/distribute/windows-installer/#webview2-installation-options).
If WebView2 is missing, installation requires internet access to download it.
Installer execution and WebView2 installation need a Windows smoke test in
addition to CI packaging.

A signed build checks GitHub releases when the sidebar opens. If a newer prerelease has a `TwanAgent_*.app.tar.gz` asset, the version row shows Update. That downloads the archive, replaces this `.app`, and restarts. `tauri dev` can see the update but cannot install it, because it is not running from `TwanAgent.app`.

Windows uses the same Update flow with the `TwanAgent_<version>_x64-setup.exe` asset, on arm64 too. `twanagent-server-*.exe` assets are never picked. A release whose installer is not attached yet is skipped in favor of an older complete one. Update downloads the installer to `updates` in the app data folder and checks its SHA-256 against GitHub. Restart checks the digest again, starts the installer detached with `/P /UPDATE /R`, and quits. Those flags of Tauri's NSIS template skip the wizard, install over the current copy, and reopen the app. The next start deletes the used installer. Debug builds and builds running from a cargo target folder can see the update but cannot install it. The logic is in `src-tauri/src/update/windows.rs`, and its tests run on macOS as well. Copies installed before this feature need one manual install.

## Release

The desktop version and the server version are two numbers.

- Desktop: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, and the root `version` in `package-lock.json`. This is the GitHub tag, such as `v1.0.0-beta.86`.
- Server: `src-tauri/service/Cargo.toml`. `twanagent-server --version` prints this. Bump it whenever the server binary changes, even when the desktop version stays put.

One release publishes both. Bump the desktop version and push to `main`. Do not push a tag yourself. `.github/workflows/release.yml` sees the new version, creates the `v*` tag, and publishes the release in a single run. A push to `main` that keeps the same version runs the same compiles without publishing. Either kind of run saves the Rust cache for the next one. To retry a release or publish by hand, run the workflow manually on `main`. The macOS job creates the GitHub release and attaches the universal app. The last job attaches the unsigned Windows installer and every `twanagent-server` binary. Linux arm64, Linux x86_64, and Windows arm64 get only the server, not the desktop app. Both Linux binaries need glibc 2.39 or newer, such as Ubuntu 24.04. The asset names carry the service crate version:

```
twanagent-server-<server>-aarch64-apple-darwin
twanagent-server-<server>-x86_64-apple-darwin
twanagent-server-<server>-aarch64-unknown-linux-gnu
twanagent-server-<server>-x86_64-unknown-linux-gnu
twanagent-server-<server>-aarch64-pc-windows-msvc.exe
twanagent-server-<server>-x86_64-pc-windows-msvc.exe
```

The app installs a server from a local Cargo build when that build is at least the service crate version. Otherwise it downloads the newest matching asset up to that version from GitHub, checks its SHA-256, architecture, and baked version, and keeps it in `server-builds` in the app data folder (`src-tauri/src/remote/server_release.rs`). Keep the asset names as they are, because the app looks for them. A server-only fix bumps the service crate, and also bumps the desktop version, then pushes to `main` so the binaries are rebuilt and attached.

## Website

`website/` is the landing page, plain HTML, CSS, and JavaScript with no build step. `.github/workflows/pages.yml` deploys it to GitHub Pages when a push to `main` touches it, or when run by hand. The repository's Pages source has to be GitHub Actions. Asset paths are relative, so the site works under `/TwanAgent/`.

`website/downloads.js` asks the GitHub API for recent releases and links each download button to the newest installer for that platform, prereleases included. A release without that installer is skipped. If the lookup fails, the buttons open the releases page. Keep the asset names in step with the release workflow.

Check it with `node --test scripts/website.test.mjs`. Preview it with any static server, such as `python3 -m http.server -d website`. Tailwind, Vite, and `tsc` leave the folder out.

## Layout

- `src/` React interface, chat client, and frontend tests in `src/lib/tests/`
- `src-tauri/src/` Rust commands, store, providers, and tools
- `scripts/` macOS debug wrapper, server build, build stamp, and icon script
- `website/` Static landing page for GitHub Pages
- App data holds conversations and project location. API keys use the keychain service `app.twanagent.desktop`
- Projects default to `~/twanagent/projects`

Command names do not use a `dev_` prefix. `list_conversations` is one invoke name. Event names such as `dev-local-turn` stay.
