# MyCobalt Desktop

A standalone Windows desktop media downloader built as a non-profit fork of **[imputnet/cobalt](https://github.com/imputnet/cobalt)**.

MyCobalt packages the **cobalt** local API server, static Svelte web interface, and an Electron desktop wrapper into a single self-contained Windows application—no external servers, browser redirects, or manual terminal setup required.

---

## Key Features

- **Self-Contained Desktop App:** Automatically launches and manages the bundled local API (`127.0.0.1:9000`) and static UI (`127.0.0.1:9001`) on startup, and cleanly terminates all background child processes (including `ffmpeg.exe`) on exit.
- **Multi-Quality Queue & Direct Folder Saving:**
  - Paste a link or click `>>` to inspect available resolutions and codecs via `POST /formats`.
  - Select any resolution directly from the queue card to pick a target folder and download with real-time progress tracking.
- **Persistent Download History & Quick File Location:**
  - Saved items and downloaded file paths persist across app restarts in local storage (automatically verified against disk).
  - Click the folder icon on any downloaded item to view all saved quality versions on separate rows and reveal the exact file in Windows File Explorer.
  - Safe deletion confirmation warns and removes downloaded files from disk when removing a downloaded item from the queue.
- **In-App Download Handling:** Keeps `tunnel` and `redirect` streams inside the Electron download manager instead of opening external browser tabs.
- **Service & Streaming Reliability Fixes:**
  - Improved YouTube adaptive stream resolution (`VISIONOS` / `IOS` fallback, cross-codec 1440p/2160p selection, and strict non-empty stream checks).
  - TikTok WAF/403 detection, session cookie handling, and extraction improvements.

---

## Project Structure

```text
cobalt/
├── api/          # Node.js backend API (runs locally on 127.0.0.1:9000)
├── web/          # SvelteKit static frontend (served locally on 127.0.0.1:9001)
├── desktop/      # Electron wrapper, IPC bridge, preload scripts & Windows packager
└── docs/         # Technical development & session logs
