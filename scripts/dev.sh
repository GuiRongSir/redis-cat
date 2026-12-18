#!/usr/bin/env bash
# Start the desktop app in development mode.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/app"

if [[ ! -d node_modules ]]; then
  echo "→ installing frontend dependencies"
  if [[ -n "${NPM_REGISTRY:-}" ]]; then
    npm install --registry="$NPM_REGISTRY"
  else
    npm install
  fi
fi

exec npm run tauri dev
