<div align="center">
  <img src="web/assets/abr-app-192.png" width="64" height="64" alt="abr logo" />
  <h1>abr — Agent Bridge</h1>
  <p><strong>Mission control for GitHub Copilot CLI across all your machines.</strong></p>
  <p>
    Non-invasive web console, multi-session boards, mobile PWA, Teams bridge, and scriptable CLI —
    powered by the official Copilot extension, never terminal scraping.
  </p>
  <p>
    <a href="#highlights">Highlights</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#cli-reference">CLI</a> ·
    <a href="docs/cli-api-coverage.md">API Coverage</a> ·
    <a href="#development">Development</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.13" />
    <img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/UI-SolidJS_%2B_Vite-2C4F7C?logo=solid&logoColor=white" alt="SolidJS + Vite" />
    <img src="https://img.shields.io/badge/Copilot-Official_Extension-171717?logo=github&logoColor=white" alt="Official Copilot Extension" />
  </p>
</div>

---

Running Copilot CLI across laptops, dev servers, and remote boxes quickly turns into terminal-tab chaos. **abr** brings every live session into one fast workspace and CLI—keeping Copilot's native history on disk as the single source of truth, without modifying Copilot.

## Highlights

| Capability | What you get |
| --- | --- |
| **Zero-patch native bridge** | Joins sessions through Copilot's official extension API and reads native history directly—no transcript mirroring or PTY hacks. |
| **Multi-machine control plane** | Run one lightweight daemon per machine and connect them to a single server to manage local and remote hosts together. |
| **Multi-session Boards** | Watch and message multiple agents side-by-side on customizable tabs (Projects, Machines, Status, Starred, Custom) with inline approvals. |
| **Rich conversation UI** | Virtualized timelines, on-demand tool inspection, LaTeX/KaTeX math copy, image prompts, inline edit/rewind, and live model/context switching. |
| **Background launch & native fork** | Create, natively fork, resume, restart, and close background sessions via **tmux** or **Herdr**—event-driven, with no startup polling. |
| **Remote files & terminals** | Browse, search, preview, and download files across machines, plus open independent web terminals on an isolated file origin (`:7790`). |
| **Durable, no-resend delivery** | Exact session-generation + UUID claims before Copilot execution. Uncertain deliveries verify read-only and never silently resend. |
| **CLI parity & Teams bridge** | Scriptable `--json` CLI for sessions, history, launches, files, and terminals, plus a crash-resilient server-side Microsoft Teams connector. |

## Quick Start

**Requirements:** **Node.js 22.13+**, and Copilot CLI with official extension support on each session host (a server-only host does not need Copilot).

### 1. Build and initialize

```sh
git clone https://github.com/HSPK/abr.git
cd abr
npm install
npm run build
npm link
abr init
```

> Without `npm link`, invoke `node dist/cli.js` in place of `abr`.

### 2. Install the Copilot extension

On each machine running Copilot CLI:

```sh
abr ext install
abr ext status
```

Start a new Copilot session—or reload extensions in existing sessions. Pass `--project` for project-scoped installation.

### 3. Start the server and daemon

```sh
# Terminal 1 — Control-plane server (:7789, isolated file origin :7790)
abr server run

# Terminal 2 — Local machine daemon (:7788)
# Add --workspace-root to enable file browsing, web terminals, and background launches
abr daemon run --workspace-root ~/projects
```

### 4. Sign in

Print your server token and open `http://127.0.0.1:7789/`:

```sh
abr token server
abr web --open
```

## Architecture

```text
┌─────────────────────────────┐      WebSocket (local)       ┌──────────────────┐
│  Copilot CLI                │ ───────────────────────────▶ │  abr daemon      │
│  + official abr extension   │                              │  (:7788)         │
│  (native history on disk)   │ ◀── durable claims / RPC ─── │  files · PTYs    │
└─────────────────────────────┘                              └────────┬─────────┘
                                                                      │ HTTPS / WS
                                                                      ▼
┌─────────────────────────────┐   HttpOnly cookie / Bearer   ┌──────────────────┐
│  Browser · PWA · Mobile     │ ◀──────────────────────────▶ │  abr server      │
│  abr CLI · Microsoft Teams  │                              │  (:7789 / :7790) │
└─────────────────────────────┘                              └──────────────────┘
```

- **Authoritative native history** — SQLite stores only bounded metadata, favorites, annotations, and command receipts in an off-loop WAL worker.
- **Exact-target safety** — Every command binds to `machineId + adapter + nativeSessionId + generation`; inventory updates never retarget prompts or permissions.
- **Single-owner security** — Separate server/daemon tokens (`0700`/`0600`), opaque `HttpOnly` cookies, same-origin checks, sanitized Markdown, and an isolated file port.

## Multi-Machine & Remote Setup

One `abr server` can coordinate daemons across any number of machines.

**On the server host** (place behind TLS such as [`deploy/nginx.conf.example`](deploy/nginx.conf.example) for remote browsers, CLI clients, and file port `7790`):

```sh
abr server run --host 0.0.0.0 --port 7789 --allow-remote
```

**On each remote Copilot machine**, save the server's token (`abr token server` on the server host) into a `0600` file and connect:

```sh
chmod 600 ~/.config/abr/server.token
abr daemon run --server https://abr.example.com --token-file ~/.config/abr/server.token
```

> Tokens travel in `Authorization: Bearer`, never in URLs. Explicit `http://` daemon upstreams also work on trusted private networks, though HTTPS is recommended.

## CLI Reference

All resource commands support `--json`, `--server <url>`, `--token-file <path>`, and `--local` (Teams is server-only). Session targets resolve by native ID or unique full-ID match; ambiguous targets fail safely without dispatching.

<details open>
<summary><strong>Sessions, messaging &amp; inspection</strong></summary>

```sh
abr session list
abr session info <session>
abr session send <session> "Summarize the failing tests"
abr session send <session> "/model <model-id> --context long_context"
abr session history <session> --tail --limit 50
abr session search <session> "deployment"
abr session inspect <session> models
abr session requests <session> --json
abr session respond <session> <request-id> --fingerprint <hash> --response '{"action":"allow_once"}'
abr session annotations <session> --revision 0 --name Research --tags work,review --notify on
abr session receipt <command-uuid> --json
```

</details>

<details>
<summary><strong>Background launches &amp; native forks (tmux / Herdr)</strong></summary>

```sh
abr session launch capabilities <machine>
abr session create <machine> --cwd /path/to/project --json
abr session fork <session> --launcher tmux

# Configure default launcher & tmux layout per machine
abr session launch settings <machine>
abr session launch settings <machine> --revision 0 --default-launcher herdr \
  --tmux-mode shared --tmux-socket work --tmux-session agents

# Launch into a Herdr session / Space / tab
abr session launch herdr-sessions <machine>
abr session launch herdr-workspaces <machine> --herdr-session ""
abr session create <machine> --launcher herdr --herdr-session "" \
  --herdr-new-space Research --herdr-tab Agent
```

</details>

<details>
<summary><strong>Machine files, search &amp; independent terminals</strong></summary>

```sh
abr machine list
abr machine workspace info <machine>
abr machine file list <machine> --path /path/to/project
abr machine file read <machine> /path/to/project/README.md
abr machine file search <machine> "TODO" --path /path/to/project
abr machine file download <machine> /path/to/report.pdf --output ./report.pdf
abr machine terminal open <machine> --cwd /path/to/project
abr machine terminal list <machine>
abr machine terminal close <machine> <terminal-uuid>
```

</details>

<details>
<summary><strong>Extension rollouts, Teams &amp; service control</strong></summary>

```sh
# Update extension files on each machine, then reload idle sessions in place
abr ext update
abr session extension reload --all --machine <machine>

# Server-side Microsoft Teams connector
abr conn teams accounts
abr conn teams connect <session> --account <account-id>
abr conn teams status --account <account-id>
abr conn teams disconnect --account <account-id>

# Manage existing systemd user units (status / start / stop / restart)
abr server restart
abr daemon status
```

</details>

See [`docs/cli-api-coverage.md`](docs/cli-api-coverage.md) for the complete API/CLI capability matrix and batch extension reload details.

## Operations & Configuration

Config and credentials live in `$ABR_HOME` (`~/.config/abr`, mode `0700`/`0600`). Copilot and its daemon must share any custom `ABR_HOME` or `COPILOT_HOME`.

<details>
<summary><strong>Additional browser login token file</strong></summary>

To allow browser sign-in with an existing private token file (in addition to the default server token):

```sh
abr server run --login-token-file /path/to/token
```

Or persist `"loginTokenFile": "/path/to/token"` inside the `server` block of `$ABR_HOME/config.json`.

- File must be owned by the service user, mode `0600`, <=4096 bytes, containing one 32–1024 char ASCII token.
- Enter the file's **contents** (not path) in the browser. It only exchanges for an `HttpOnly` browser cookie and never grants CLI/API bearer or daemon access.
- Read at server startup; missing or invalid configured files fail fast rather than silently disabling auth.

</details>

<details>
<summary><strong>Dedicated disk for SQLite databases &amp; compaction</strong></summary>

Move SQLite metadata off the config volume while keeping credentials in `ABR_HOME`:

```sh
# Stop server and daemon first, then migrate safely (originals are preserved)
abr storage migrate /datadisk/services/abr

# Compact metadata databases (explicit, read-safe; never touches Copilot files)
abr storage compact
```

This writes `$ABR_HOME/storage.json` (`{ "version": 1, "directory": "/datadisk/services/abr" }`). You can also override with `ABR_STORAGE_HOME`. Always check active Teams connections and open web terminals before stopping services.

</details>

<details>
<summary><strong>Delivery, recovery &amp; UI behavior notes</strong></summary>

- **No silent resends:** `queued`, `accepted`, and task completion are distinct states. Unconfirmed commands trigger read-only receipt checks—never automatic retries.
- **Read-only history recovery:** Opening, refreshing, or reconnecting a session rereads Copilot's native history automatically with bounded backoff and strict generation/epoch checks.
- **Close & rewind safety:** Closing a session sends `SIGTERM` to its verified parent CLI process (preserving saved history, process-wide). Editing or rewinding a message requires an idle session and never rolls back workspace files.
- **Touch & desktop ergonomics:** Right-click a message on desktop or double-tap its text on touch screens for actions (long-press keeps native text selection).

</details>

## Development

TypeScript backend, SolidJS / Vite / Kobalte frontend, and a host-loaded JavaScript extension.

| Command | Purpose |
| --- | --- |
| `npm run check` | Strict server/test/web type-checking and architecture boundaries |
| `npm run check:structure` | Verify stable entrypoints, shared UI boundaries, and `<=800`-line frontend files |
| `npm run build` | Build server, Solid/Vite web bundle, terminal renderer, and PWA worker |
| `npm run build:test` | Compile `test/backend/` into `dist/test/` |
| `npm test` | Full build + Node backend and unit test suites |
| `npm run test:browser` | Isolated single-worker Playwright fixtures (`:18789`/`:18790`) |
| `npm run dev:web` | Vite frontend dev server (set `ABR_DEV_SERVER` to target an existing API server) |

### Project Structure

```text
abr/
├── extensions/copilot/   # Official host-loaded Copilot CLI extension
├── src/
│   ├── cli.ts, client.ts, daemon.ts, server.ts, protocol.ts   # Stable entrypoints
│   ├── cli/              # CLI commands, formatting, service helpers
│   ├── protocol/         # Cross-runtime Zod contracts
│   ├── http/             # Auth cookies, routes, WebSocket sync, avatars
│   ├── storage/          # WAL SQLite worker, bounded caches, maintenance
│   ├── history/          # Streaming native history, navigation, images, RPC
│   ├── sessions/         # Extension install, commands, tmux/Herdr launch & fork
│   ├── workspace/        # Remote files, search, Git, PTYs, isolated file origin
│   ├── teams/            # Server-side Microsoft Teams connector
│   └── shared/           # Config, transport, version utilities
├── web/src/
│   ├── app/              # App shell, state, delivery, global context menu
│   ├── components/       # Feature-independent UI primitives & shared form CSS
│   ├── domain/           # Inventory & timeline projections
│   ├── features/         # Boards, sessions, timeline, composer, machines, notifications, settings
│   └── shared/           # Non-visual transport, lifecycle, DOM utilities
└── test/
    ├── backend/          # Compiled TypeScript service/integration tests (→ dist/test/)
    ├── unit/             # Source-level model & architecture unit tests
    └── browser/          # Playwright end-to-end fixture suites
```

After code changes, rebuild and restart affected services. Extension updates require `abr ext update` and a session reload (`abr session extension reload --all` for idle sessions).

See [`.github/copilot-instructions.md`](.github/copilot-instructions.md) for contributor conventions and invariants. Third-party asset licenses are in `web/assets/`.
