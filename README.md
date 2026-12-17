<div align="center">

# `bv-transfer`

**Fast, zero-configuration LAN file & folder transfer CLI inspired by [LocalSend](https://github.com/localsend/localsend).**

[![CI](https://github.com/xbvuno/bv-transfer/actions/workflows/ci.yml/badge.svg)](https://github.com/xbvuno/bv-transfer/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/bv-transfer.svg)](https://www.npmjs.com/package/bv-transfer)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

</div>

---

Share any file or folder over your local Wi-Fi/Ethernet network directly from the terminal — no cloud uploads, no accounts, no setup. Discover active peers automatically via UDP Multicast (`224.0.0.167:6686`) and pick files with a dynamic keyboard-driven CLI menu.

## Features

- **Zero-config LAN Discovery** — Uses LocalSend v2-inspired UDP Multicast (`224.0.0.167`) on dedicated port **`6686`** (`B`=66, `V`=86 in ASCII).
- **Files & Nested Folders** — Serve a single file or an entire directory tree; downloading a folder reconstructs its structure cleanly on disk.
- **Multi-Session Ready** — Run multiple `bv-transfer -s` terminals on the same machine simultaneously; ports auto-increment (`6686`, `6687`, …) while sharing UDP discovery.
- **Dynamic Interactive Selector** — Browse all discovered hosts grouped by `ip:port` using arrow keys, toggle multiple files/folders with `Space`, and press `Enter` to download.
- **Direct Host Mode** — Target a specific IP with `-f 192.168.1.10` (port is optional and defaults to `6686`).
- **Parallel Folder Downloads** — Downloads multiple files concurrently (default: 4 workers, configurable via `--concurrency`) for fast multi-file transfers.
- **On-the-Fly Gzip Compression (`-c`)** — Streams gzip compression via `node:zlib` for text/code/compressible files (automatically skipping already-compressed media & archives).
- **SHA-256 Integrity Verification** — Every downloaded file is verified in streaming against the server's `X-File-SHA256` checksum.
- **Streaming Tar Archives (`--tar`)** — Transfers entire folders in a single streaming `.tar` (or `.tar.gz` with `-c`) request with zero temp files on disk — ideal for projects with thousands of small files.
- **Smart SHA-256 Resume & Atomic Writes** — Checks size and `SHA-256` (via `HEAD`) before skipping existing files, automatically re-downloading truncated or modified files, and writes to `.bvpart` until verified. Pass `-o, --overwrite` to force re-download.
- **Live Progress on Client & Server** — Real-time `%` progress for both total transfer and current file on `--get`, plus live per-client `%` transfer progress on `--serve`.
- **Optional HTTPS (`--https`)** — Generates an ephemeral self-signed TLS certificate in memory (LocalSend v2 style) for encrypted transfers on untrusted Wi-Fi networks.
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

| Short | Long | Argument | Default | Mode | Description |
| --- | --- | --- | --- | --- | --- |
| `-s` | `--serve` | `<path>` | — | Serve | Share a file or folder on the local network |
| `-g` | `--get` | `[path]` | `.` | Get | Discover hosts and download selected items into `[path]` |
| `-f` | `--from` | `<ip[:port]>` | — | Get | Connect directly to a specific host (port defaults to `6686`) |
| `-p` | `--port` | `<number>` | `6686` | Serve | Strict TCP port to bind (omitting enables `6686+` auto-increment) |
| `-n` | `--name` | `<alias>` | OS hostname | Serve | Custom display name shown to peers |
| `-t` | `--timeout` | `<ms>` | `1500` | Get | LAN multicast discovery timeout in milliseconds |
| `-c` | `--compress` | — | `false` | Serve / Get | Enable on-the-fly gzip streaming compression for compressible files |
| — | `--tar` | — | `false` | Serve / Get | Stream folders as a single tar/tar.gz archive (zero temp files) |
| — | `--https` | — | `false` | Serve / Get | Use encrypted HTTPS with an ephemeral self-signed TLS certificate |
| `-o` | `--overwrite` | — | `false` | Get | Overwrite existing files instead of skipping them |
| — | `--concurrency` | `<number>` | `4` | Get | Max parallel file downloads (range `1–16`) |
| — | `--pin` | `<pin>` | — | Serve / Get | Optional PIN to protect a share or authenticate a download |
| `-v` | `--version` | — | — | Global | Print CLI version |
| `-h` | `--help` | — | — | Global | Display help and usage information |

## How It Works

`bv-transfer` follows the **LocalSend Protocol v2** Reverse File Transfer (Download API):

1. **Discovery**: Servers listen on UDP multicast `224.0.0.167:6686` (`reuseAddr: true`). Clients broadcast a discovery probe (`announce: true`) and receive peer info including each session's active TCP port.
2. **Manifest**: Clients call `POST /api/localsend/v2/prepare-download` (with optional `?pin=...`) to fetch the session ID and file manifest.
3. **Transfer**: Selected files are streamed via `GET /api/localsend/v2/download?sessionId=...&fileId=...` directly to disk with path-traversal protection.

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, testing guidelines, Conventional Commits format, and our GitHub Flow pull request process.

## License

MIT © [xbvuno](https://github.com/xbvuno) — see [LICENSE](./LICENSE).
