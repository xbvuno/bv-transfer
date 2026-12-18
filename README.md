<div align="center">

# `bv-transfer`

**Fast, zero-configuration LAN file & folder transfer CLI inspired by [LocalSend](https://github.com/localsend/localsend).**

[![CI](https://github.com/xbvuno/bv-transfer/actions/workflows/ci.yml/badge.svg)](https://github.com/xbvuno/bv-transfer/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/bv-transfer.svg)](https://www.npmjs.com/package/bv-transfer)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

</div>

---

Share any file or folder over your local Wi-Fi/Ethernet network directly from the terminal — no cloud uploads, no accounts, no setup. Discover active peers automatically via UDP Multicast (`224.0.0.167:6686`) and pick files with a dynamic keyboard-driven CLI menu.

## Features

- **3-Layer LAN Discovery** — Per-interface UDP Multicast (`224.0.0.167:6686`), UDP Subnet Broadcast (`192.168.x.255`), and automatic fast `/24` HTTPS/HTTP subnet fallback for routers that filter UDP between Wi-Fi and Ethernet.
- **Files & Nested Folders** — Serve a single file or an entire directory tree; downloading a folder reconstructs its structure cleanly on disk.
- **Multi-Session Ready** — Run multiple `bv-transfer -s` terminals on the same machine simultaneously; ports auto-increment (`6686`, `6687`, …) while sharing UDP discovery.
- **Dynamic Interactive Selector** — Browse all discovered hosts grouped by `ip:port` using arrow keys, toggle multiple files/folders with `Space`, and press `Enter` to download.
- **Direct Host Mode** — Target a specific IP with `-f 192.168.1.10` (port is optional and defaults to `6686`).
- **CPU-Thread Parallel Downloads** — Automatically scales parallel file downloads to your machine's available CPU threads (`os.availableParallelism()`), tunable via `--concurrency`.
- **Node 24 Native Zstandard & Interactive Tar** — After choosing files/folders in `--get`, interactively pick whether to stream folders as a single `.tar` archive and whether to enable on-the-fly native `zstd` compression (4–6× faster than gzip, with automatic `gzip` fallback and smart exclusion of media, archives, and game containers).
- **High-Throughput LAN Engine** — Persistent HTTP/HTTPS Keep-Alive connection pools, `TCP_NODELAY`, and 256 KB streaming I/O buffers saturate Gigabit and 2.5 Gbps LAN links.
- **SHA-256 Integrity & Folder Authenticity** — Verifies every file with `SHA-256` (with batch hash pre-checking and 1 automatic retry on transient mismatch), preserves empty subdirectories, and validates a **canonical SHA-256 folder tree digest** after transfer — even **without tar**.
- **Smart SHA-256 Resume & Atomic Writes** — Checks size and `SHA-256` (via `HEAD`) before skipping existing files, automatically re-downloading truncated or modified files, and writes to `.bvpart` until verified. Pass `-o, --overwrite` to force re-download.
- **Live Progress on Client & Server** — Real-time `%` progress for both total transfer and current file on `--get`, plus live per-client `%` transfer progress on `--serve`.
- **Encrypted HTTPS by Default** — Automatically generates an ephemeral self-signed TLS certificate in memory (LocalSend v2 style) for encrypted LAN transfers with zero flags. `--get` and `-f` auto-detect HTTPS or HTTP (`--http` available on `--serve` if plain HTTP is needed).
- **Safe & Optional PIN Auth** — Built-in path-traversal protection and optional `--pin` authentication.

## Installation

```bash
npm install -g bv-transfer
```

Or run without installing globally:

```bash
npx bv-transfer --help
```

## Quick Start

### 1. Serve a file or folder

```bash
# Share a folder (uses default port 6686, auto-increments if busy)
bv-transfer -s ./my-project

# Share a single file on a strict custom port
bv-transfer --serve ./video.mp4 --port 7000

# Share with a custom alias and PIN protection
bv-transfer -s ./private-docs -n "Work Laptop" --pin 1234
```

Example output:
```text
✔ Share server is live on the local network!

  Address(es):
    192.168.1.10:6686

  Host alias:  Work Laptop
  Serving:     /path/to/my-project
  Contents:    14 file(s), 21.3 MB

  Receive on another device: bv-transfer -g   or   bv-transfer -g -f 192.168.1.10
  Press Ctrl+C to stop serving.
```

### 2. Discover hosts & download interactively

```bash
# Download into current directory (.)
bv-transfer -g

# Download into a specific folder
bv-transfer --get ./downloads
```

Example interactive menu:
```text
? Select files or folders to download to ./downloads:
── 192.168.1.10:6686 (Work Laptop):
 ❯ ◯   folder/ (12 files, 18.1 MB)
   ◯   file.1 (2.4 MB)
   ◯   notes.txt (4.2 KB)
── 192.168.1.15:6686 (Desktop):
   ◯   archive.zip (42.0 MB)
```

### 3. Fetch directly from a specific host

```bash
# Port is optional (defaults to 6686)
bv-transfer -g -f 192.168.1.10

# Specify a custom port or secondary session
bv-transfer -g ./downloads -f 192.168.1.10:6687

# Authenticate with PIN
bv-transfer -g ./downloads -f 192.168.1.10 --pin 1234
```

## CLI Flags Reference

### Serve-Only Flags (`--serve`)

| Short | Long | Argument | Default | Description |
| --- | --- | --- | --- | --- |
| `-s` | `--serve` | `<path>` | — | Share a file or folder on the local network |
| `-p` | `--port` | `<number>` | `6686` | Strict TCP port to bind (omitting enables `6686+` auto-increment) |
| `-n` | `--name` | `<alias>` | OS hostname | Custom display name shown to peers |
| — | `--http` | — | `false` | Serve over unencrypted HTTP instead of default HTTPS |

### Get-Only Flags (`--get`)

| Short | Long | Argument | Default | Description |
| --- | --- | --- | --- | --- |
| `-g` | `--get` | `[path]` | `.` | Discover hosts and download selected items into `[path]` |
| `-f` | `--from` | `<ip[:port]>` | — | Connect directly to a specific host (port defaults to `6686`) |
| `-t` | `--timeout` | `<ms>` | `1500` | LAN multicast discovery timeout in milliseconds |
| `-o` | `--overwrite` | — | `false` | Overwrite existing files instead of skipping identical files |
| — | `--concurrency` | `<number>` | CPU threads | Max parallel file downloads (`1–128`, defaults to `os.availableParallelism()`) |

### Shared Flags (Serve & Get)

| Short | Long | Argument | Default | Description |
| --- | --- | --- | --- | --- |
| — | `--pin` | `<pin>` | — | Optional PIN to protect a share (`--get` prompts automatically if omitted) |

### Global Flags

| Short | Long | Argument | Default | Description |
| --- | --- | --- | --- | --- |
| `-v` | `--version` | — | — | Print CLI version |
| `-h` | `--help` | — | — | Display help and usage information |

## How It Works

`bv-transfer` follows the **LocalSend Protocol v2** Reverse File Transfer (Download API):

1. **Discovery**: Servers listen on UDP multicast `224.0.0.167:6686` (`reuseAddr: true`). Clients broadcast a discovery probe (`announce: true`) and receive peer info including each session's active TCP port.
2. **Manifest**: Clients call `POST /api/localsend/v2/prepare-download` (with optional `?pin=...`) to fetch the session ID and file manifest.
3. **Transfer**: Selected files are streamed via `GET /api/localsend/v2/download?sessionId=...&fileId=...` directly to disk with path-traversal protection.

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, testing guidelines, Conventional Commits format, and our GitHub Flow pull request process.

## License

MIT © [xbvuno](https://github.com/xbvuno) — see [LICENSE](./LICENSE).
