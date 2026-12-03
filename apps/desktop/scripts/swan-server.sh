#!/bin/sh
# Swan's server __VERSION__ with its own Node. Data lives in PH_HOME (default ~/.swan); the API listens on
# 127.0.0.1 only.
#   swan-server          run it here; Ctrl-C stops it
#   swan-server start    run it in the background: starts again after a crash, logs to ~/.swan/server.log
#   swan-server stop     stop it
#   swan-server status   whether it runs
#   swan-server restart  stop and start, e.g. after an update
set -eu

self=$0
root=$(dirname "$(dirname "$(readlink -f "$0")")")
home=${PH_HOME:-$HOME/.swan}
pidfile=$home/server.pid # of the loop below, not of the server
log=$home/server.log
LOG_MAX=${SWAN_LOG_MAX:-10485760}

say() { printf '%s\n' "$*"; }
note() { printf '%s [swan-server] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# The loop's pid, if it is alive and really this script (pids are reused after a reboot).
running() {
  [ -f "$pidfile" ] || return 1
  pid=$(cat "$pidfile" 2>/dev/null) || return 1
  case $pid in '' | *[!0-9]*) return 1 ;; esac
  if [ -r "/proc/$pid/cmdline" ]; then args=$(tr '\0' ' ' < "/proc/$pid/cmdline"); else args=$(ps -p "$pid" -o args= 2>/dev/null) || return 1; fi
  case $args in *swan-server*' supervise'*) ;; *) return 1 ;; esac
}

# The server adds to the log while it runs, so the log is copied and emptied, not moved.
rotate() {
  if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt "$LOG_MAX" ]; then
    cp "$log" "$log.1"
    : > "$log"
  fi
}

supervise() {
  child='' crashes=0 since=0
  trap 'trap "" TERM INT; if [ -n "$child" ]; then kill "$child" 2>/dev/null || :; wait "$child" || :; fi; rm -f "$pidfile"; note "stopped"; exit 0' TERM INT
  trap '' HUP
  while :; do
    rotate
    "$self" run &
    child=$!
    code=0
    # A signal or the look at the log ends a wait; the server's own end is told by kill -0.
    while kill -0 "$child" 2>/dev/null; do
      sleep "${SWAN_LOG_CHECK:-2}" &
      nap=$!
      wait "$nap" || :
      rotate
    done
    wait "$child" || code=$?
    child=''
    if [ "$code" = 0 ]; then break; fi
    if [ "$code" = 3 ]; then note "another Swan server already uses $home"; break; fi
    now=$(date +%s)
    if [ $((now - since)) -gt 60 ]; then since=$now crashes=0; fi
    crashes=$((crashes + 1))
    if [ "$crashes" -ge 4 ]; then
      note "it stopped $crashes times within a minute (last exit code $code): giving up"
      rm -f "$pidfile"
      exit 1
    fi
    note "the server stopped with exit code $code: starting it again"
    sleep 1
  done
  rm -f "$pidfile"
}

start() {
  mkdir -p "$home"
  if running; then say "Swan is already running (pid $pid, log $log)."; return 0; fi
  if command -v setsid >/dev/null 2>&1; then setsid "$self" supervise >> "$log" 2>&1 < /dev/null &
  else nohup "$self" supervise >> "$log" 2>&1 < /dev/null & fi
  # Started from a login script this must not hold it up: a few seconds to see whether it stays.
  i=0
  while [ "$i" -lt 20 ] && ! running; do sleep 0.1; i=$((i + 1)); done
  sleep 1
  if running; then say "Swan is running in the background (log $log)."
  else
    say "Swan didn't stay up. The end of $log:"
    tail -n 15 "$log" || :
    return 1
  fi
}

stop() {
  if ! running; then say "Swan isn't running in the background."; return 0; fi
  kill "$pid"
  i=0
  while [ "$i" -lt 300 ] && kill -0 "$pid" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
  if kill -0 "$pid" 2>/dev/null; then say "Swan (pid $pid) is still stopping."; return 1; fi
  say "Stopped."
}

case "${1:-run}" in
  start) start ;;
  stop) stop ;;
  restart) stop && start ;;
  status)
    if running; then say "Swan runs in the background (pid $pid, log $log)."; else say "Swan isn't running in the background."; exit 1; fi ;;
  supervise)
    printf '%s\n' "$$" > "$pidfile"
    supervise ;;
  *)
    if [ "${1:-}" = run ]; then shift; fi
    PH_RESOURCES="$root" SWAN_VERSION="${SWAN_VERSION:-__VERSION__}" exec "$root/node" "$root/server/index.mjs" "$@" ;;
esac
