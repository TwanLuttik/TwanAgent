#!/usr/bin/env bash
# Live development on a physical iPhone: a detached Metro server plus a Debug build
# that loads its JavaScript from it, so saved edits show up through Fast Refresh.
source "$(dirname "$0")/common.sh"
usage() {
  cat <<'EOF'
usage: npm run dev:ios -- [start|restart|stop|status|logs] [options] [device-id-or-name]

  start      (default) start Metro in the background, build and install the debug
             app when needed, open it, and wait for the phone to load the bundle
  restart    restart Metro, then the same as start
  stop       stop Metro
  status     show whether Metro runs and which devices are connected
  logs       follow the Metro log

  --rebuild      rebuild and reinstall the debug app
  --install      reinstall the existing debug app
  --clear        clear the Metro cache (restarts Metro)
  --tailscale    only connect over Tailscale
  --host <host>  only connect to this host or host:port
EOF
}
parse_flags "$@"
[ "$DEMO" = 0 ] || die "debug builds always include the demo; drop --demo"
load_signing
# Its own app, installed beside the release one.
use_dev_variant

CMD=start REBUILD="$CLEAN" INSTALL=0 CLEAR=0 ONLY="" WANT=""
PORT="$(metro_port)"
set -- ${REST[@]+"${REST[@]}"}
while [ $# -gt 0 ]; do
  case "$1" in
    start|restart|stop|status|logs) CMD="$1" ;;
    --rebuild) REBUILD=1 ;;
    --install) INSTALL=1 ;;
    --clear) CLEAR=1 ;;
    --tailscale)
      ONLY="$(tailscale_hosts | awk -v p="$PORT" '{ printf "%s%s:%s", sep, $0, p; sep="," }')"
      [ -n "$ONLY" ] || die "Tailscale isn't connected on this Mac" ;;
    --host)
      [ $# -ge 2 ] || die "--host needs a value"
      ONLY="$2"; shift
      [[ "$ONLY" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "--host takes a hostname or IPv4 address"
      [[ "$ONLY" == *:* ]] || ONLY="$ONLY:$PORT" ;;
    -*) usage; exit 1 ;;
    *) WANT="$1" ;;
  esac
  shift
done

STATE="${MOBILE_METRO_DIR:-$HOME/Library/Logs/twanagent-mobile}"
LOG="$STATE/metro.log"
PIDFILE="$STATE/metro-$PORT.pid"
mkdir -p "$STATE"

up() { [ "$(curl -s -m 2 "http://127.0.0.1:$PORT/status" || true)" = "packager-status:running" ]; }

# The pid of the Metro this script started, if it still runs.
metro_pid() {
  local pid; pid="$(cat "$PIDFILE" 2>/dev/null || true)"
  [ -n "$pid" ] && ps -p "$pid" -o command= 2>/dev/null | grep -q 'expo' && echo "$pid"
}

# Remote addresses currently connected to Metro.
peers() {
  lsof -nP -iTCP:"$PORT" -sTCP:ESTABLISHED 2>/dev/null |
    awk -v p=":$PORT->" 'index($9, p) { sub(/.*->/, "", $9); sub(/:[0-9]+$/, "", $9); print $9 }' |
    grep -vE '^(127\.0\.0\.1|\[::1\])$' | sort -u || true
}

stop_metro() {
  local pid i
  if ! pid="$(metro_pid)"; then
    rm -f "$PIDFILE"
    up && die "another Metro is using port $PORT. Stop it where it was started."
    log "Metro isn't running"
    return 0
  fi
  kill -TERM -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  for i in $(seq 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -KILL -- "-$pid" 2>/dev/null || true
  rm -f "$PIDFILE"
  log "Metro stopped"
}

start_metro() {
  local i extra=()
  if metro_pid > /dev/null && up; then log "Metro is already running"; return 0; fi
  metro_pid > /dev/null && stop_metro
  [ -z "$(lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)" ] ||
    die "port $PORT is in use. Stop that process or set MOBILE_METRO_PORT."
  [ -d node_modules ] || npm ci
  [ "$CLEAR" = 1 ] && extra+=(--clear)
  [ -f "$LOG" ] && mv "$LOG" "$LOG.1"
  log "Starting Metro (log: $LOG)"
  # Its own session, so it outlives this shell. CI must be unset: it turns off Fast Refresh.
  env -u CI -u NODE_ENV -u EXPO_PUBLIC_DEMO MOBILE_METRO_LOG=1 MOBILE_BUNDLE_ID="$(base_bundle_id)" \
    python3 - "$LOG" "$PIDFILE" node "$ROOT/node_modules/expo/bin/cli" start --host lan --port "$PORT" ${extra[@]+"${extra[@]}"} <<'PY'
import signal, subprocess, sys
log, pidfile, *cmd = sys.argv[1:]
signal.signal(signal.SIGHUP, signal.SIG_IGN)
with open(log, "ab") as out:
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True, close_fds=True)
with open(pidfile, "w") as f:
    f.write(str(p.pid))
PY
  for i in $(seq 120); do
    up && { log "Metro is running on port $PORT"; return 0; }
    metro_pid > /dev/null || break
    sleep 0.5
  done
  tail -30 "$LOG"
  die "Metro didn't start"
}

case "$CMD" in
  stop) stop_metro; exit 0 ;;
  logs) [ -f "$LOG" ] || die "no Metro log yet"; exec tail -n 50 -F "$LOG" ;;
  status)
    if up; then
      log "Metro is running on port $PORT (log: $LOG)"
      P="$(peers)"
      if [ -n "$P" ]; then log "Connected: $(echo $P)"; else log "No phone is connected right now"; fi
      exit 0
    fi
    log "Metro isn't running"; exit 1 ;;
  restart) stop_metro ;;
esac
[ "$CLEAR" = 1 ] && [ "$CMD" = start ] && stop_metro

start_metro

DIR="$OUT/ios-debug"
find_app() { find "$DIR" -maxdepth 1 -name '*.app' 2>/dev/null | head -1 || true; }
APP="$(find_app)"
if [ "$REBUILD" = 1 ] || [ -z "$APP" ] || [ "$(cat "$DIR/stamp" 2>/dev/null || true)" != "$(debug_stamp)" ]; then
  log "Building the debug app"
  if [ "$CLEAN" = 1 ]; then bash "$ROOT/scripts/build-ios.sh" --debug --clean; else bash "$ROOT/scripts/build-ios.sh" --debug; fi
  APP="$(find_app)"
fi
check_variant "$APP"
ID="$(bundle_id)"

if ! DEVICE="$(pick_device "$WANT")"; then
  die "Metro is running, but no iPhone is reachable. Unlock the phone and connect it by USB or to the same Wi-Fi, then run npm run dev:ios again. If the debug app is already installed, you can also just open it on the phone."
fi

if [ "$INSTALL" = 1 ] || [ "$(cat "$DIR/installed" 2>/dev/null || true)" != "$DEVICE" ] ||
  ! xcrun devicectl device info apps --device "$DEVICE" --bundle-id "$ID" 2>/dev/null | grep -qF "$ID"; then
  log "Installing ${APP#"$ROOT/"}"
  xcrun devicectl device install app --device "$DEVICE" "$APP" > "$OUT/install-ios-debug.log" 2>&1 || {
    tail -15 "$OUT/install-ios-debug.log"
    die "install failed. Unlock the phone, keep it connected, and run npm run dev:ios again."
  }
  echo "$DEVICE" > "$DIR/installed"
fi

HOSTS="$(metro_hosts)"
FROM="$(( $(wc -c < "$LOG") + 1 ))"
seen() { tail -c +"$FROM" "$LOG" | grep -E "$1" | grep -vE ' (127\.0\.0\.1|::1) via' || true; }

launch() {
  xcrun devicectl device process launch --device "$DEVICE" --terminate-existing \
    --environment-variables "{\"TWANAGENT_METRO_HOSTS\":\"$HOSTS\",\"TWANAGENT_METRO_ONLY\":\"$ONLY\"}" "$ID" \
    > "$OUT/launch-ios-debug.log" 2>&1
}

# Waits for the phone to fetch the bundle.
wait_bundle() {
  local i
  for i in $(seq "$1"); do
    [ -z "$(seen 'bundle served status=200')" ] || return 0
    [ -z "$(seen 'bundle served status=[45]')" ] || { tail -c +"$FROM" "$LOG" | tail -30; die "Metro couldn't build the bundle"; }
    sleep 1
  done
  return 1
}

log "Opening the app"
if ! launch; then
  if grep -qiE 'lock' "$OUT/launch-ios-debug.log"; then
    die "the iPhone is locked. Unlock it and run npm run dev:ios again. Metro keeps running."
  fi
  tail -10 "$OUT/launch-ios-debug.log"
  die "couldn't open the app. Unlock the phone, keep it connected, and run npm run dev:ios again."
fi

log "Waiting for the phone to load the bundle"
if ! wait_bundle 45; then
  # A first local network prompt makes the first attempt fail.
  log "No bundle request yet, reopening the app"
  launch || true
  wait_bundle 45 || {
    tail -c +"$FROM" "$LOG" | tail -20
    die "the phone didn't load the bundle. Tried: ${ONLY:-$HOSTS}. Allow Local Network for TwanAgent in iOS Settings, join the same Wi-Fi as this Mac or turn on Tailscale, and allow incoming connections for node in the macOS firewall."
  }
fi
seen 'bundle served status=200' | tail -1
for i in $(seq 10); do [ -z "$(seen 'fast-refresh connected')" ] || break; sleep 1; done
seen 'fast-refresh connected' | tail -1
log "Live. Saved edits in src/ now show up on the phone."
log "Log: $LOG   Stop: npm run dev:ios -- stop"
