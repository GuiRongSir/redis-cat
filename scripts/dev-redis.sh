#!/usr/bin/env bash
# Start a throwaway local Redis for smoke testing.
set -euo pipefail

PORT="${PORT:-6379}"

if command -v redis-cli >/dev/null 2>&1 && redis-cli -p "$PORT" ping >/dev/null 2>&1; then
  echo "Redis already responding on 127.0.0.1:$PORT"
  exit 0
fi

if command -v redis-server >/dev/null 2>&1; then
  echo "→ starting redis-server on 127.0.0.1:$PORT (no persistence)"
  exec redis-server --port "$PORT" --save '' --appendonly no
fi

if command -v docker >/dev/null 2>&1; then
  echo "→ starting redis:7-alpine via docker on 127.0.0.1:$PORT"
  exec docker run --rm -p "$PORT:6379" redis:7-alpine \
    redis-server --save '' --appendonly no
fi

echo "Neither redis-server nor docker is available." >&2
exit 1
