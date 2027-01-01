# twanagent-server

Headless program the app copies to `~/.twanagent/bin/twanagent-server` and starts over SSH. No window.

Pairing writes `~/.twanagent/auth-token` on the machine. That token is not an SSH password. A token of 32 or more hex characters means the machine is already paired, and connecting keeps it.

The server version is the `twanagent-service` crate version, not the app version. `scripts/build-server.sh` stamps `1.0.0-beta.<unix time>` onto that build, so Update sees a newer server without editing `Cargo.toml`. The manifest version stays the release number. A build that calls Cargo directly, including a GitHub release, keeps the version in the manifest. An unchanged version counts as already installed.

A desktop release also publishes the server. Pushing a new app version to `main` creates the release and its GitHub tag (`v1.0.0-beta.72`). The same release carries `twanagent-server-<server>-<target>` assets for macOS arm64 and x86_64, Linux arm64, and Windows arm64 and x64. See [DEVELOPMENT.md](../DEVELOPMENT.md#release).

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
scripts/build-server.sh        # this machine
scripts/build-server.sh linux  # Linux arm64
```

`npm run build:server` is the same build. Pass `linux` through npm with `npm run build:server -- linux`. Without an argument it builds for this machine. A Mac binary will not run on Windows, and a Windows binary will not run on a Mac.

The script keeps `--target-dir src-tauri/target`. Without that, Cargo writes to `src-tauri/service/target`, and the app copies the newest binary it finds.

The binary lands at `src-tauri/target/release/twanagent-server` on macOS, and `twanagent-server.exe` on Windows.

```sh
cargo build --manifest-path src-tauri/service/Cargo.toml \
  --target-dir src-tauri/target \
  --release --bin twanagent-server
```

Linux needs `cargo-zigbuild` and Zig (`brew install zig && cargo install cargo-zigbuild`). The binary lands at `src-tauri/target/aarch64-unknown-linux-gnu/release/twanagent-server`.

### All targets

`scripts/build-all-servers.sh` (or `npm run build:server:all`) builds every target CI releases, on one Mac, for testing.

```sh
scripts/build-all-servers.sh                                  # all five, release
scripts/build-all-servers.sh --debug linux-arm64 windows-x64  # only these, faster
scripts/build-all-servers.sh --stamp                          # newer dev version
```

The targets are `mac-arm64`, `mac-x64`, `linux-arm64`, `windows-arm64`, and `windows-x64`. The binaries land in `src-tauri/target/server-dist` with the same names CI uses. The script checks each binary's architecture and version, and runs `--version` on the ones this Mac can execute. One failed target does not stop the others.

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
