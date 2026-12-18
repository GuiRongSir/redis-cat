#!/usr/bin/env bash
# Write a real dump with a real Redis, then hand it to the offline reader.
#
# The reader has no business connecting to a server, so the dump is the only
# thing it ever sees: this script seeds a throwaway instance on 6394, asks it to
# SAVE, and leaves dump.rdb under target/rdb-test for the ignored live suite.
# The port stays clear of the 6379 a developer may have running, of the 6399 the
# other live suites use, and of the cluster/sentinel/TLS ranges.
#
#   ./scripts/test-rdb.sh dump     # seed and write target/rdb-test/dump.rdb
#   ./scripts/test-rdb.sh test     # dump, then run the live suite against it
#   ./scripts/test-rdb.sh stop     # shut the throwaway server down
set -euo pipefail

PORT="${RDB_TEST_PORT:-6394}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${RDB_TEST_DIR:-$ROOT/target/rdb-test}"
DUMP="$RUN_DIR/dump.rdb"

die() {
  printf '\033[31m%s\033[0m\n' "$1" >&2
  exit 1
}

command -v redis-server >/dev/null 2>&1 || die "redis-server is not installed"
command -v redis-cli >/dev/null 2>&1 || die "redis-cli is not installed"

cli() {
  redis-cli -h 127.0.0.1 -p "$PORT" "$@" 2>/dev/null
}

probe() {
  cli ping | grep -q PONG
}

start_server() {
  mkdir -p "$RUN_DIR"
  rm -f "$DUMP" "$RUN_DIR/$PORT.pid" "$RUN_DIR/$PORT.log"
  redis-server \
    --port "$PORT" \
    --save '' \
    --appendonly no \
    --daemonize yes \
    --pidfile "$RUN_DIR/$PORT.pid" \
    --logfile "$RUN_DIR/$PORT.log" \
    --dir "$RUN_DIR" \
    --dbfilename dump.rdb

  local attempt
  for attempt in $(seq 1 60); do
    probe && return 0
    grep -q 'Fatal error' "$RUN_DIR/$PORT.log" 2>/dev/null && return 1
    sleep 0.25
  done
  return 1
}

# Every key the live suite expects, in the encodings a 6.2 server writes: a
# small hash is a ziplist, a large one a hashtable, a list a quicklist, a set of
# integers an intset, a small sorted set a ziplist and a large one a skiplist.
seed() {
  local lzf
  lzf="$(python3 -c 'print("ab" * 1000)')"
  {
    printf 'SET rdb:string hello\n'
    printf 'SET rdb:lzf %s\n' "$lzf"
    printf 'SET rdb:int 42\n'
    printf 'SET rdb:expire soon\n'
    printf 'PEXPIRE rdb:expire 1800000\n'
    printf 'HSET rdb:hash:small f1 v1 f2 v2\n'
    local i
    # 600 fields is past `hash-max-ziplist-entries`, so this hash is stored as
    # a hashtable; 200 members is past the sorted set's ziplist threshold.
    for i in $(seq 1 600); do
      printf 'HSET rdb:hash:big field%d value%d\n' "$i" "$i"
      printf 'ZADD rdb:zset:big %d member%d\n' "$i" "$i"
    done
    for i in $(seq 1 200); do
      printf 'SADD rdb:set:big member%d\n' "$i"
    done
    for i in $(seq 1 300); do
      printf 'RPUSH rdb:list item%d\n' "$i"
    done
    printf 'SADD rdb:set:int 1 2 3\n'
    printf 'ZADD rdb:zset:small 1.5 ada 2 bob\n'
    printf 'XADD rdb:stream * name ada\n'
    printf 'XADD rdb:stream * name bob\n'
    printf 'XGROUP CREATE rdb:stream group1 0\n'
    printf 'XREADGROUP GROUP group1 consumer1 COUNT 10 STREAMS rdb:stream >\n'
    printf 'SELECT 2\n'
    printf 'SET rdb:other:db thing\n'
  } | redis-cli -h 127.0.0.1 -p "$PORT" --pipe >"$RUN_DIR/seed.log" 2>&1 ||
    die "seeding failed; see $RUN_DIR/seed.log"
  grep -q 'errors: 0' "$RUN_DIR/seed.log" ||
    die "seeding reported errors; see $RUN_DIR/seed.log"
}

dump() {
  if probe; then
    echo "→ a previous throwaway server is still on $PORT; stopping it first"
    stop
  fi
  echo "→ seeding a throwaway Redis on $PORT under $RUN_DIR"
  start_server || die "the server did not come up; see $RUN_DIR/$PORT.log"
  seed
  cli save | grep -q OK || die "SAVE failed"
  [[ -s "$DUMP" ]] || die "no dump was written at $DUMP"
  echo "→ wrote $DUMP ($(wc -c <"$DUMP" | tr -d ' ') bytes)"
}

stop() {
  if probe; then
    echo "→ shutting the throwaway server on $PORT down"
    cli shutdown nosave || true
  fi
  if [[ -f "$RUN_DIR/$PORT.pid" ]]; then
    local pid attempt
    pid="$(cat "$RUN_DIR/$PORT.pid")"
    for attempt in $(seq 1 40); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
  fi
}

test_suite() {
  dump
  echo "→ running the offline reader against $(basename "$DUMP")"
  (cd "$ROOT" && REDISCAT_RDB_PATH="$DUMP" cargo test -p redis-rdb --test live -- --ignored --nocapture)
  stop
}

case "${1:-test}" in
  dump) dump ;;
  test) test_suite ;;
  stop) stop ;;
  *) die "usage: $0 {dump|test|stop}" ;;
esac
