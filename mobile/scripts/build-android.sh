#!/usr/bin/env bash
# Android release APK through Gradle.
source "$(dirname "$0")/common.sh"
usage() { echo "usage: npm run build:android -- [--demo] [--clean]"; }
parse_flags "$@"
[ ${#REST[@]} -eq 0 ] || { usage; exit 1; }
load_signing
export MOBILE_BUNDLE_ID="$(base_bundle_id)"

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ]; then
  for d in "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do [ -d "$d" ] && SDK="$d" && break; done
fi
[ -n "$SDK" ] && [ -d "$SDK" ] || die "Android SDK not found. Install it and set ANDROID_HOME."
export ANDROID_HOME="$SDK"
command -v java > /dev/null || [ -n "${JAVA_HOME:-}" ] || die "Java not found. Install a JDK and set JAVA_HOME."

ensure_native android
log "gradle assembleRelease (log: build/build-android.log)"
# Drop the cached bundle so switching --demo always takes effect.
rm -rf android/app/build/generated/assets
(cd android && ./gradlew assembleRelease --no-daemon) > "$OUT/build-android.log" 2>&1 || { tail -40 "$OUT/build-android.log"; die "gradle build failed"; }

mkdir -p "$OUT/android"
APK="$OUT/android/TwanAgent$SUFFIX.apk"
cp android/app/build/outputs/apk/release/app-release.apk "$APK"

if [ -n "${ANDROID_KEYSTORE:-}" ]; then
  : "${ANDROID_KEY_ALIAS:?set ANDROID_KEY_ALIAS}" "${ANDROID_KEYSTORE_PASSWORD:?set ANDROID_KEYSTORE_PASSWORD}"
  export ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_PASSWORD="${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}"
  SIGNER="$(ls -d "$SDK"/build-tools/*/apksigner | sort -V | tail -1)"
  "$SIGNER" sign --ks "$ANDROID_KEYSTORE" --ks-key-alias "$ANDROID_KEY_ALIAS" \
    --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD "$APK"
  rm -f "$APK.idsig"
else
  log "No ANDROID_KEYSTORE set; the APK keeps the generated debug signature."
fi
log "Built ${APK#"$ROOT/"}"
