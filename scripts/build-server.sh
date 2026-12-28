#!/bin/sh
# Build twanagent-server into the folder the app copies from.
# See docs/twanagent-server.md.
#
#   scripts/build-server.sh            this machine, release
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root"

if ! command -v cargo >/dev/null 2>&1 && [ -x "$HOME/.cargo/bin/cargo" ]; then
  PATH="$HOME/.cargo/bin:$PATH"
  export PATH
fi

manifest=src-tauri/service/Cargo.toml
target_dir=src-tauri/target
kind=${1:-host}

usage() {
  echo "usage: scripts/build-server.sh [host]" >&2
  exit 2
}

if [ "$kind" = "-h" ] || [ "$kind" = "--help" ]; then
  echo "usage: scripts/build-server.sh [host]"
  echo "  host       this machine, release (default)"
  exit 0
fi

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo is not installed. Install Rust from https://rustup.rs" >&2
  exit 1
fi

# Cargo.toml stays the release number. This build stamps beta.<unix time> so the
# app offers it as an update without editing that file. A later build is a later second.
manifest_version=$(sed -n 's/^version = "\(.*\)"/\1/p' "$manifest" | head -n 1)
case "$manifest_version" in
  ""|*[!0-9A-Za-z.-]*)
    echo "scripts/build-server.sh: could not read a version from $manifest" >&2
    exit 1
    ;;
esac
base=${manifest_version%%-*}
TWANAGENT_SERVER_VERSION="${base}-beta.$(date +%s)"
export TWANAGENT_SERVER_VERSION

build_host() {
  cargo build --manifest-path "$manifest" --target-dir "$target_dir" --release --bin twanagent-server
  bin="$root/$target_dir/release/twanagent-server"
  if [ ! -x "$bin" ] && [ -f "${bin}.exe" ]; then
    bin="${bin}.exe"
  fi
  echo ""
  echo "Version $TWANAGENT_SERVER_VERSION"
  echo "Built $bin"
  "$bin" --version
  echo "The app copies this file onto a server running this same system."
}

case "$kind" in
  host | mac | macos | darwin) build_host ;;
  *) usage ;;
esac
