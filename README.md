<p align="center">
  <img src="app/src-tauri/icons/icon.png" alt="Redis Cat" width="160" />
</p>

<h1 align="center">Redis Cat · Redis Desktop Client</h1>

<p align="center">A native, fast and minimal Redis workbench for Windows, macOS and Linux.</p>

<p align="center">
  English |
  <a href="README_zh.md" target="_blank" rel="noopener noreferrer">简体中文</a>
</p>

Redis Cat uses Rust for all Redis I/O and security boundaries, Tauri 2 for the desktop shell, and React + TypeScript for the interface. From everyday key-value inspection and large-scale migrations to offline RDB analysis and server monitoring, everything lives in one lightweight desktop app.

## User Manual

Full instructions, feature guides and FAQs are available in the online user manual:

- User manual: <a href="https://rediscat.rcgzs.top/guide/overview.html" target="_blank" rel="noopener noreferrer">rediscat.rcgzs.top/guide/overview.html</a>

## Screenshots

### Server status

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/status.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/status.png" alt="Server status" />
</a>

### Keyspace and value editing

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/keyspace.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/keyspace.png" alt="Keyspace and value editing" />
</a>

### Command-line terminal

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/terminal.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/terminal.png" alt="Command-line terminal" />
</a>

### Settings centre

<a href="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/settings.png" target="_blank" rel="noopener noreferrer">
  <img src="https://github.com/GuiRongSir/redis-cat/blob/main/assets/screenshots/settings.png" alt="Settings centre" />
</a>

## Features

### Connection management

- Supports standalone, Sentinel and Cluster modes, as well as SSH tunnels and TLS-encrypted connections.
- Connection settings are stored locally; passwords are not written to disk by default. When "Remember password" is enabled, the password is saved as AEAD ciphertext in the local SQLite database.

### Keyspace browsing and value editing

- `SCAN`-based keyspace indexing with virtual scrolling, avoiding `KEYS *` on large instances.
- Filter by prefix, type, TTL and more, with tree/list views, favourites and a snippet library.
- View and edit String, Hash, List, Set, ZSet, Stream, JSON, Geo and other data types.
- Value history, diff views and one-click rollback.
- Text / Hex / Base64 / JSON decoding views and custom decoders.
- Chunked loading of large values and a Monaco editor keep the UI responsive.

### Commands and diagnostics

- Built-in terminal with RESP2 / RESP3 support, command completion and a command reference, plus a snippet library.
- Live monitoring: server status, metric charts, slow logs, Monitor, Pub/Sub, client list and memory analysis.
- Sentinel and Cluster node status, along with cluster operations.
- ACL management and configuration diffing to spot differences between instances quickly.

### Migration and backup

- High-speed key migration across instances and bulk operations (batch delete, rename, TTL updates, etc.).
- Bulk import / export of keys and databases in common formats including CSV, JSON and Excel.
- Offline RDB parsing, tree browsing, type statistics and RDB restore.

### Security and experience

- Read-only mode is enforced in the Rust command layer; destructive commands require confirmation.
- Value redaction rules and field-level sensitive-data masking.
- Light / dark themes and a Simplified Chinese / English interface.
- Shortcut and editor preferences, a task dock and restored window state.
- Basic and Pro editions with offline license verification and activation.

## Installation

Download the installer for your platform from the official website:

- Website: <a href="https://rediscat.rcgzs.top/" target="_blank" rel="noopener noreferrer">rediscat.rcgzs.top</a>
- User manual: <a href="https://rediscat.rcgzs.top/guide/" target="_blank" rel="noopener noreferrer">rediscat.rcgzs.top/guide</a>

Supported platforms:

| Platform | Notes |
|---|---|
| Windows | x64 installer |
| macOS | Apple Silicon / Intel |
| Linux | Tauri bundles such as `.deb` / AppImage |

> You can also build from source; see the build guide below.

## Build Guide

### Prerequisites

- Rust stable (version and components pinned by `rust-toolchain.toml`; MSRV 1.89)
- Node.js 20.14+ and npm 10+
- Local Redis 6.2+ (optional for smoke tests, 7.x recommended)
- Tauri 2 system dependencies:
  - macOS: Xcode Command Line Tools
  - Windows: WebView2 Runtime, MSVC build tools
  - Linux: `libwebkit2gtk-4.1-dev`, `build-essential`, `curl`, `wget`, `file`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`

### Get the source

```bash
git clone <your-repo-url> redis-cat
cd redis-cat
```

### Install dependencies

```bash
# Install frontend dependencies (add --registry=https://registry.npmmirror.com if needed)
cd app && npm install && cd ..
```

### Development

```bash
# Start the desktop app (starts the Vite dev server automatically and installs
# node_modules when missing)
./scripts/dev.sh

# Or run it manually from the app directory
cd app && npm run tauri dev
```

### Build an installer

```bash
# Build the desktop bundle for the current platform (Tauri bundle)
./scripts/build.sh

# Or run it manually from the app directory
cd app && npm run tauri build
```

### Test and verify

```bash
# Run format check, clippy, Rust tests, frontend build and frontend tests in one pass
./scripts/verify.sh

# Or run each check separately
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cd app && npm run build && npm test
```

### Local helper scripts

```bash
# Start a throwaway local Redis for smoke tests (no persistence)
./scripts/dev-redis.sh

# UI-less CLI smoke test
cargo run -p rediscat-cli -- redis://127.0.0.1:6379/0
```

## Project Structure

```text
.
├─ Cargo.toml                 # Rust workspace: crates/* + app/src-tauri
├─ rust-toolchain.toml        # Pinned Rust toolchain configuration
├─ rustfmt.toml               # Formatting configuration
├─ .github/workflows/ci.yml   # CI: checks, tests and multi-platform bundles
├─ assets/                    # Project visual assets
├─ scripts/                   # Development, build, verification and local Redis scripts
├─ crates/
│  ├─ rediscat-sdk/           # DTOs, error codes and capability matrix (no tauri / redis deps)
│  ├─ rediscat-license/       # Offline Basic / Pro license verification
│  ├─ redis-core/             # Connections, sessions, command execution and INFO parsing
│  ├─ redis-index/            # SCAN indexing, filtering and tree building
│  ├─ redis-codec/            # Text / Hex / Base64 / JSON codec chain
│  ├─ redis-ssh/              # SSH tunnels
│  ├─ redis-rdb/              # Offline RDB parsing and restore
│  └─ rediscat-cli/           # UI-less smoke-test tool
└─ app/
   ├─ src/                    # React + TypeScript frontend
   │  ├─ components/          # UI components
   │  ├─ config/              # App and settings-centre configuration
   │  ├─ i18n/                # Chinese / English strings
   │  ├─ store/               # Zustand state
   │  └─ theme/               # Themes and styles
   └─ src-tauri/              # Tauri adapter, SQLite storage, IPC and capability config
```

## Tech Stack

| Layer | Choice |
|---|---|
| Desktop shell | Tauri 2 |
| Backend | Rust stable / edition 2024 (MSRV 1.89) |
| Redis protocol | `redis` 1.7 (tokio, connection-manager, cluster, sentinel, tls) |
| Frontend | React 18 + TypeScript 5.9 + Vite 6 + antd 5 |
| State and i18n | Zustand, i18next |
| Local storage | SQLite (bundled rusqlite, WAL) |
| Password encryption | `ring` ChaCha20-Poly1305 + a local key file |
| SSH / TLS | `russh`, `rustls` (unified on the `ring` crypto backend) |

## Design Constraints

1. **Never run `KEYS *`**: indexing always uses `SCAN`, reports progress in batches and can be cancelled.
2. **The index stores key names only**: type, TTL and memory are fetched per visible page to keep memory bounded with millions of keys.
3. **Passwords are stored encrypted**: SQLite only holds AEAD ciphertext, with the key kept in the local application data directory. Without "Remember password", nothing is persisted. Exported configurations omit the key by default.
4. **Read-only mode is enforced in Rust**: the frontend flag is only an intent; interception happens in the command layer.
5. **Large values are chunked over IPC**: a single serialisation should never stall the UI.
6. **Errors are unified as `IpcError`**: `code` drives i18n messages and `detail` only carries redacted technical details.

## Restricted-network Environments

If crates.io is unreachable, prefetch dependencies through the rsproxy mirror:

```bash
cargo --config 'source.crates-io.replace-with="rsproxy"' \
      --config 'source.rsproxy.registry="sparse+https://rsproxy.cn/index/"' fetch
```

Once dependencies are cached, set `CARGO_NET_OFFLINE=true` for later builds. For npm, use `https://registry.npmmirror.com`.

## License

MIT
