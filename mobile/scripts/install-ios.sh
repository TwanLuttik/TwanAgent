#!/usr/bin/env bash
# Installs the signed build on a connected iPhone.
source "$(dirname "$0")/common.sh"
usage() { echo "usage: npm run install:ios -- [--demo] [device-id-or-name]"; }
parse_flags "$@"
load_signing

APP="$(find "$OUT/ios" -maxdepth 1 -name "*$SUFFIX.app" 2>/dev/null | { if [ "$DEMO" = 1 ]; then cat; else grep -v -- '-demo.app'; fi; } | head -1 || true)"
[ -n "$APP" ] || die "no signed build found. Run npm run build:ios first."

check_variant "$APP"
DEVICE="$(pick_device "${REST[0]:-}")"

log "Installing ${APP#"$ROOT/"}"
xcrun devicectl device install app --device "$DEVICE" "$APP"
rm -f "$OUT/ios-debug/installed"
ID="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$APP/Info.plist")"
xcrun devicectl device process launch --device "$DEVICE" "$ID" || log "Installed. Unlock the phone to open it."
