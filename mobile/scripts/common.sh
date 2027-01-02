#!/usr/bin/env bash
# Shared helpers for the local build scripts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/build"
cd "$ROOT"
mkdir -p "$OUT"
export EXPO_NO_TELEMETRY=1 CI="${CI:-1}"

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Reads KEY=value lines. Values already in the environment win. Nothing is executed.
load_signing() {
  local file="${MOBILE_SIGNING_ENV:-$ROOT/signing.local.env}" line key value
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Z_][A-Z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[2]}"
    value="${BASH_REMATCH[3]}"
    if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
    if [ -z "${!key:-}" ]; then export "$key=$value"; fi
  done < "$file"
}

parse_flags() {
  DEMO=0
  CLEAN=0
  REST=()
  for arg in "$@"; do
    case "$arg" in
      --demo) DEMO=1 ;;
      --clean) CLEAN=1 ;;
      -h|--help) usage; exit 0 ;;
      *) REST+=("$arg") ;;
    esac
  done
  export EXPO_PUBLIC_DEMO="$DEMO"
  SUFFIX=""
  [ "$DEMO" = 1 ] && SUFFIX="-demo"
  return 0
}

# Every script builds the release app unless it opts into the dev variant.
export MOBILE_VARIANT=release
use_dev_variant() { export MOBILE_VARIANT=dev; }

# The id handed to app.config.js, which adds .dev for the dev variant.
base_bundle_id() { echo "${MOBILE_BUNDLE_ID:-app.twanagent.mobile}"; }
# The id the app is installed under.
bundle_id() { if [ "$MOBILE_VARIANT" = dev ]; then echo "$(base_bundle_id).dev"; else base_bundle_id; fi; }
# The Live Activity extension. Must match plugins/with-captain-live.js.
EXTENSION=CaptainLive
extension_id() { echo "$(bundle_id).live"; }
url_scheme() { if [ "$MOBILE_VARIANT" = dev ]; then echo twanagent-dev; else echo twanagent; fi; }

# Everything that shapes the generated native project.
native_inputs() {
  cat app.config.js package-lock.json assets/*
  find plugins modules -type f ! -name .DS_Store | LC_ALL=C sort | while read -r f; do echo "$f"; cat "$f"; done
}

# Fails when a built app belongs to another variant.
check_variant() {
  local plist="$1/Info.plist" id schemes
  id="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$plist")"
  schemes="$(/usr/libexec/PlistBuddy -c 'Print CFBundleURLTypes' "$plist" 2>/dev/null | tr -d ' ' || true)"
  [ "$id" = "$(bundle_id)" ] || die "${1#"$ROOT/"} is $id, expected $(bundle_id). Rebuild it."
  grep -qx "$(url_scheme)" <<< "$schemes" || die "${1#"$ROOT/"} doesn't use the $(url_scheme):// scheme. Rebuild it."
  local ext="$1/PlugIns/$EXTENSION.appex/Info.plist"
  if [ -f "$ext" ]; then
    id="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$ext")"
    [ "$id" = "$(extension_id)" ] || die "the extension in ${1#"$ROOT/"} is $id, expected $(extension_id). Rebuild it."
  fi
}

# Generates ios/ or android/ when missing or when the config changed.
ensure_native() {
  local platform="$1"
  [ -d node_modules ] || npm ci
  local stamp
  stamp="$(native_inputs | shasum | cut -d' ' -f1)-$MOBILE_VARIANT-$(bundle_id)"
  if [ "$CLEAN" = 1 ] || [ "$(cat "$platform/.twanagent-stamp" 2>/dev/null || true)" != "$stamp" ]; then
    log "Generating $platform/ with expo prebuild"
    npx expo prebuild --platform "$platform" --clean > "$OUT/prebuild-$platform.log" 2>&1 || { tail -40 "$OUT/prebuild-$platform.log"; die "expo prebuild failed"; }
    echo "$stamp" > "$platform/.twanagent-stamp"
  fi
}

ios_project() {
  XCODEPROJ="$(find ios -maxdepth 1 -name '*.xcodeproj' | head -1)"
  [ -n "$XCODEPROJ" ] || die "no Xcode project in ios/"
  SCHEME="$(basename "$XCODEPROJ" .xcodeproj)"
  WORKSPACE="ios/$SCHEME.xcworkspace"
}

# Runs xcodebuild with output in a log, showing the tail on failure.
xcb() {
  local logfile="$1"; shift
  log "xcodebuild (log: ${logfile#"$ROOT/"})"
  if ! xcodebuild "$@" > "$logfile" 2>&1; then
    grep -E 'error:|\*\* .* FAILED' "$logfile" | head -20 || true
    grep -v '^note:' "$logfile" | tail -15 | cut -c1-400
    die "xcodebuild failed"
  fi
}

# The given iPhone, IOS_DEVICE, or the only one connected.
pick_device() {
  local device="${1:-${IOS_DEVICE:-}}" list="$OUT/devices.json"
  if [ -z "$device" ]; then
    xcrun devicectl list devices --json-output "$list" > /dev/null 2>&1 || die "devicectl couldn't list devices"
    device="$(python3 - "$list" <<'PY'
import json, sys
devs = [d for d in json.load(open(sys.argv[1]))["result"]["devices"]
        if d.get("hardwareProperties", {}).get("platform") == "iOS"
        and d.get("hardwareProperties", {}).get("reality", "physical") == "physical"
        and d.get("connectionProperties", {}).get("tunnelState") != "unavailable"]
if len(devs) == 1:
    print(devs[0]["identifier"])
elif devs:
    sys.stderr.write("Several devices are connected. Pass one:\n" + "".join(
        f"  {d['identifier']}  {d.get('deviceProperties', {}).get('name', '')}\n" for d in devs))
PY
)"
    rm -f "$list"
    [ -n "$device" ] || die "connect one iPhone, or pass its id or name"
  fi
  echo "$device"
}

metro_port() { echo "${MOBILE_METRO_PORT:-8081}"; }

tailscale_cli() {
  command -v tailscale || { [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && echo /Applications/Tailscale.app/Contents/MacOS/Tailscale; } || true
}

# This Mac's Tailscale address and MagicDNS name, when Tailscale is up.
tailscale_hosts() {
  local ts; ts="$(tailscale_cli)"
  [ -n "$ts" ] || return 0
  "$ts" status --json --peers=false 2>/dev/null | python3 -c '
import json, sys
try:
    s = json.load(sys.stdin)
except ValueError:
    sys.exit()
if s.get("BackendState") == "Running":
    me = s.get("Self") or {}
    for ip in me.get("TailscaleIPs") or []:
        if ":" not in ip:
            print(ip)
    if me.get("DNSName"):
        print(me["DNSName"].rstrip("."))' || true
}

# Every address a phone might reach Metro on, as comma-separated host:port.
# LAN addresses first, then the Bonjour name (Wi-Fi and USB), then Tailscale.
metro_hosts() {
  local port iface name
  port="$(metro_port)"
  {
    route -n get default 2>/dev/null | awk '/interface:/{print $2}' | while read -r iface; do ipconfig getifaddr "$iface" || true; done
    for iface in $(ifconfig -l); do
      case "$iface" in en*) ipconfig getifaddr "$iface" || true ;; esac
    done
    name="$(scutil --get LocalHostName 2>/dev/null || true)"
    [ -z "$name" ] || echo "$name.local"
    tailscale_hosts
  } | awk -v p="$port" 'NF && !seen[$0]++ { printf "%s%s:%s", sep, $0, p; sep="," }'
}

# Changes whenever the native debug app has to be rebuilt.
debug_stamp() {
  { native_inputs; cat scripts/metro-host.swift scripts/metro_host.py; bundle_id; metro_port; } | shasum | cut -d' ' -f1
}

# A simulator that isn't already booted, so we don't disturb one in use.
pick_simulator() {
  if [ -n "${MOBILE_SIMULATOR:-}" ]; then
    xcrun simctl list devices available | grep -F "$MOBILE_SIMULATOR" | head -1 | grep -oE '[0-9A-F-]{36}' || die "no simulator matches $MOBILE_SIMULATOR"
    return
  fi
  local udid
  udid="$(xcrun simctl list devices available | grep -E 'iPhone.*\(Shutdown\)' | head -1 | grep -oE '[0-9A-F-]{36}' || true)"
  [ -n "$udid" ] || die "no idle iPhone simulator; set MOBILE_SIMULATOR"
  echo "$udid"
}
