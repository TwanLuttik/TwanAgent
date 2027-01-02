#!/usr/bin/env bash
# Signed Release build for a physical iPhone, using an existing provisioning profile.
# --debug builds the separate dev app, which loads its JavaScript from Metro (see dev-ios.sh).
# Never asks Xcode to create or update anything in the developer account.
source "$(dirname "$0")/common.sh"
usage() { echo "usage: npm run build:ios -- [--demo] [--clean] [--debug]"; }
parse_flags "$@"
CONFIG=Release
NAME=ios
for arg in ${REST[@]+"${REST[@]}"}; do
  case "$arg" in --debug) CONFIG=Debug; NAME=ios-debug; use_dev_variant ;; *) usage; exit 1 ;; esac
done
[ "$CONFIG" = Release ] || [ "$DEMO" = 0 ] || die "debug builds always include the demo; drop --demo"

load_signing
for v in IOS_TEAM_ID IOS_SIGNING_IDENTITY IOS_PROVISIONING_PROFILE; do
  [ -n "${!v:-}" ] || die "$v is not set. Copy signing.local.env.example to signing.local.env and fill it in."
done
export MOBILE_BUNDLE_ID="$(base_bundle_id)"
APP_ID="$(bundle_id)"
EXT_ID="$(extension_id)"

helper() { /usr/bin/env python3 "$ROOT/scripts/signing.py" "$@"; }
field() { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1" <<< "${2:-$INFO}"; }

INFO="$(helper inspect "$IOS_PROVISIONING_PROFILE" "$IOS_TEAM_ID" "$IOS_SIGNING_IDENTITY" "$APP_ID")"
PROFILE="$(field path)"
UUID="$(field uuid)"
IDENTITY="$(field identity)"
# The Live Activity extension reuses the app's profile unless given its own.
if [ -n "${IOS_EXTENSION_PROVISIONING_PROFILE:-}" ]; then
  EXT_INFO="$(helper inspect "$IOS_EXTENSION_PROVISIONING_PROFILE" "$IOS_TEAM_ID" "$IOS_SIGNING_IDENTITY" "$EXT_ID" extension)"
else
  EXT_INFO="$(helper inspect "$PROFILE" "$IOS_TEAM_ID" "$IOS_SIGNING_IDENTITY" "$EXT_ID" shared)"
fi
EXT_PROFILE="$(field path "$EXT_INFO")"
EXT_UUID="$(field uuid "$EXT_INFO")"
EXT_IDENTITY="$(field identity "$EXT_INFO")"
MODE="${IOS_SIGNING_MODE:-auto}"
if [ "$MODE" = auto ]; then
  # Xcode refuses manual signing with profiles it manages, so those are signed afterwards.
  if [ "$(field managed)" = True ] || [ "$(field managed "$EXT_INFO")" = True ]; then MODE=codesign; else MODE=xcode; fi
fi
case "$MODE" in xcode|codesign) ;; *) die "IOS_SIGNING_MODE must be auto, xcode, or codesign" ;; esac

ensure_native ios
ios_project
DERIVED="$OUT/derived-ios"
LOG="$OUT/build-$NAME.log"
ARGS=(-workspace "$WORKSPACE" -scheme "$SCHEME" -configuration "$CONFIG" -sdk iphoneos
  -destination 'generic/platform=iOS' -derivedDataPath "$DERIVED")
if [ "$CONFIG" = Debug ]; then
  python3 "$ROOT/scripts/metro_host.py" "ios/$SCHEME/AppDelegate.swift" "$(metro_hosts)"
  ARGS+=(RCT_METRO_PORT="$(metro_port)")
fi

if [ "$MODE" = xcode ]; then
  PBX="$XCODEPROJ/project.pbxproj"
  cp "$PBX" "$OUT/project.pbxproj.orig"
  trap 'cp "$OUT/project.pbxproj.orig" "$PBX"' EXIT
  helper patch "$PBX" "$IOS_TEAM_ID" "$IDENTITY" "$UUID" "$CONFIG" "$EXT_ID" "$EXT_UUID" "$EXT_IDENTITY"
  xcb "$LOG" "${ARGS[@]}" build
else
  xcb "$LOG" "${ARGS[@]}" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= build
fi

DEST="$OUT/$NAME"
STAGE="$DEST/stage"
APP="$DEST/$SCHEME$SUFFIX.app"
IPA="$DEST/$SCHEME$SUFFIX.ipa"
rm -rf "$STAGE" "$APP" "$IPA" "$DEST/entitlements.plist" "$DEST/entitlements-extension.plist"
# Nothing from another variant or project name may linger here.
if [ "$CONFIG" = Debug ]; then rm -rf "$DEST"; fi
mkdir -p "$STAGE/Payload"
cp -R "$DERIVED/Build/Products/$CONFIG-iphoneos/$SCHEME.app" "$STAGE/Payload/"
BUILT="$STAGE/Payload/$SCHEME.app"
check_variant "$BUILT"
APPEX="$BUILT/PlugIns/$EXTENSION.appex"
[ -d "$APPEX" ] || die "the Live Activity extension is missing from the app. Rebuild with --clean."
[ "$CONFIG" = Debug ] || [ -f "$BUILT/main.jsbundle" ] || die "the JS bundle is missing from the app"

if [ "$MODE" = codesign ]; then
  log "Signing with the existing profile"
  ENT="$DEST/entitlements.plist"
  helper entitlements "$PROFILE" "$APP_ID" "ios/$SCHEME/$SCHEME.entitlements" "$ENT"
  cp "$PROFILE" "$BUILT/embedded.mobileprovision"
  EXT_ENT="$DEST/entitlements-extension.plist"
  helper entitlements "$EXT_PROFILE" "$EXT_ID" "" "$EXT_ENT" extension
  cp "$EXT_PROFILE" "$APPEX/embedded.mobileprovision"
  # Nested code first, deepest paths first.
  find "$BUILT" -depth \( -name '*.framework' -o -name '*.dylib' -o -name '*.appex' \) -print0 |
    while IFS= read -r -d '' item; do
      case "$item" in
        "$APPEX") codesign --force --sign "$EXT_IDENTITY" --entitlements "$EXT_ENT" --generate-entitlement-der --timestamp=none "$item" 2>> "$LOG" ;;
        *.appex) die "no provisioning profile for $(basename "$item")" ;;
        *) codesign --force --sign "$IDENTITY" --timestamp=none "$item" 2>> "$LOG" ;;
      esac || die "couldn't sign $item"
    done
  codesign --force --sign "$IDENTITY" --entitlements "$ENT" --generate-entitlement-der --timestamp=none "$BUILT"
fi

codesign --verify --deep --strict "$BUILT" || die "signature verification failed"
helper verify "$BUILT" "$APP_ID"
helper verify "$APPEX" "$EXT_ID"
if [ "$CONFIG" = Debug ]; then
  mv "$BUILT" "$APP"
  rm -rf "$STAGE" "$DEST/installed"
  debug_stamp > "$DEST/stamp"
  log "Built ${APP#"$ROOT/"}"
  exit 0
fi
(cd "$STAGE" && /usr/bin/zip -qry "$IPA" Payload)
mv "$BUILT" "$APP"
rm -rf "$STAGE"
log "Built ${APP#"$ROOT/"}"
log "Built ${IPA#"$ROOT/"}"
