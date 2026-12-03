#!/bin/sh
# Swan's server __VERSION__ with its own Node. Data lives in PH_HOME (default ~/.swan); the API listens on
# 127.0.0.1 only.
#   swan-server          run it here; Ctrl-C stops it
#   swan-server start    run it in the background: starts again after a crash, logs to ~/.swan/server.log
#   swan-server stop     stop it, however it was started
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

args_of() {
  if [ -r "/proc/$1/cmdline" ]; then tr '\0' ' ' < "/proc/$1/cmdline"; else ps -p "$1" -o args= 2>/dev/null || :; fi
}

# The loop's pid, if it is alive and really this script (pids are reused after a reboot).
running() {
  pid=$(cat "$pidfile" 2>/dev/null) || return 1
  case $pid in '' | *[!0-9]*) return 1 ;; esac
  case $(args_of "$pid") in *swan-server*' supervise'*) ;; *) return 1 ;; esac
}

# The server itself, however it was started: its pid from its own record, if it is alive and has a port.
serving() {
  server=$(sed -n 's/^ *"pid": *\([0-9][0-9]*\).*/\1/p' "$home/server.json" 2>/dev/null) || return 1
  [ -n "$server" ] || return 1
  case $(args_of "$server") in *server/index.mjs*) ;; *) return 1 ;; esac
  grep -Eq '"port": *[0-9]' "$home/server.json" 2>/dev/null
}

# The server adds to the log while it runs, so the log is copied and emptied, not moved.
rotate() {
  if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt "$LOG_MAX" ]; then
    cp "$log" "$log.1" 2>/dev/null || : # a full disk: emptying the log is what helps
    : > "$log" || :
  fi
}

# Only ever its own: of two started at once, one finds the folder taken and leaves.
unclaim() {
  if [ "$(cat "$pidfile" 2>/dev/null)" = "$$" ]; then rm -f "$pidfile"; fi
}
claim() {
  if [ "$(cat "$pidfile" 2>/dev/null)" != "$$" ]; then printf '%s\n' "$$" > "$pidfile" || :; fi
}

supervise() {
  child='' crashes=0 since=0
  trap 'trap "" TERM INT; if [ -n "$child" ]; then kill "$child" 2>/dev/null || :; wait "$child" || :; fi; unclaim; note "stopped" || :; exit 0' TERM INT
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
      if kill -0 "$child" 2>/dev/null; then claim; fi # the other of two may have overwritten it
      rotate
    done
    wait "$child" || code=$?
    child=''
    if [ "$code" = 0 ]; then break; fi
    if [ "$code" = 3 ]; then note "another Swan server already uses $home" || :; break; fi
    now=$(date +%s)
    if [ $((now - since)) -gt 60 ]; then since=$now crashes=0; fi
    crashes=$((crashes + 1))
    if [ "$crashes" -ge 4 ]; then
      note "it stopped $crashes times within a minute (last exit code $code): giving up" || :
      unclaim
      exit 1
    fi
    note "the server stopped with exit code $code: starting it again" || :
    sleep 1
  done
  unclaim
}

start() {
  mkdir -p "$home"
  if running; then say "Swan is already running (pid $pid, log $log)."; return 0; fi
  if serving; then say "Swan is already running (pid $server), but not in the background: swan-server restart changes that."; return 0; fi
  if command -v setsid >/dev/null 2>&1; then setsid "$self" supervise >> "$log" 2>&1 < /dev/null &
  else nohup "$self" supervise >> "$log" 2>&1 < /dev/null & fi
  # Until it answers, or has stopped trying. A login script isn't held up for longer than this.
  i=0
  while [ "$i" -lt 75 ]; do
    sleep 0.2
    i=$((i + 1))
    if serving; then say "Swan is running in the background (log $log)."; return 0; fi
    if [ "$i" -gt 10 ] && ! running; then
      say "Swan didn't stay up. The end of $log:"
      tail -n 15 "$log" || :
      return 1
    fi
  done
  say "Swan is still starting (log $log)."
}

# Waits for a process to end, half a minute at most.
gone() {
  i=0
  while [ "$i" -lt 300 ] && kill -0 "$1" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
  if kill -0 "$1" 2>/dev/null; then say "Swan (pid $1) is still stopping."; return 1; fi
  say "Stopped."
}

stop() {
  if running; then kill "$pid"; gone "$pid"
  elif serving; then kill "$server"; gone "$server" # started here in a terminal, or by a version before 0.7.1
  else say "Swan isn't running."; fi
}

case "${1:-run}" in
  start) start ;;
  stop) stop ;;
  restart) stop && start ;;
  status)
    if running; then say "Swan runs in the background (pid $pid, log $log)."
    elif serving; then say "Swan runs (pid $server), but not in the background."
    else say "Swan isn't running."; exit 1; fi ;;
  supervise)
    claim
    supervise ;;
  *)
    if [ "${1:-}" = run ]; then shift; fi
    PH_RESOURCES="$root" SWAN_VERSION="${SWAN_VERSION:-__VERSION__}" exec "$root/node" "$root/server/index.mjs" "$@" ;;
esac
