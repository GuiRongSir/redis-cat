#!/usr/bin/env bash
# Run the full local verification suite: fmt, clippy, Rust tests, frontend build and tests.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ ! -d app/node_modules ]]; then
  echo "app/node_modules is missing; run: cd app && npm install" >&2
  exit 1
fi

step() { printf '\n\033[1m→ %s\033[0m\n' "$1"; }

step "cargo fmt --all --check"
cargo fmt --all --check

step "cargo clippy --workspace --all-targets"
cargo clippy --workspace --all-targets -- -D warnings

step "cargo test --workspace"
cargo test --workspace

step "frontend typecheck + build"
(cd app && npm run build)

step "frontend tests"
(cd app && npm test)

printf '\n\033[32mAll checks passed.\033[0m\n'
