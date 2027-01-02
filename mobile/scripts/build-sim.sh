#!/usr/bin/env bash
# Release build for the iOS simulator, with the JS bundle embedded.
source "$(dirname "$0")/common.sh"
usage() { echo "usage: npm run build:sim -- [--demo] [--clean] [--run]"; }
parse_flags "$@"
RUN=0
for arg in ${REST[@]+"${REST[@]}"}; do
  case "$arg" in --run) RUN=1 ;; *) usage; exit 1 ;; esac
done

ensure_native ios
ios_project
DERIVED="$OUT/derived-sim"
xcb "$OUT/build-sim.log" -workspace "$WORKSPACE" -scheme "$SCHEME" -configuration Release \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath "$DERIVED" \
  ARCHS="$(uname -m)" ONLY_ACTIVE_ARCH=NO build

APP="$OUT/simulator/$SCHEME$SUFFIX.app"
mkdir -p "$OUT/simulator"
rm -rf "$APP"
cp -R "$DERIVED/Build/Products/Release-iphonesimulator/$SCHEME.app" "$APP"
check_variant "$APP"
log "Built ${APP#"$ROOT/"}"

if [ "$RUN" = 1 ]; then
  UDID="$(pick_simulator)"
  xcrun simctl boot "$UDID" 2>/dev/null || true
  xcrun simctl bootstatus "$UDID" -b > /dev/null
  open -a Simulator 2>/dev/null || true
  xcrun simctl install "$UDID" "$APP"
  xcrun simctl launch "$UDID" "$(bundle_id)"
fi
