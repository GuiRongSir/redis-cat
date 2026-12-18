#!/usr/bin/env bash
# Bring up (and down) a throwaway Sentinel setup: one master, one replica and two
# sentinels watching them.
#
# The live sentinel suite reads its topology over these ports, so nothing is
# persisted and every config file lives under target/, never near a real keyspace.
# 6380/6381 for the data nodes keeps them clear of the 6379 a developer may have
# running and of the 6399 the other live suites use.
#
#   ./scripts/test-sentinel.sh start     # 1 master, 1 replica, 2 sentinels
#   ./scripts/test-sentinel.sh status    # what the sentinels think right now
#   ./scripts/test-sentinel.sh stop      # shut everything down, drop target/sentinel-test
#
# ./scripts/test-sentinel.sh promote can be used to watch a failover happen: it
# makes the replica claim mastery, which is what the sentinels then converge on.
set -euo pipefail

MASTER_PORT=6380
REPLICA_PORT=6381
SENTINEL_PORTS=(26380 26381)
MASTER_NAME="${SENTINEL_MASTER_NAME:-mymaster}"
QUORUM=1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${SENTINEL_RUN_DIR:-$ROOT/target/sentinel-test}"
PROBE_TIMEOUT=2

die() {
  printf '\033[31m%s\033[0m\n' "$1" >&2
  exit 1
}

command -v redis-server >/dev/null 2>&1 || die "redis-server is not installed"
command -v redis-cli >/dev/null 2>&1 || die "redis-cli is not installed"

# redis-cli 6.x has no connect timeout, so a foreign listener on the port would
# block a probe forever. perl's alarm bounds each call with its own budget.
with_timeout() {
  local timeout="$1"
  shift
  if command -v perl >/dev/null 2>&1; then
    perl -e 'alarm shift @ARGV; exec @ARGV' "$timeout" "$@"
  else
    "$@"
  fi
}

cli() {
  local port="$1"
  shift
  with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "$port" "$@" 2>/dev/null
}

probe() {
  cli "$1" ping | grep -q PONG
}

master_addr() {
  cli "${SENTINEL_PORTS[0]}" sentinel get-master-addr-by-name "$MASTER_NAME" | tr '\n' ' '
}

# A daemonized node is up when it has written its pid file and logged that it is
# listening — checked before any client touches the port. A sentinel announces
# itself differently: it prints the mode it is running in, never the usual line.
wait_for_ready() {
  local port="$1" marker="${2:-Ready to accept connections}" attempt
  for attempt in $(seq 1 60); do
    [[ -f "$RUN_DIR/$port.pid" ]] &&
      grep -q "$marker" "$RUN_DIR/$port.log" 2>/dev/null && return 0
    grep -q 'Fatal error' "$RUN_DIR/$port.log" 2>/dev/null && return 1
    sleep 0.25
  done
  return 1
}

start_data_node() {
  local port="$1"
  shift
  (
    cd "$RUN_DIR"
    redis-server \
      --port "$port" \
      --save '' \
      --appendonly no \
      --daemonize yes \
      --pidfile "$RUN_DIR/$port.pid" \
      --logfile "$RUN_DIR/$port.log" \
      --dir "$RUN_DIR" \
      "$@"
  )
  wait_for_ready "$port" || die "node $port did not come up; see $RUN_DIR/$port.log"
}

start_sentinel() {
  local port="$1"
  # A sentinel rewrites the config file it was started from, so it needs one of
  # its own — and its own directory, because two sentinels in one dir would
  # rewrite each other's mind.
  mkdir -p "$RUN_DIR/$port"
  cat >"$RUN_DIR/sentinel-$port.conf" <<CONF
port $port
daemonize yes
pidfile $RUN_DIR/$port.pid
logfile $RUN_DIR/$port.log
dir $RUN_DIR/$port
sentinel monitor $MASTER_NAME 127.0.0.1 $MASTER_PORT $QUORUM
sentinel down-after-milliseconds $MASTER_NAME 5000
sentinel parallel-syncs $MASTER_NAME 1
sentinel failover-timeout $MASTER_NAME 10000
CONF
  # The file alone is not enough: `sentinel` lines are only read once the server
  # is told to run as a sentinel.
  redis-server "$RUN_DIR/sentinel-$port.conf" --sentinel
  wait_for_ready "$port" 'Running mode=sentinel' ||
    die "sentinel $port did not come up; see $RUN_DIR/$port.log"
}

start() {
  if probe "${SENTINEL_PORTS[0]}" && [[ -n "$(master_addr)" ]]; then
    echo "Sentinels already resolving $MASTER_NAME ($(master_addr))"
    exit 0
  fi

  mkdir -p "$RUN_DIR"
  local port
  for port in "$MASTER_PORT" "$REPLICA_PORT" "${SENTINEL_PORTS[@]}"; do
    probe "$port" && die "port $port is already answering a Redis; stop it first"
  done

  echo "→ starting master $MASTER_PORT and replica $REPLICA_PORT under $RUN_DIR"
  rm -f "$RUN_DIR"/*.log "$RUN_DIR"/sentinel-*.conf
  start_data_node "$MASTER_PORT"
  start_data_node "$REPLICA_PORT" --replicaof 127.0.0.1 "$MASTER_PORT"

  echo "→ starting ${#SENTINEL_PORTS[@]} sentinels watching '$MASTER_NAME'"
  for port in "${SENTINEL_PORTS[@]}"; do
    start_sentinel "$port"
  done

  local attempt
  for attempt in $(seq 1 60); do
    [[ -n "$(master_addr)" ]] && {
      echo "$MASTER_NAME resolves to $(master_addr) on sentinels ${SENTINEL_PORTS[*]}"
      return 0
    }
    sleep 0.25
  done
  die "no sentinel answered for $MASTER_NAME; see $RUN_DIR/*.log"
}

status() {
  probe "${SENTINEL_PORTS[0]}" ||
    die "no sentinel answering on 127.0.0.1:${SENTINEL_PORTS[0]}; run: $0 start"
  printf 'master of %s: %s\n\n' "$MASTER_NAME" "$(master_addr)"
  # Both lists are asked for by the name the sentinels watch, not by address.
  local port command
  for port in "${SENTINEL_PORTS[@]}"; do
    echo "== sentinel $port"
    for command in masters replicas sentinels; do
      echo "-- sentinel $command"
      if [[ "$command" == masters ]]; then
        cli "$port" sentinel masters
      else
        cli "$port" sentinel "$command" "$MASTER_NAME"
      fi
    done
  done
}

# Ask the replica to stop replicating and take over, so the sentinels have a
# different master to agree on. Used to check that a client re-resolves.
promote() {
  probe "$REPLICA_PORT" || die "no replica answering on 127.0.0.1:$REPLICA_PORT"
  cli "$REPLICA_PORT" replicaof no one
  echo "replica $REPLICA_PORT now claims it is a master; sentinels will follow"
}

stop() {
  if [[ ! -d "$RUN_DIR" ]]; then
    echo "no sentinel test directory at $RUN_DIR"
    return 0
  fi
  echo "→ stopping the sentinel test nodes"
  local port attempt pid
  for port in "$MASTER_PORT" "$REPLICA_PORT" "${SENTINEL_PORTS[@]}"; do
    if [[ -f "$RUN_DIR/$port.pid" ]]; then
      kill "$(cat "$RUN_DIR/$port.pid")" 2>/dev/null || true
    else
      cli "$port" shutdown nosave || true
    fi
  done
  # A node rewriting its sentinel config on exit races the removal of the
  # directory, so wait for every pid to be gone before deleting it.
  for port in "$MASTER_PORT" "$REPLICA_PORT" "${SENTINEL_PORTS[@]}"; do
    [[ -f "$RUN_DIR/$port.pid" ]] || continue
    pid="$(cat "$RUN_DIR/$port.pid")"
    for attempt in $(seq 1 40); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
  done
  rm -rf "$RUN_DIR" || die "could not remove $RUN_DIR; a node is still running"
  echo "stopped and cleaned $RUN_DIR"
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  promote) promote ;;
  restart)
    stop
    start
    ;;
  *)
    echo "usage: $0 {start|stop|status|promote|restart}" >&2
    exit 2
    ;;
esac
