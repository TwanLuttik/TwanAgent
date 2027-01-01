# twanagent-server

Headless program the app copies to `~/.twanagent/bin/twanagent-server` and starts over SSH. No window.

Pairing writes `~/.twanagent/auth-token` on the machine. That token is not an SSH password. A token of 32 or more hex characters means the machine is already paired, and connecting keeps it.

The server version is the `twanagent-service` crate version, not the app version. `scripts/build-server.sh` stamps `1.0.0-beta.<unix time>` onto that build, so Update sees a newer server without editing `Cargo.toml`. The manifest version stays the release number. A build that calls Cargo directly, including a GitHub release, keeps the version in the manifest. An unchanged version counts as already installed.

A desktop release also publishes the server. Pushing a new app version to `main` creates the release and its GitHub tag (`v1.0.0-beta.77`). The same release carries `twanagent-server-<server>-<target>` assets for macOS arm64 and x86_64, Linux arm64 and x86_64, and Windows arm64 and x64. See [DEVELOPMENT.md](../DEVELOPMENT.md#release).

On Linux the app reads `uname -m`. `aarch64` or `arm64` gets `aarch64-unknown-linux-gnu`, and `x86_64` or `amd64` gets `x86_64-unknown-linux-gnu`. The published Linux builds need glibc 2.39 or newer, such as Ubuntu 24.04.

## Check

```sh
~/.twanagent/bin/twanagent-server --version
```

Prints `twanagent-server` and the version. A check also links it to `~/.local/bin/twanagent-server` and adds that directory to `PATH`.

From this Mac, for an OrbStack machine. Use the `@orb` login, not the VM's bridge address:

```sh
ssh <user>@<machine>@orb ~/.twanagent/bin/twanagent-server --version
```

## Build

You only need a local build to try changes. Without one, or when it is older than the published server, Install and Update download the matching asset from GitHub. On Linux the new program has to run `--version` before it replaces the old one.

Building the app does not build the server. From the repo root:

```sh
scripts/build-server.sh            # this machine
scripts/build-server.sh linux      # Linux arm64
scripts/build-server.sh linux-x64  # Linux x86_64
```

`npm run build:server` is the same build. Pass `linux` or `linux-x64` through npm with `npm run build:server -- linux`. Without an argument it builds for this machine. A Mac binary will not run on Windows, and a Windows binary will not run on a Mac.

The script keeps `--target-dir src-tauri/target`. Without that, Cargo writes to `src-tauri/service/target`, and the app copies the newest binary it finds.

The binary lands at `src-tauri/target/release/twanagent-server` on macOS, and `twanagent-server.exe` on Windows.

```sh
cargo build --manifest-path src-tauri/service/Cargo.toml \
  --target-dir src-tauri/target \
  --release --bin twanagent-server
```

Linux needs `cargo-zigbuild` and Zig (`brew install zig && cargo install cargo-zigbuild`). The binary lands at `src-tauri/target/aarch64-unknown-linux-gnu/release/twanagent-server` or `src-tauri/target/x86_64-unknown-linux-gnu/release/twanagent-server`.

### All targets

`scripts/build-all-servers.sh` (or `npm run build:server:all`) builds every target CI releases, on one Mac, for testing.

```sh
scripts/build-all-servers.sh                                  # all six, release
scripts/build-all-servers.sh --debug linux-arm64 windows-x64  # only these, faster
scripts/build-all-servers.sh --stamp                          # newer dev version
```

The targets are `mac-arm64`, `mac-x64`, `linux-arm64`, `linux-x64`, `windows-arm64`, and `windows-x64`. The binaries land in `src-tauri/target/server-dist` with the same names CI uses. The script checks each binary's architecture and version, and runs `--version` on the ones this Mac can execute. One failed target does not stop the others.

Each binary is also copied to the folder the app installs from, so Servers in Settings can use it without restarting the app. For macOS that is only the build matching this Mac. The version is the one in `Cargo.toml` unless you pass `--stamp` or `--version <v>`.

Linux needs Zig and `cargo-zigbuild`, as above. Windows needs LLVM and `cargo-xwin` (`brew install llvm && cargo install --locked cargo-xwin`). The first Windows build downloads the Microsoft C runtime and Windows SDK.

## Run

```sh
~/.twanagent/bin/twanagent-server --serve --data ~/.twanagent
```

Stays up and binds `127.0.0.1:8731`. The app reaches that port through `ssh -N -L`. If the port is taken, the process already bound to it is the one serving. A missing flag or an unknown argument prints usage and exits 2.

```
twanagent-server --serve --data <dir>
twanagent-server --call --project <dir> --data <dir> [--frame <base64>]
twanagent-server --live [--data <dir>]
twanagent-server --version
```

| Flag | |
| --- | --- |
| `--data` | Keys, live tail, and per-project stores. `$HOME` is expanded. |
| `--project` | Folder the tools edit. `~` is not expanded. |
| `--serve` | Stay up and run turns. |
| `--call` | One request, one reply, then exit. The app uses this over SSH. |
| `--frame` | That request, base64-encoded. A pipe never reaches a command run through a shell. |
| `--live` | Bind the socket and wait. Does not run turns. |
| `--version` | Print the version and exit. |

## Windows hosts

The app installs and manages the server on Windows 10 and 11 over Win32-OpenSSH, with `cmd.exe` or PowerShell as the default shell. macOS and Linux hosts keep using the shell scripts.

- **Detection** (`src-tauri/src/remote/platform.rs`). The SSH banner is a hint. `echo %OS% $env:OS` tells cmd from PowerShell and `cmd /d /c ver` confirms Windows. The result is cached on the session and saved in `machines.os` and `machines.shell`. Use `platform::detect`, or `platform::either` to try the Unix path first.
- **Install** (`src-tauri/src/remote/windows.rs`). A short encoded PowerShell command stages the `.exe` in `%USERPROFILE%\.twanagent\bin`. That program runs `ctl install`, which checks it, stops the old server, swaps, starts, and rolls back on failure. Pairing follows the install. Builds without the `twanagent-ctl-version` mark are skipped when choosing one. `1.0.0-beta.36` is the first release that has it.
- **Keepalive.** A per-user scheduled task `TwanAgent Server <SID>` (S4U, at boot, least privilege). A second trigger repeats every five minutes from install time to restart a crashed server, one copy at a time. `ctl stop` and updates write `keepalive.hold` and disable the task, so it stays down until the next start. If it cannot be registered, usually for a standard user, the server is started through `Win32_Process.Create` and does not return after a reboot until the app connects.
- **Data.** `%USERPROFILE%\.twanagent` has a protected access list for the user and SYSTEM.
- **Runtime.** Commands run through `cmd.exe /D /S /C` inside a job object. Several lines run as a temporary batch file, and the model is told the shell is cmd.exe. Every external command in it gets `call`, so a `.cmd` or `.bat` shim returns to the next line. A command that cannot be adapted is refused, and a script that ends before its last line is reported as an error. `serve.inbox` replaces the fifo. Both Windows builds link the C runtime statically.
- **Projects** (`src-tauri/src/remote/winproj.rs`). Paths are stored as `C:/…`, may contain spaces, and compare without case. `..`, UNC and device paths, streams, and reserved names are refused (`src-tauri/service/src/winpath.rs`). A stored drive path sends file, git, exec, and seed calls through ctl. The local mount folder is named by id, never by the remote path.
- **Terminal.** An encoded PowerShell command opens in the project folder.
- **Limits.** Git must be installed on the host by hand. Only `~/projects` and `~/twanagent/projects` are listed. MCP sync leaves out servers that start a program by a Unix path. Seeding refuses file names Windows cannot store.

### GitHub token

An S4U logon cannot open Windows Credential Manager, so `gh` and Git Credential Manager have no sign-in inside turns. Save a GitHub personal access token in the server's settings in the app, under Keys & tools, or on the PC itself:

```powershell
gh auth token | & "$env:USERPROFILE\.twanagent\bin\twanagent-server.exe" github-token set
& "$env:USERPROFILE\.twanagent\bin\twanagent-server.exe" github-token status   # or clear
```

The token is kept in `github-token` in the protected data folder. Commands the server starts get it as `GH_TOKEN`, and git gets a credential helper for `https://github.com` only, passed through `GIT_CONFIG_*` variables. No restart is needed. The app and ctl only report whether a token is saved. Any command a turn runs can read it, so prefer a fine-grained token limited to the repositories needed. Removing the server from the app leaves the token in place, like provider keys. Unix hosts are not affected.

### ctl

`twanagent-server ctl <op> [--data <dir>]` reads one request from stdin: eight hex digits of length, then ASCII JSON. It answers `TWANCTL:` plus the same framing, holding `{ok, text, data, error, code}`. `text` matches what the Unix script prints. Neither side waits for EOF.

Ops: `hello`, `status`, `install`, `pair`, `forget`, `keys.set`, `keys.list`, `identity`, `start`, `stop`, `restart`, `sample`, `storage`, `call`, `forward`, `selftest`, `project.{home,list,browse,create}`, `fs.{list,tree,read,write,mkdir,move,delete,grep,glob}`, `git.{run,version,clone}`, `exec.run`, `seed.{begin,put,finish,abort}`, `cli.{probe,update}`, `caps.{read,write}`, `github.{set,clear,status}`.

To add ops, put an `OPS` table in a module under `src-tauri/service/src/ctl/`, list it in `GROUPS`, and call `remote::windows::ctl` from the app. `hello` lists the ops a build has, and an unknown op returns `unknown_op`.

`pwsh scripts/smoke-server.ps1 <binary>` checks a build end to end.
