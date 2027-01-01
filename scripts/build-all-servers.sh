#!/bin/sh
# Build every twanagent-server target that CI releases, for local testing.
# See docs/twanagent-server.md.
#
#   scripts/build-all-servers.sh
#   scripts/build-all-servers.sh --debug linux-arm64 windows-arm64
set -eu

root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

# name triple
targets="mac-arm64:aarch64-apple-darwin
mac-x64:x86_64-apple-darwin
linux-arm64:aarch64-unknown-linux-gnu
linux-x64:x86_64-unknown-linux-gnu
windows-arm64:aarch64-pc-windows-msvc
windows-x64:x86_64-pc-windows-msvc"

usage() {
  cat <<'EOF'
usage: scripts/build-all-servers.sh [options] [target...]

Builds twanagent-server for every target CI releases. Name targets to build only those.

Targets:
  mac-arm64      aarch64-apple-darwin
  mac-x64        x86_64-apple-darwin
  linux-arm64    aarch64-unknown-linux-gnu
  linux-x64      x86_64-unknown-linux-gnu
  windows-arm64  aarch64-pc-windows-msvc
  windows-x64    x86_64-pc-windows-msvc

Options:
  --debug          Faster, unoptimized build. The default is release, like CI.
  --stamp          Use 1.0.0-beta.<unix time>, so a server sees it as an update.
                   The default is the version in src-tauri/service/Cargo.toml.
  --version <v>    Use this version.
  --out <dir>      Where to put the binaries. Default: src-tauri/target/server-dist
  -h, --help       Show this help.
EOF
}

die() {
  echo "scripts/build-all-servers.sh: $*" >&2
  exit 1
}

triple_for() {
  for row in $targets; do
    if [ "${row%%:*}" = "$1" ] || [ "${row#*:}" = "$1" ]; then
      echo "${row#*:}"
      return 0
    fi
  done
  return 1
}

profile=release
stamp=no
version=
out="$root/src-tauri/target/server-dist"
chosen=

while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --debug) profile=debug ;;
    --stamp) stamp=yes ;;
    --version)
      [ $# -ge 2 ] || die "--version needs a value"
      version=$2
      shift
      ;;
    --out)
      [ $# -ge 2 ] || die "--out needs a folder"
      out=$2
      shift
      ;;
    -*) usage >&2; exit 2 ;;
    *)
      triple=$(triple_for "$1") || { echo "unknown target: $1" >&2; usage >&2; exit 2; }
      case " $chosen " in
        *" $triple "*) ;;
        *) chosen="$chosen $triple" ;;
      esac
      ;;
  esac
  shift
done

if [ -z "$chosen" ]; then
  for row in $targets; do
    chosen="$chosen ${row#*:}"
  done
fi

mkdir -p "$out"
out=$(CDPATH= cd -- "$out" && pwd)
cd "$root"

if ! command -v cargo >/dev/null 2>&1 && [ -x "$HOME/.cargo/bin/cargo" ]; then
  PATH="$HOME/.cargo/bin:$PATH"
  export PATH
fi
command -v cargo >/dev/null 2>&1 || die "cargo is not installed. Install Rust from https://rustup.rs"
command -v rustup >/dev/null 2>&1 || die "rustup is needed to add build targets. Install it from https://rustup.rs"

manifest=src-tauri/service/Cargo.toml
# Cargo works here. Each checked binary is then copied to where the app looks.
build_dir="$root/src-tauri/target/server-test"

if [ -z "$version" ]; then
  version=$(sed -n 's/^version = "\(.*\)"/\1/p' "$manifest" | head -n 1)
  [ -n "$version" ] || die "could not read a version from $manifest"
  if [ "$stamp" = yes ]; then
    version="${version%%-*}-beta.$(date +%s)"
  fi
fi
case "$version" in
  [0-9]*) ;;
  *) die "version must start with a digit, like 1.0.0-beta.12" ;;
esac
case "$version" in
  *[!0-9A-Za-z.-]*) die "version may only use letters, digits, dots, and dashes" ;;
esac
TWANAGENT_SERVER_VERSION=$version
export TWANAGENT_SERVER_VERSION
unset RUSTFLAGS CARGO_BUILD_TARGET || true

host=$(rustc -vV | sed -n 's/^host: //p')

# Homebrew keeps LLVM off PATH. Prefer the plain formula, then the newest versioned one.
llvm_path=
find_llvm() {
  if command -v clang-cl >/dev/null 2>&1 && command -v llvm-lib >/dev/null 2>&1; then
    return 0
  fi
  for prefix in "${HOMEBREW_PREFIX:-/opt/homebrew}" /usr/local; do
    for dir in "$prefix/opt/llvm/bin" $(ls -d "$prefix"/opt/llvm@*/bin 2>/dev/null | sort -t@ -k2 -rn); do
      if [ -x "$dir/clang-cl" ] && [ -x "$dir/llvm-lib" ]; then
        llvm_path="$dir:"
        return 0
      fi
    done
  done
  return 1
}

# Which cargo command builds this target here. Empty when this machine can't.
builder_for() {
  case "$host:$1" in
    *-apple-darwin:*-apple-darwin | *-windows-msvc:*-windows-msvc) echo cargo ;;
    *:*-apple-darwin) ;;
    *:*-linux-gnu) echo zigbuild ;;
    *:*-windows-msvc) echo xwin ;;
  esac
}

# Check every tool before the first build starts.
missing=no
need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "$1 is missing. $2" >&2
    missing=yes
  fi
}
checked=" "
for triple in $chosen; do
  builder=$(builder_for "$triple")
  [ -n "$builder" ] || die "$triple can only be built on a Mac. Name the other targets instead."
  case "$checked" in *" $builder "*) continue ;; esac
  checked="$checked$builder "
  case "$builder" in
    zigbuild)
      need zig "Install it with: brew install zig"
      need cargo-zigbuild "Install it with: cargo install --locked cargo-zigbuild"
      ;;
    xwin)
      need cargo-xwin "Install it with: cargo install --locked cargo-xwin"
      if ! find_llvm; then
        echo "LLVM is missing. Install it with: brew install llvm" >&2
        missing=yes
      fi
      ;;
  esac
done
[ "$missing" = no ] || exit 1

installed=$(rustc --print sysroot)/lib/rustlib
for triple in $chosen; do
  [ -d "$installed/$triple/lib" ] || rustup target add "$triple"
done

compile() {
  triple=$1
  set -- --manifest-path "$manifest" --target-dir "$build_dir" --locked --target "$triple" --bin twanagent-server
  [ "$profile" = debug ] || set -- --release "$@"
  # CI links the C runtime into the Windows binaries.
  crt=
  case "$triple" in *-pc-windows-msvc) crt="-C target-feature=+crt-static" ;; esac
  case "$(builder_for "$triple")" in
    cargo)
      RUSTFLAGS=$crt cargo build "$@"
      ;;
    zigbuild)
      cargo zigbuild "$@"
      ;;
    xwin)
      # ring needs plain clang on Windows arm64. The clang-cl flags break it.
      compiler=clang-cl
      [ "$triple" != aarch64-pc-windows-msvc ] || compiler=clang
      (
        PATH="$llvm_path$PATH"
        export PATH
        if [ -n "$crt" ]; then
          flags="CARGO_TARGET_$(echo "$triple" | tr 'a-z-' 'A-Z_')_RUSTFLAGS"
          export "$flags=$crt"
        fi
        cargo xwin build --cross-compiler "$compiler" "$@"
      )
      ;;
  esac
}

# Bytes of a file as hex, so the check does not depend on how `file` words it.
hex_at() {
  od -An -tx1 -j "$2" -N "$3" "$1" | tr -d ' \n'
}

# The target a binary was built for, read from its header.
target_of() {
  case "$(hex_at "$1" 0 4)" in
    cffaedfe)
      case "$(hex_at "$1" 4 4)" in
        0c000001) echo aarch64-apple-darwin ;;
        07000001) echo x86_64-apple-darwin ;;
      esac
      ;;
    7f454c46)
      case "$(hex_at "$1" 18 2)" in
        b700) echo aarch64-unknown-linux-gnu ;;
        3e00) echo x86_64-unknown-linux-gnu ;;
      esac
      ;;
    4d5a*)
      pe=$(od -An -tu4 -j 60 -N 4 "$1" | tr -d ' \n')
      case "$(hex_at "$1" $((pe + 4)) 2)" in
        64aa) echo aarch64-pc-windows-msvc ;;
        6486) echo x86_64-pc-windows-msvc ;;
      esac
      ;;
  esac
}

# The same read the app does before it copies a binary.
baked_version() {
  LC_ALL=C tr -d '\000' < "$1" 2>/dev/null | LC_ALL=C grep -a -o -m 1 'twanagent-server [0-9][0-9A-Za-z.-]*' | head -n 1 | cut -d' ' -f2
}

can_run() {
  [ "$1" != "$host" ] || return 0
  # Rosetta runs Intel binaries on Apple silicon.
  [ "$host:$1" = aarch64-apple-darwin:x86_64-apple-darwin ] && arch -x86_64 /usr/bin/true 2>/dev/null
}

# The folder `binary_for_target` in src-tauri/src/remote/agent_server.rs reads.
# Empty when the app has no place for this target.
app_dir_for() {
  case "$1" in
    *-apple-darwin)
      # The app takes this file for any Mac, so only this Mac's own kind goes there.
      [ "$1" != "$host" ] || echo "$root/src-tauri/target/$profile"
      ;;
    *-windows-msvc) echo "$root/src-tauri/target/$1/release" ;;
    *) echo "$root/src-tauri/target/$1/$profile" ;;
  esac
}

# Returns nonzero instead of exiting, so one failed target does not stop the rest.
build_one() {
  triple=$1
  exe=
  case "$triple" in *windows*) exe=.exe ;; esac
  note=
  compile "$triple" || { note="build failed"; return 1; }
  bin="$build_dir/$triple/$profile/twanagent-server$exe"
  [ -f "$bin" ] || { note="no binary at $bin"; return 1; }
  found=$(target_of "$bin")
  [ "$found" = "$triple" ] || { note="binary is for ${found:-an unknown target}"; return 1; }
  found=$(baked_version "$bin" || true)
  [ "$found" = "$version" ] || { note="binary carries version '${found}', expected $version"; return 1; }
  note="checked header and version"
  if can_run "$triple"; then
    reported=$("$bin" --version) || { note="--version failed"; return 1; }
    [ "$reported" = "twanagent-server $version" ] || { note="--version printed '$reported'"; return 1; }
    note="ran --version"
  fi
  asset="$out/twanagent-server-$version-$triple$exe"
  cp "$bin" "$asset" || { note="could not copy to $out"; return 1; }
  chmod 755 "$asset"
  app_dir=$(app_dir_for "$triple")
  if [ -n "$app_dir" ]; then
    shared="$app_dir/twanagent-server$exe"
    # Swap it in whole, so the app never reads half a file.
    { mkdir -p "$app_dir" && cp "$asset" "$shared.tmp" && mv -f "$shared.tmp" "$shared"; } ||
      { note="could not copy to $app_dir"; return 1; }
  fi
  note="$(du -h "$asset" | cut -f1 | tr -d ' '), $note"
}

echo "Building twanagent-server $version ($profile)"
summary=
failed=0
for triple in $chosen; do
  echo ""
  echo "==> $triple"
  if build_one "$triple"; then
    state=ok
  else
    state=FAILED
    failed=$((failed + 1))
  fi
  summary="$summary$(printf '  %-7s %-27s %s' "$state" "$triple" "$note")
"
done

echo ""
echo "twanagent-server $version ($profile)"
printf '%s' "$summary"
echo "Binaries are in $out"
[ "$failed" -eq 0 ] || exit 1
