# Claude Continuity Bridge

[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Manifest V3](https://img.shields.io/badge/Chrome%20%2F%20Brave-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

A lightweight, **zero-dependency** local Node.js server paired with a **Manifest V3 Chrome/Brave Side Panel extension** that gives you persistent multi-thread chat memory for `claude.ai` across isolated browser profiles and local git workspaces.

Instead of wrapping Claude in a brittle embedded webview, your browser handles authentication, Cloudflare checks, and profile isolation natively, while a loopback-only local server mirrors conversation turns to plain JSON files on disk and generates one-click Markdown handoffs whenever you switch accounts or start a fresh chat.

---

## Why This Exists

Anthropic binds web chat history to individual accounts on their servers. Switching between browser profiles (e.g., **Profile A → Profile B**) or resetting a long conversation means manually copying context around.

**Claude Continuity Bridge** solves this locally:
- Records your `claude.ai` turns automatically into human-readable JSON threads on disk.
- Lets you maintain a short, editable **Context Summary** + rolling window of the last *N* turns.
- Optionally appends your live local `git status` and `git diff` straight from your repository.
- Attaches `thread-handoff.md` and pre-fills Claude's composer in **one click** inside a fresh chat on any browser profile.

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Chrome / Brave (Profile A or Profile B)"]
    Page["claude.ai tab<br/>(MAIN world: interceptor.js)"]
    Content["Isolated Content Script<br/>(selectors.js + content.js)"]
    Panel["Docked Side Panel UI<br/>(sidepanel/)"]
    SW["MV3 Service Worker<br/>(background.js)"]

    Page -- "window.postMessage<br/>(cloned fetch/SSE turns)" --> Content
    Content -- "chrome.runtime.sendMessage" --> SW
    Panel <-- "chrome.runtime.sendMessage" --> SW
    SW -- "RESUME_THREAD<br/>(DataTransfer file inject)" --> Content
  end

  subgraph Local["Local Machine (Loopback Only)"]
    Server["Node.js HTTP API<br/>127.0.0.1:47800<br/>(X-Bridge-Token auth)"]
    Disk[("data/<br/>index.json, threads/, archives/")]
    Repo[("Optional Local Git Repo<br/>(git status + git diff)")]

    SW <-- "HTTP + X-Bridge-Token" --> Server
    Server <-- "Atomic JSON writes" --> Disk
    Server -. "execFile('git', ...)" .-> Repo
  end
```

---

## Features

| Feature | How It Works |
|---|---|
| **Multi-Chat Manager** | Separate JSON threads in `data/threads/` with create, inline rename, pin-to-top, keyword search (title, summary, and full message text), and delete confirmation. |
| **Automatic Turn Capture** | MAIN-world `window.fetch` wrapper clones `claude.ai` completion streams without disrupting the UI, parses both Anthropic `content_block_delta` (`text_delta`, skipping internal `thinking_delta`) and classic `completion` SSE chunks, and deduplicates by message ID. |
| **Record / Pause Toggle** | Pause syncing for quick off-topic questions so they do not clutter your active project thread. |
| **Two-Mode Clear Chat** | **Archive & Reset** saves a timestamped snapshot in `data/archives/` before clearing messages (preserving your summary); **Hard Clear** empties messages immediately. |
| **One-Click Cross-Profile Resume** | Generates `thread-handoff.md` (summary + last 10–15 turns + optional `git diff`), attaches it via `DataTransfer` onto Claude's file input, and pre-fills the composer. |
| **Summarize Helper & Exports** | Built-in **Copy Summarize Prompt** button, auto-saving summary box, standalone full-thread **Export `.md`**, plus **Pull Page Turns** (DOM fallback) and manual turn entry. |
| **Live `git diff` Context** | Optionally runs `git status --short` and `git diff` (staged + unstaged, capped safely) in `TARGET_REPO_PATH` and embeds recent code edits in the handoff file. |
| **Zero Dependencies** | Runs purely on built-in Node.js modules (`node:http`, `node:fs`, `node:crypto`, `node:child_process`) — no `npm install` or native SQLite build required. |

---

## Project Structure

```text
claude-continuity-bridge/
├── LICENSE
├── README.md
├── start-server.bat           # Windows one-click server launcher
├── server/
│   ├── package.json
│   ├── env.js                 # Zero-dependency .env parser + auto-generator
│   ├── server.js              # Loopback HTTP API (127.0.0.1:47800)
│   ├── store.js               # Atomic JSON storage, archives, handoff & git diff
│   ├── .env.example           # Environment template (real .env is gitignored)
│   └── test/
│       ├── server.test.js     # API, auth, concurrency, archive & git diff tests
│       └── interceptor.test.js # SSE stream & request parser unit tests
├── data/                      # Auto-created on first run (gitignored)
│   ├── index.json
│   ├── archives/
│   └── threads/
└── extension/
    ├── manifest.json          # MV3 config (sidePanel + MAIN world interceptor)
    ├── icons/                 # Extension icons (16/32/48/128px)
    ├── selectors.js           # Isolated claude.ai DOM selectors for fast fixes
    ├── background.js          # Authenticated localhost proxy & tab bridge
    ├── interceptor.js         # MAIN-world fetch/SSE capture script
    ├── content.js             # Verified message relay + handoff injector
    └── sidepanel/
        ├── index.html         # Docked Side Panel UI
        ├── app.js             # Multi-chat, search, clear, export & resume logic
        └── styles.css         # Dark/light adaptive Claude-inspired styling
```

---

## Quick Start

### Prerequisites
- **Node.js 18+** (uses native `node:test` and modern built-in modules)
- **Google Chrome** or **Brave** (supports Manifest V3 Side Panel API)

### 1. Clone & Start the Local Server

```bash
git clone https://github.com/notavishek/claude-continuity-bridge.git
cd claude-continuity-bridge/server
node server.js
```

> On Windows, you can also double-click `start-server.bat`.

On first run, the server automatically creates `server/.env` with a cryptographically random `BRIDGE_TOKEN` and prints it in your terminal:

```dotenv
BRIDGE_TOKEN=<auto-generated-48-char-hex-token>
PORT=47800
TARGET_REPO_PATH=
```

*(Optional)* To include live `git diff` output in handoffs, set `TARGET_REPO_PATH` in `server/.env` to the absolute path of your local git repository and restart the server.

### 2. Load the Extension in Profile A & Profile B

1. In Chrome or Brave (**Profile A**), open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension/` folder inside this repo.
4. Pin **Local Claude Bridge** to the toolbar and click it to open the **Side Panel**.
5. Open **Settings (gear icon)**, paste your `BRIDGE_TOKEN` from `server/.env`, set **Profile / Account Tag** to `Profile A`, and click **Save & Connect**.
6. Repeat steps 1–5 in **Profile B**, pointing to the **exact same `extension/` folder** and using the **same `BRIDGE_TOKEN`** (with Account Tag set to `Profile B`).

> If `https://claude.ai` was already open before loading the extension, refresh the tab once so the content scripts attach.

---

## Daily Cross-Profile Workflow

1. **Record in Profile A:** Click **`+ New Chat`** in the Side Panel, name your thread, and chat normally on `claude.ai`. Turns save automatically to `data/threads/<id>.json`.
2. **Pause when needed:** Click **`Pause Recording`** before asking unrelated one-off questions.
3. **Refresh the summary before switching:** Click **`Copy Summarize Prompt`**, paste it into Claude to generate a tight 12–15 line summary, and paste the result into **Context Summary** (auto-saves).
4. **Resume in Profile B:** Switch to Profile B, open a fresh chat at `https://claude.ai`, open the Side Panel (your active thread is already synced), optionally check **`Include git diff`**, and click **`Resume in Current Tab`**.
5. **Continue seamlessly:** Review the attached `thread-handoff.md` and pre-filled prompt, press **Enter**, and continue working — new replies in Profile B append directly to the same shared local thread.

---

## Local REST API (`http://127.0.0.1:47800`)

Every endpoint requires the `X-Bridge-Token` header matching `server/.env`.

| Method & Endpoint | Description |
|---|---|
| `GET /health` | Connectivity check + configured `TARGET_REPO_PATH` status |
| `GET /threads?q=keyword` | List threads (pinned first, newest first) filtered by title, summary, or message text |
| `POST /threads` | Create a new empty local thread |
| `GET /threads/:id` | Fetch a full thread JSON including `messages[]` |
| `PATCH /threads/:id` | Update `title`, `pinned`, `recording`, `summary`, or mark `active: true` |
| `DELETE /threads/:id` | Permanently delete a thread JSON file and remove its index entry |
| `POST /threads/:id/messages` | Append captured user/assistant turn(s), deduplicated by message ID |
| `POST /threads/:id/clear` | Clear `messages[]`; pass `{ "archive": true }` to snapshot into `data/archives/` first |
| `GET /threads/:id/handoff?limit=12&diff=true` | Return formatted handoff Markdown (add `&format=json` for JSON + metadata) |
| `GET /threads/:id/export` | Download the full thread history as a standalone `.md` file |

---

## Running Tests

```bash
cd server
node --test test/server.test.js test/interceptor.test.js
```

Covers token/origin/path-traversal security, CRUD & search, concurrent writes & deduplication, pause state, Archive & Reset vs. Hard Clear, rolling handoff + live `git diff`, and chunked Anthropic SSE stream parsing.

---

## Security & Maintenance

- **Loopback-only binding:** The server hardcodes `127.0.0.1` (never `0.0.0.0`), validates `X-Bridge-Token` in constant time, and rejects non-extension browser `Origin` headers with `403 Forbidden`.
- **Private data stays local:** `data/` and `server/.env` are excluded in `.gitignore` so personal transcripts and tokens are never committed.
- **Easy DOM maintenance:** All `claude.ai` selectors (`input[type="file"]`, ProseMirror composer, fallback message nodes) are isolated in [`extension/selectors.js`](./extension/selectors.js). If a frontend update breaks one-click attach, update that single file — or use **Download `.md`** / **Copy Handoff** in the meantime.
- **Platform terms:** Remember that Anthropic's terms and usage policies govern multi-account usage on `claude.ai`.

---

## License

MIT — see [LICENSE](./LICENSE).
