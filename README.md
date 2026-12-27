# LAN Flow

[English](README.md) | [中文](README_zh.md)

Transfer files between devices on the same local network. Built with Hono and a minimal set of runtime dependencies, using native browser APIs — no internet required. Files go through an HTTP relay: uploads are written to disk, the server notifies peers via SSE `relay-file` to download, and the peer's download progress is sent back to the sender.

## Quick Start

Requires Node.js **>=22.12**.

```bash
npx lan-flow
```

This opens your local browser automatically (`http://127.0.0.1:8787`). Devices on the same LAN can join using the address printed in the terminal.

Custom port:

```bash
PORT=9000 npx lan-flow
```

Headless server / don't open a browser:

```bash
NO_OPEN=1 npx lan-flow
```

Chunked upload settings: edit `config.json` in the project root:

```json
{
  "upload": {
    "chunkSizeMB": 16,
    "chunkThresholdMB": 16,
    "chunkRetries": 6
  }
}
```

- `chunkSizeMB`: chunk size, 1–256, default 16
- `chunkThresholdMB`: minimum file size to use chunking, 1–4096, default 16
- `chunkRetries`: retry count per failed chunk, 0–10, default 6

Save and refresh the page to apply; uploads already in progress keep the chunk size they started with.

## Desktop App

The desktop app lives in `tinyjs-app/`: a TinyJS window with an embedded `lan-flow-server`. Same features as the `npx` version, with no Node.js installation required on the target machine.

- macOS: download `lan-flow-1.1.3.dmg` and drag `LAN Flow.app` to Applications
- Windows: run `lan-flow-1.1.3-setup.exe` and follow the setup wizard (installs to `%LOCALAPPDATA%\Programs\LAN Flow` by default)

Build:

```bash
npm run build:mac   # macOS
npm run build:win   # Windows
```

Output is in `tinyjs-app/dist/`; the Windows setup wizard is packaged with NSIS (`scripts/windows-installer.nsi`) in CI. CI artifacts are `lan-flow-macos` / `lan-flow-win`.

## Features

- Multi-device transfer with automatic discovery in a room; rename devices and set a receive allowlist
- HTTP relay: uploads land on disk before peers are notified; upload and download progress are shown in real time
- Cancel uploads or downloads at any time; the sender can revoke a landed file and the server stops serving it immediately
- Upload progress and peer download progress are shown separately — "uploaded" is not treated as "received"
- Direct download on desktop; system share / Save to Files on mobile
- Join via QR code (offline QR generation)

## Development

Source is in `src/`, built assets in `dist/`. Rebuild after changing source:

```bash
npm install
npm run minify
node server.js
```

`server.js` serves `dist/` first and falls back to `src/` if absent.

## License

MIT
