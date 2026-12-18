#!/usr/bin/env bash
# Bring up (and down) two throwaway TLS servers, each with its own certificate
# chain generated under target/: a private CA, a server certificate for
# 127.0.0.1/localhost, and one client certificate.
#
# The two nodes differ only in who they let in, which is what the live TLS suite
# needs to tell a trusted chain apart from a demanded client identity:
#   6392  tls-auth-clients no   any client with a valid chain is welcome
#   6393  tls-auth-clients yes  a client certificate must be presented
#
# Nothing is persisted, and every file lives under target/, never near a real
# keyspace. The ports stay clear of 6379, of the 6399 the other live suites use
# and of the cluster/sentinel ranges.
#
#   ./scripts/test-tls.sh start     # certificates + both nodes
#   ./scripts/test-tls.sh status    # what each node accepts right now
#   ./scripts/test-tls.sh stop      # shut everything down, drop target/tls-test
#
# The certificates are what the connection form points at: the CA is
# target/tls-test/certs/ca.crt, the client identity is client.crt/client.key.
set -euo pipefail

ANY_CLIENT_PORT=6392
CLIENT_CERT_PORT=6393
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${TLS_RUN_DIR:-$ROOT/target/tls-test}"
CERT_DIR="$RUN_DIR/certs"
CA_CERT="$CERT_DIR/ca.crt"
CA_KEY="$CERT_DIR/ca.key"
PROBE_TIMEOUT=2

die() {
  printf '\033[31m%s\033[0m\n' "$1" >&2
  exit 1
}

command -v redis-server >/dev/null 2>&1 || die "redis-server is not installed"
command -v redis-cli >/dev/null 2>&1 || die "redis-cli is not installed"
command -v openssl >/dev/null 2>&1 || die "openssl is not installed"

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

# A caller names the node by its port; only the client-certificate node expects
# a client identity to be presented.
cli() {
  local port="$1"
  shift
  local args=(-h 127.0.0.1 -p "$port" --tls --cacert "$CA_CERT")
  if [[ "$port" == "$CLIENT_CERT_PORT" ]]; then
    args+=(--cert "$CERT_DIR/client.crt" --key "$CERT_DIR/client.key")
  fi
  with_timeout "$PROBE_TIMEOUT" redis-cli "${args[@]}" "$@" 2>/dev/null
}

probe() {
  cli "$1" ping | grep -q PONG
}

# A node is up when it has written its pid file and logged that it is listening
# — checked before any client touches the port.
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

# One CA, one server identity and one client identity, so the suite can point at
# the files it needs: a chain to trust, and a certificate to present.
generate_certs() {
  mkdir -p "$CERT_DIR"
  echo "→ generating a CA, a server certificate and a client certificate in $CERT_DIR"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
    -subj "/CN=Redis Cat Test CA" \
    -keyout "$CA_KEY" -out "$CA_CERT" >/dev/null 2>&1
  # A certificate names the machine it is presented for: the client dials an
  # address, and a name that is not in this list fails verification.
  openssl req -newkey rsa:2048 -nodes \
    -subj "/CN=localhost" \
    -keyout "$CERT_DIR/server.key" -out "$CERT_DIR/server.csr" >/dev/null 2>&1
  printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\n' >"$CERT_DIR/server.ext"
  openssl x509 -req -days 2 \
    -in "$CERT_DIR/server.csr" \
    -CA "$CA_CERT" -CAkey "$CA_KEY" -CAcreateserial \
    -extfile "$CERT_DIR/server.ext" \
    -out "$CERT_DIR/server.crt" >/dev/null 2>&1
  # The client certificate answers the second node's question: who is calling.
  openssl req -newkey rsa:2048 -nodes \
    -subj "/CN=rediscat-client" \
    -keyout "$CERT_DIR/client.key" -out "$CERT_DIR/client.csr" >/dev/null 2>&1
  openssl x509 -req -days 2 \
    -in "$CERT_DIR/client.csr" \
    -CA "$CA_CERT" -CAkey "$CA_KEY" -CAcreateserial \
    -out "$CERT_DIR/client.crt" >/dev/null 2>&1
  rm -f "$CERT_DIR"/*.csr "$CERT_DIR"/*.ext
}

start_node() {
  local port="$1" auth_clients="$2"
  (
    cd "$RUN_DIR"
    redis-server \
      --port 0 \
      --tls-port "$port" \
      --tls-cert-file "$CERT_DIR/server.crt" \
      --tls-key-file "$CERT_DIR/server.key" \
      --tls-ca-cert-file "$CA_CERT" \
      --tls-auth-clients "$auth_clients" \
      --save '' \
      --appendonly no \
      --daemonize yes \
      --pidfile "$RUN_DIR/$port.pid" \
      --logfile "$RUN_DIR/$port.log" \
      --dir "$RUN_DIR"
  )
  wait_for_ready "$port" || die "node $port did not come up; see $RUN_DIR/$port.log"
}

start() {
  if probe "$ANY_CLIENT_PORT" && probe "$CLIENT_CERT_PORT"; then
    echo "TLS nodes already answering on $ANY_CLIENT_PORT and $CLIENT_CERT_PORT"
    exit 0
  fi

  mkdir -p "$RUN_DIR"
  local port
  for port in "$ANY_CLIENT_PORT" "$CLIENT_CERT_PORT"; do
    # The probe is a TLS handshake, so a plain server on the port answers
    # nothing and would look free. A listener at all is enough to stop here.
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 &&
      die "port $port already has a listener; stop it first"
  done

  rm -f "$RUN_DIR"/*.log "$RUN_DIR"/*.pid
  generate_certs

  echo "→ starting TLS nodes: $ANY_CLIENT_PORT (any chain) and $CLIENT_CERT_PORT (client certificate)"
  start_node "$ANY_CLIENT_PORT" no
  start_node "$CLIENT_CERT_PORT" yes

  probe "$ANY_CLIENT_PORT" || die "node $ANY_CLIENT_PORT does not answer over TLS; see $RUN_DIR/$ANY_CLIENT_PORT.log"
  probe "$CLIENT_CERT_PORT" || die "node $CLIENT_CERT_PORT does not answer with the client certificate; see $RUN_DIR/$CLIENT_CERT_PORT.log"
  echo "TLS nodes ready; CA at $CA_CERT, client identity at $CERT_DIR/client.crt"
}

# What each node lets through, asked from the outside: the open node must answer
# without a client certificate, and the closed one must refuse.
status() {
  probe "$ANY_CLIENT_PORT" ||
    die "no TLS node answering on $ANY_CLIENT_PORT; run: $0 start"
  printf '== node %s (tls-auth-clients no)\n' "$ANY_CLIENT_PORT"
  cli "$ANY_CLIENT_PORT" info server | grep -E 'redis_version|tcp_port' || true
  echo
  printf '== node %s (tls-auth-clients yes)\n' "$CLIENT_CERT_PORT"
  cli "$CLIENT_CERT_PORT" info server | grep -E 'redis_version|tcp_port' || true
  echo
  printf 'client certificate presented: %s\n' "$(cli "$CLIENT_CERT_PORT" ping)"
  # The same node, dialled with the chain but without the identity.
  if with_timeout "$PROBE_TIMEOUT" redis-cli -h 127.0.0.1 -p "$CLIENT_CERT_PORT" \
    --tls --cacert "$CA_CERT" ping >/dev/null 2>&1; then
    echo "without a client certificate: answered, which the node should not do"
  else
    echo "without a client certificate: refused"
  fi
}

stop() {
  if [[ ! -d "$RUN_DIR" ]]; then
    echo "no TLS test directory at $RUN_DIR"
    return 0
  fi
  echo "→ stopping the TLS test nodes"
  local port attempt pid
  for port in "$ANY_CLIENT_PORT" "$CLIENT_CERT_PORT"; do
    if [[ -f "$RUN_DIR/$port.pid" ]]; then
      kill "$(cat "$RUN_DIR/$port.pid")" 2>/dev/null || true
    else
      cli "$port" shutdown nosave || true
    fi
  done
  for port in "$ANY_CLIENT_PORT" "$CLIENT_CERT_PORT"; do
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
  certs) generate_certs ;;
  restart)
    stop
    start
    ;;
  *)
    echo "usage: $0 {start|stop|status|certs|restart}" >&2
    exit 2
    ;;
esac
