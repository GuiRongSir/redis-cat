#!/usr/bin/env bash
# Bring up (and down) a throwaway 3-master / 3-replica Redis Cluster.
#
# The live cluster suite reads its topology over these ports, so the nodes run
# without persistence and their config files live under target/, never near a
# real keyspace. 7001-7006 rather than the usual 7000-7005 because macOS hands
# port 7000 to the AirPlay Receiver, and a client probing it hangs on a service
# that speaks no RESP.
#
#   ./scripts/test-cluster.sh start    # 6 nodes, formed with --cluster create
#   ./scripts/test-cluster.sh status   # cluster_state plus the node table
#   ./scripts/test-cluster.sh stop     # shut the nodes down and drop target/cluster-test
set -euo pipefail

PORTS=(7001 7002 7003 7004 7005 7006)
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${CLUSTER_RUN_DIR:-$ROOT/target/cluster-test}"
PROBE_TIMEOUT=2
FORM_TIMEOUT=180

die() {
  printf '\033[31m%s\033[0m\n' "$1" >&2
  exit 1
}

command -v redis-server >/dev/null 2>&1 || die "redis-server is not installed"
command -v redis-cli >/dev/null 2>&1 || die "redis-cli is not installed"

# redis-cli 6.x has no connect timeout, so a foreign listener on the port would
# block a probe forever. perl's alarm bounds each call with its own budget: a
# probe is seconds, forming the cluster is minutes.
with_timeout() {
  local timeout="$1"
  shift
  if command -v perl >/dev/null 2>&1; then
    perl -e 'alarm shift @ARGV; exec @ARGV' "$timeout" "$@"
  else
    "$@"
  fi
}

probe() {
  with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "$1" ping 2>/dev/null | grep -q PONG
}

# A daemonized node is up when it has written its pid file and logged that it is
# listening — checked before any client touches the port.
wait_for_ready() {
  local port="$1" attempt
  for attempt in $(seq 1 60); do
    [[ -f "$RUN_DIR/$port.pid" ]] &&
      grep -q 'Ready to accept connections' "$RUN_DIR/$port.log" 2>/dev/null && return 0
    grep -q 'Fatal error' "$RUN_DIR/$port.log" 2>/dev/null && return 1
    sleep 0.25
  done
  return 1
}

start() {
  if probe "${PORTS[0]}" &&
    with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "${PORTS[0]}" cluster info 2>/dev/null |
      grep -q 'cluster_state:ok'; then
    echo "Cluster already serving on 127.0.0.1:${PORTS[0]}"
    exit 0
  fi

  mkdir -p "$RUN_DIR"
  local port
  for port in "${PORTS[@]}"; do
    probe "$port" && die "port $port is already answering a Redis; stop it first"
  done

  echo "→ starting ${#PORTS[@]} cluster nodes under $RUN_DIR"
  rm -f "$RUN_DIR"/*.log "$RUN_DIR"/nodes-*.conf
  for port in "${PORTS[@]}"; do
    (
      cd "$RUN_DIR"
      redis-server \
        --port "$port" \
        --cluster-enabled yes \
        --cluster-config-file "nodes-$port.conf" \
        --cluster-node-timeout 5000 \
        --save '' \
        --appendonly no \
        --daemonize yes \
        --pidfile "$RUN_DIR/$port.pid" \
        --logfile "$RUN_DIR/$port.log" \
        --dir "$RUN_DIR"
    )
    wait_for_ready "$port" || die "node $port did not come up; see $RUN_DIR/$port.log"
  done

  local nodes=()
  for port in "${PORTS[@]}"; do
    nodes+=("127.0.0.1:$port")
  done

  echo "→ forming the cluster (3 masters, 1 replica each)"
  with_timeout "$FORM_TIMEOUT" redis-cli --cluster create "${nodes[@]}" --cluster-replicas 1 --cluster-yes \
    || die "redis-cli --cluster create failed; see $RUN_DIR/*.log"

  local attempt
  for attempt in $(seq 1 60); do
    if with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "${PORTS[0]}" cluster info 2>/dev/null |
      grep -q 'cluster_state:ok'; then
      echo "cluster_state:ok on ${nodes[*]#127.0.0.1:}"
      return 0
    fi
    sleep 0.25
  done
  die "the cluster never reached cluster_state:ok; see $RUN_DIR/*.log"
}

status() {
  probe "${PORTS[0]}" || die "no cluster answering on 127.0.0.1:${PORTS[0]}; run: $0 start"
  with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "${PORTS[0]}" cluster info
  echo
  with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "${PORTS[0]}" cluster nodes | sort
}

stop() {
  if [[ ! -d "$RUN_DIR" ]]; then
    echo "no cluster test directory at $RUN_DIR"
    return 0
  fi
  echo "→ stopping the cluster nodes"
  local port attempt pid
  for port in "${PORTS[@]}"; do
    if [[ -f "$RUN_DIR/$port.pid" ]]; then
      kill "$(cat "$RUN_DIR/$port.pid")" 2>/dev/null || true
    else
      with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "$port" shutdown nosave 2>/dev/null || true
    fi
  done
  # A node flushing its final dataset re-writes its config file, so the directory
  # is only safe to remove once every pid is gone.
  for port in "${PORTS[@]}"; do
    [[ -f "$RUN_DIR/$port.pid" ]] || continue
    pid="$(cat "$RUN_DIR/$port.pid")"
    for attempt in $(seq 1 40); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
  done
  rm -rf "$RUN_DIR" || die "could not remove $RUN_DIR; a cluster node is still running"
  echo "stopped and cleaned $RUN_DIR"
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  restart)
    stop
    start
    ;;
  *)
    echo "usage: $0 {start|stop|status|restart}" >&2
    exit 2
    ;;
esac
