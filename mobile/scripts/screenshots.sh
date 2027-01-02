#!/usr/bin/env bash
# Captures the main screens from a demo simulator build into screenshots/.
source "$(dirname "$0")/common.sh"
usage() { echo "usage: npm run screenshots -- [--rebuild] [screen ...]"; }
parse_flags "$@"

APP="$OUT/simulator/TwanAgent-demo.app"
SCREENS=()
for arg in ${REST[@]+"${REST[@]}"}; do
  if [ "$arg" = --rebuild ]; then rm -rf "$APP"; else SCREENS+=("$arg"); fi
done
[ ${#SCREENS[@]} -gt 0 ] || SCREENS=(list chat model image team member choice cards replies connection settings create config profile approvals routines pair address dictate usage limits usagemodels docchat doc)
# Rebuild when the app or its sources are newer than the last build.
if [ -d "$APP" ] && [ -n "$(find src assets plugins modules app.config.js package-lock.json -newer "$APP/main.jsbundle" -print -quit)" ]; then rm -rf "$APP"; fi
[ -d "$APP" ] || bash "$ROOT/scripts/build-sim.sh" --demo

UDID="$(pick_simulator)"
BOOTED=0
if ! xcrun simctl list devices | grep "$UDID" | grep -q Booted; then
  xcrun simctl boot "$UDID"
  BOOTED=1
fi
cleanup() {
  xcrun simctl status_bar "$UDID" clear 2>/dev/null || true
  [ "$BOOTED" = 1 ] && xcrun simctl shutdown "$UDID" || true
}
trap cleanup EXIT
xcrun simctl bootstatus "$UDID" -b > /dev/null
xcrun simctl status_bar "$UDID" override --time 9:41 --batteryState charged --batteryLevel 100 --cellularBars 4 --wifiBars 3 || true
xcrun simctl install "$UDID" "$APP"
mkdir -p screenshots

for screen in "${SCREENS[@]}"; do
  xcrun simctl terminate "$UDID" "$(bundle_id)" 2>/dev/null || true
  xcrun simctl launch "$UDID" "$(bundle_id)" -demoScreen "$screen" > /dev/null
  sleep "${MOBILE_SHOT_DELAY:-4}"
  xcrun simctl io "$UDID" screenshot "screenshots/$screen.png" 2> /dev/null
  log "screenshots/$screen.png"
done
