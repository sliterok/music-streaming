# Torrent Radio — Architecture & Desktop Release Proposal

## Goal
Ship an open-source desktop app (Windows, Linux, macOS) with **zero torrent traffic on the VDS**, instant web/catalog updates, and a browser demo mode.

## 1. Conceptual Split

| Layer | Host | Responsibilities |
| :--- | :--- | :--- |
| **Web UI + Catalog + Auth** | User's VDS (behind Cloudflare) | Static frontend, release catalog, existing GitHub OIDC auth, and user state sync (favorites, history, bans). Updates independently of desktop releases. |
| **Desktop Shell + P2P Engine** | User's machine (local only) | Opens hosted VDS URL in system WebView; spawns local HTTP/BitTorrent streamer on `127.0.0.1:<free_port>` with a per-launch random `token`; exits cleanly when the window closes (no background daemon/tray). |

* **Demo Mode (GitHub → VDS link):** Opening the hosted site in a regular browser (no local `port`/`token`) enables full catalog browsing, Radio Tuner filtering, and GitHub login/user-data interaction, while disabling playback and prompting to download the desktop release.
* **Local Bridge:** Shell loads `https://<vds-domain>/?port=<PORT>&token=<TOKEN>`. Local backend checks `token`, streams audio via HTTP `Range` requests, and sets `Access-Control-Allow-Origin: https://<vds-domain>` + `Access-Control-Allow-Private-Network: true`.
* **Open Source:** Full source code on GitHub; binaries built exclusively via CI.

## 2. Runtime & Shell Decision Gate

### Option A — Primary: Bun + Electrobun
1. **SQLite:** If the VDS owns catalog and user state, remove SQLite from the local binary completely. If local SQLite is still needed, swap `better-sqlite3` → `bun:sqlite` (similar sync API; existing `.sqlite` files stay 100% compatible).
2. **Smoke test:** Run `webtorrent` under Bun against real releases and verify TCP/UDP peers, DHT, disk streaming, and native deps (`node-datachannel`, `utp-native`).
3. **If stable:** Package with **Electrobun** (system WebView + Bun, ~15–25 MB compressed).

### Option B — Fallback: Tauri v2 + Node.js Sidecar
* **Trigger:** Any `webtorrent` instability or native addon breakage under Bun.
* **Implementation:** Minimal Tauri v2 shell (pick free port, spawn sidecar, load VDS URL, kill sidecar on close) + existing Node.js backend bundled into a single executable (Node SEA / `@yao-pkg/pkg`). ~25–40 MB compressed.

## 3. Releases (GitHub Actions)
Build automatically on `git tag v*` across `windows-latest`, `ubuntu-latest`, and `macos-latest`:
* **Windows:** NSIS installer (`-setup.exe`) + `portable.zip`
* **Linux:** `.deb` / `.rpm` + `.AppImage` (portable)
* **macOS:** `.dmg` (arm64 + x64)

## 4. Execution Order
1. Split local P2P streaming endpoints from VDS web/auth/catalog endpoints; gate playback behind Demo Mode when `port`/`token` are absent.
2. Run the Bun + `webtorrent` (+ `bun:sqlite` if still needed) compatibility check.
3. Implement chosen shell (Electrobun or Tauri v2 sidecar) and `port`/`token` handoff.
4. Add `.github/workflows/release.yml` for automated installer + portable builds.