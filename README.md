# Torrent Radio

An open-source internet radio that plays music straight from BitTorrent. Tune a station
(genres, eras, title words, your likes) and Torrent Radio streams tracks from a large catalog
of music releases, prefetching the next one while the current one plays.

- **Desktop app (Windows, Linux, macOS):** runs the BitTorrent engine on your machine and
  plays everything locally. It lives in the system tray when you close the window.
- **Your other devices:** a phone or another browser signed in with the same GitHub
  account streams from your desktop over an encrypted WebRTC connection.
- **Web demo:** without a desktop app the hosted site still lets you browse the catalog,
  tune stations, keep favorites and history, and sign in.

The server that hosts the web UI never carries torrent traffic.

## How it fits together

```mermaid
flowchart LR
  subgraph VDS["VDS (behind Cloudflare)"]
    UI["Web UI (Preact)"]
    API["Catalog · Auth · Favorites · History"]
    SIG["WebRTC signaling room per account"]
  end
  subgraph Desktop["Desktop app (Electrobun + Bun)"]
    WV["WebView → hosted UI"]
    ENG["BitTorrent engine on 127.0.0.1:port (token)"]
    MR["Master relay (WebRTC)"]
  end
  Phone["Phone / other browser (Slave)"]
  Swarm(("BitTorrent peers"))

  WV -- "HTTP Range stream" --> ENG
  ENG <--> Swarm
  MR -- "signed session" --> SIG
  Phone -- "same GitHub account" --> SIG
  MR <-. "DataChannel: control + audio (direct or TURN)" .-> Phone
  WV --> UI
  Phone --> UI
```

1. **Local engine.** The desktop shell starts a WebTorrent engine on `127.0.0.1` with a random
   per-launch token and loads the hosted UI with `?port=…&token=…`. The engine only answers
   requests carrying the token, and browsers only from the VDS origin.
2. **Playback.** One persistent `<audio>` element plays the engine's HTTP stream. Track changes
   swap `src` straight to the prefetched track, a silent keepalive bridges any gap, and media
   metadata is updated in place. Windows SMTC and Android media controls stay attached
   across tracks. A track you switch away from stops at once, even while the engine is
   still answering. Long mixes (over 64 MB) are prefetched only up to their first 12 MB until
   they actually play.
3. **Remote devices.** When you sign in on the desktop, the engine joins a signaling room
   scoped to your GitHub account (one Master, up to 8 Slaves). A signed-in phone opens a
   WebRTC connection to it (Cloudflare STUN, plus Cloudflare Realtime TURN when configured).
   Control messages and audio travel over DataChannels. The phone requests byte ranges, and a
   service worker serves them to the `<audio>` element as an ordinary seekable stream. Playback
   starts after the first few hundred kilobytes, and skipping never waits for a whole file.
   Only the audio around the playhead is fetched (about a minute ahead, less with the data
   saver), plus the start of the next track. Service workers need a secure origin (HTTPS or
   `localhost`); elsewhere the phone falls back to downloading each track whole.
4. **Catalog and accounts** live on the VDS: the release catalog, stations and saved presets,
   favorites, history, and GitHub sign-in.

The desktop↔phone protocol is versioned (currently v2). After updating the site, update the
desktop app as well; a phone tells you when the desktop it reaches is out of date.

## Features

- **System tray:** closing the window hides it. The tray menu shows live torrent stats
  (↑/↓ speed, peers/seeds; click to open the Engine tab), *Open in App*, *Open in Browser*
  (the same session in your default browser) and *Quit*, which stops the engine cleanly.
- **Engine tab:**
  - **Desktop:** live swarm metrics, prefetch state, memory/cache use, connected devices
    (device, Direct vs TURN path, rate, bytes sent, RTT, current transfer, Disconnect)
    and seeding controls.
  - **Remote device:** link status and the mobile-data setting.
- **Seeding** is off by default. You can seed only the current file, the last *N* releases,
  or recent releases up to a size limit. Cached torrents are shown with per-torrent stats
  and can be removed.
- **GitHub sign-in from the desktop app** opens your system browser. The result comes back
  through a loopback callback (`http://127.0.0.1:<port>/auth/callback`) and the app signs
  itself in.
- **Magnet links** ("Open in torrent client") are handed to the OS from inside the app.
- **Playback handover:** starting playback on one device pauses it on the others, so
  the shared engine only advances once. The device that takes over resumes where the other
  one was, and idle devices show the playing device's position live.
- **Radio Tuner:**
  - Rules: genre groups (match any or all of them), genres to never play, an era (decade
    chips or exact years), words a release title must or must not contain, and switches for
    *liked only* and *not heard yet*. A "not heard yet" station replays once everything has
    been heard.
  - Live preview: the number of matching releases, a random sample you can play right away,
    and the most common genres in the pool, one click to narrow to or exclude.
  - Saved stations (presets) are kept per account. Switch between them from the station chip
    on Now Playing.
- **Shuffle is off by default:** each release plays in order. *Next release* (button or `N`)
  moves on to another release; shuffle can still pick tracks across or within releases.
- **Data saver** on remote devices: *Auto* (on for cellular connections or when the phone's
  data saver is on), *Always* or *Off*. With it on, read-ahead shrinks to about 20 seconds,
  and the next track's start is fetched only near the end of the current one.

## Repository layout

| Path | What lives there |
| :--- | :--- |
| `src/server/` | VDS: Express API, SQLite catalog (`better-sqlite3` on Node, `bun:sqlite` on Bun), GitHub OAuth, WebSocket signaling |
| `src/engine/` | Local BitTorrent engine (WebTorrent), token-protected HTTP bridge, seeding policy, WebRTC master relay (`node-datachannel`) |
| `src/bun/` | Electrobun desktop shell: window lifecycle, tray, loopback auth and native-addon shims |
| `src/client/` | Preact + TypeScript web UI, built by Vite into `public/` |
| `src/shared/` | Types and the Master↔Slave DataChannel protocol shared by every side |
| `tests/` | `bun test` suites, including an end-to-end WebRTC Master↔Slave test |
| `scripts/` | Electrobun build hooks and the release packager |
| `in-browser/` | Console helpers for collecting catalog magnets |

Everything is strict TypeScript, with no runtime-specific syntax (`erasableSyntaxOnly`), so
Node ≥ 22.18 and Bun both run the sources directly.

## Running the VDS (web UI + catalog + auth)

Requirements: Node ≥ 22.18, pnpm 10, Bun ≥ 1.4 (for tests and scripts).

```sh
pnpm install
pnpm build          # builds the web UI into public/
pnpm import         # optional: import in-browser/magnets.json into radio.db
pnpm start          # node src/server/server.ts  (or: pnpm start:bun)
```

Configuration comes from the environment or a `.env` file in the project root:

| Variable | Purpose |
| :--- | :--- |
| `PORT` | HTTP port (default `3000`) |
| `APP_URL` | Public URL of the site, e.g. `https://radio.example.com`. Used for the OAuth callback (`<APP_URL>/auth`). |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth app credentials |
| `SESSION_SECRET` | Secret for signed session tokens (falls back to the GitHub client secret) |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | Cloudflare Realtime TURN key: remote devices behind strict NATs can then connect through a relay |
| `RADIO_DB_PATH` | SQLite file (default `radio.db`) |
| `DESKTOP_RELEASE_URL` | Download link shown in the web demo (default: latest GitHub release) |
| `ENABLE_DEV_LOGIN` | `1` enables the shared "@octocat" demo sign-in. It's on by default only while OAuth isn't configured. |
| `ALLOW_OAUTH_SETUP_UI` | `1` keeps the in-app OAuth credential form available after OAuth is configured |

Behind Cloudflare, keep WebSockets enabled: signaling uses `/api/signal`.

For UI work, run the VDS on `:3000` and start `pnpm dev:web`. Vite serves the UI on `:5173` and
proxies the API, auth and signaling routes.

## Desktop app

```sh
VDS_URL=https://radio.example.com pnpm desktop:build   # Electrobun bundle into artifacts/
pnpm desktop:package                                   # installers & portable archives into releases/
pnpm desktop:dev                                       # development run
```

`VDS_URL` is baked into the build; at runtime `VDS_URL`/`APP_URL` override it.
Engine preferences (seeding) are stored in the app's user-data folder.

Without the desktop shell, `pnpm start:local [VDS_URL]` runs the same engine under Bun (or
`node src/engine/local-server.ts [VDS_URL]` under Node ≥ 22.18). On a headless Linux box, run
`pnpm start:local https://radio.example.com --pair` once, open the printed link on your phone
or laptop to approve it, and future starts reconnect automatically as your account's Master
(`--unpair` or the **Engine** tab revokes it).

Opening the app in a regular browser via *Open in Browser* makes a public site talk to
`127.0.0.1`. Recent Chromium versions may ask you to allow local network access.

### Releases

Pushing a `v*` tag runs `.github/workflows/release.yml`. It typechecks and tests, then
builds on Windows x64, Linux x64, macOS arm64 and macOS x64 (on an Intel runner, which the
native WebRTC addon needs). It packages NSIS + portable zip, `.deb`/`.rpm`/AppImage and
`.dmg`, and publishes a GitHub release with SHA-256 checksums. Set the repository variable
`VDS_URL` to your hosted site.

## Development

```sh
pnpm typecheck      # strict tsc over server, engine, shell, client and tests
pnpm test           # runs each tests/*.test.ts file in its own Bun process
pnpm check          # typecheck + test + web build
```

`.github/workflows/ci.yml` runs the same checks on pushes and pull requests.

- **Test isolation:** `scripts/run-tests.ts` runs each test file in its own Bun process. The
  engine and remote-streaming tests load native N-API addons (`utp-native`, `node-datachannel`)
  whose process-global state cannot be safely reset in-place by `bun test --isolate`.
- **Electrobun SDK types:** `electrobun prepare` projects the SDK into the git-ignored
  `.hutch/devkit`. Until it has run, `tsconfig.json` resolves `electrobun` to
  `types/electrobun.d.ts`, which declares the part of the SDK the shell uses, so
  `pnpm typecheck` works on a fresh checkout. The release workflow prepares the devkit first
  and typechecks the shell against the real SDK.

## Security model

- **Local bridge:** a random per-launch token guards it, and requests from any browser origin
  other than the VDS are refused.
- **GitHub accounts:** identified only by an HMAC-signed session token (HttpOnly cookie or
  `Authorization: Bearer`). Bare ids are accepted only for guest profiles.
- **Signaling:** sockets need a valid signed session, and rooms are keyed by account. Only one
  desktop per account acts as Master; a newer one takes over.
- **Desktop sign-in:** the hand-off is bound to a nonce created by the local engine and carries
  only a one-time, 90-second ticket, which the app exchanges for its session cookie.
- **External links:** the desktop app hands only `http(s)` and `magnet:` links to the OS.
