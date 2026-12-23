# erga

erga connects official Copilot CLI extensions to an authenticated browser/CLI.
[README.md](../README.md) covers installation and usage; this guide records
development conventions. Do not patch Copilot or reintroduce process/tmux/Herdr
discovery; managers launch sessions, while the
official extension remains the conversation integration.

## Commands and validation

Run from the repository root with Node.js >=22.13.

| Command | Purpose |
| --- | --- |
| `npm run check` | Strict server/web types and architecture boundaries |
| `npm run check:structure` | Stable entrypoints, shared UI boundaries and frontend size |
| `npm run build` | Compile server, Solid/Vite assets and terminal renderer |
| `npm run build:test` | Compile backend tests against the built backend |
| `npm test` | Build and run Node unit/service tests |
| `npm run test:browser` | Isolated single-worker Playwright fixtures |
| `npm run dev:web` | Frontend development against the existing API server |
| `node scripts/benchmark-navigation.mjs` | Synthetic cold-index latency and I/O |
| `node scripts/benchmark-session-loading.mjs` | Native per-session latency, CPU, buffer copies and journal I/O |
| `node scripts/benchmark-session-browser.mjs` | Synthetic native daemon → server → Chromium open, switch, scroll and jump |

Use the smallest relevant test set; Node runner flags precede file paths:

```sh
node --test --test-name-pattern="navigation" dist/test/native-ranges.test.js
node --experimental-strip-types --test test/unit/navigation-model.test.mjs
npm run test:browser -- test/browser/message-navigation.spec.mjs
```

Playwright builds and starts fixtures on `127.0.0.1:18789`/`:18790`. Keep one
worker because scenarios share the fixture server. Install Chromium only when
missing (`npx playwright install chromium`); artifacts belong in `test-results/`.
Service/extension tests use temporary homes and fake SDK sessions, not live model
executions. Prefer fixtures over live credentials/sessions for browser automation.
Build before benchmarking. See [the session loading measurements](../docs/session-loading-performance.md)
for workloads, sampling conventions and limitations.

## Architecture

- `extensions/copilot/`: host-loaded JavaScript using `joinSession()`, public
  metadata/activity hints, native controls and durable command claims. SDK comes
  from the Copilot host. Keep `.d.mts` declarations aligned; new installed modules
  belong in `src/sessions/extension.ts`'s `managedFiles`.
- `src/daemon.ts`: exact extension bindings, native history and optional machine
  workspace. `src/server.ts`: authenticated routing, browser sessions and Teams.
  Keep these and `src/cli.ts`, `src/client.ts`, `src/protocol.ts` as stable entrypoints.
  Both services use `src/http/http.ts`; only the server serves the web UI.
- `src/cli/`: command registration, output and OS service management.
- `src/protocol.ts` and `src/protocol/`: Zod-validated cross-runtime contracts,
  inventory annotations and connection schemas; not Node-only implementations.
- `src/shared/`: configuration, version, service/transport utilities and terminal text.
- `src/http/`: authenticated HTTP routing, browser credentials, sync and avatars.
- `src/storage/`: bounded realtime caches, async domain RPC and SQLite ownership.
  `store-worker.ts` exclusively owns production SQLite via `store.ts`; legacy
  journals exist for migration/tests only. Never mirror the full database.
  `storage-maintenance.ts` performs explicitly approved metadata-only compaction.
- `src/history/`: bounded read-only native history, streaming, images, navigation,
  public event projections and history RPC.
- `src/sessions/`: extension installation, command validation, session observation,
  reads, tmux/Herdr launch lifecycle, receipts and native API forks.
- `src/workspace/`: machine file browsing/search, Git, independent terminals,
  workspace RPC and sandboxed file previews.
- `src/teams/`: server-side connector and selected Azure account handling.
- `web/src/app/`: composition, typed state, delivery and layout.
  The global context menu belongs here, not in reusable controls.
  `components/`: shared Solid/Kobalte primitives, inventory rows, pane resizing
  and form styles; `index.ts` only re-exports primitives, never feature components.
  `domain/`: inventory/projections. `features/`: feature-owned pages, lists, dialogs,
  controllers and styles, including session inventory and message navigation.
  `shared/`: non-visual transport, lifecycle, DOM contracts and utilities.
  `styles/`: global tokens, application chrome and layout; shared form rules live
  beside controls in `components/form.css` and load after global styles.
- All tests live in `test/`: `backend/` contains TypeScript backend/service tests,
  `unit/` runs source-level models and `browser/` owns isolated fixtures.
  Backend tests import built modules from `dist/`; `tsconfig.test.json` compiles
  them separately into `dist/test/`. `npm run check` emits backend declarations
  before checking tests, without emitting runtime JavaScript.

Server ESM imports use `.js`; browser imports use `.ts`/`.tsx`. Every frontend file
must remain <=800 lines; split by responsibility, not compressed formatting.
Reuse cross-runtime helpers for input, messages, citations, images and tool details.
Vite bundles browser code; only built entry assets and explicit static resources
belong in the HTTP asset map.

## Data and delivery invariants

- Identify sessions with `sessionKey(machineId, adapter, nativeSessionId)`.
  Commands include an exact generation and UUID idempotency ID. Inventory/filter
  changes never retarget commands, drafts or replies.
- Claim IDs durably before SDK entry. Retain pending payloads only while delivery
  requires them, then keep canonical fingerprints/receipts. `queued`, `accepted`
  and task completion are distinct; never automatically resend uncertain work.
- Keep disk SQLite off service event loops; retain `synchronous=FULL`, bounded
  queues and explicit timeouts. Revalidate targets after durable claims; expired
  claims never dispatch later. Receipt replay is paged and confirmation-paced.
- Immediate is the default, including omitted/`auto` compatibility modes.
  Only explicit `enqueue` means Queue. Slash commands use native advertised
  capabilities, never prompt emulation. Supported human responses use exact
  request fingerprints; permissions are one-shot, not permanent.
- Native history is authoritative. Production stores contain no transcript,
  persistent projections/FTS, tool-detail archive or disk navigation index.
  Preserve bounded streaming, committed-byte cursors, late headers, source lengths
  and redaction metadata. Do not increase whole-record buffers to handle large data.
- Epoch changes reset pagination; never mix sources. Advance to `highWatermark`
  only after `hasMore=false`. Partial navigation totals remain partial.
  Missing files are errors, not empty success. `history_missing` permits Teams'
  first-message bootstrap only with exact SDK message-ID correlation.
- Public SDK/native metadata supplies identity, ancestry, models and activity.
  Child events cannot rename/stop/change root activity. Foreground `assistant.idle`
  does not complete background tasks; task-launch completion is not agent completion.
  Extension detach is not native shutdown. Never expose private reasoning.
- Notify after commit. Browser sockets carry coalesced change flags, not full
  events. Separate historical reading windows, live tails and user indexes.
  Invalidate stale requests on session changes/sign-out; hidden views pause
  rendering/speculation without unnecessarily replacing healthy connections.
- Keep caches weighted/bounded and anchors stable through hydration/prepends.
  Tool capsules pack into physical wrapped rows; messages form full-width boundaries.
  Fetch tool payloads only on explicit opening, and measure composer text off-flow.
- Machine connectivity is independent of session observations; keep zero-session
  machines. Native missing/PID checks concern registered sessions only, not discovery.
  Independent workspace PTYs are not captured Copilot terminals.
- File browsing/search accept any path accessible to the daemon user; workspace
  root is their default/Home directory, not a browsing boundary. Keep explicit
  terminal/session start-directory validation separate. Automatic preview assets
  remain confined to the selected folder; retain OS checks and bounded reads.
- Fork/start receipts prevent repeated processes. tmux/Herdr run outside the
  daemon service group; independent machine PTYs end with the daemon.
  Herdr targets are exact-session-bound (empty means default); create a new tab,
  never dispatch through a focused pane or replace shared Herdr configuration.
  Fork via Copilot's API and resume the returned UUID, preserving the original.
- Teams stays server-side, account/tenant-pinned and exact-session-bound.
  Explicit account selection must not change Azure CLI's default or fall back
  silently. Never send live test prompts/messages without user authorization.

## Trust and UI

`$ERGA_HOME` defaults to `~/.config/erga`; directory/credential modes are `0700`/`0600`.
Copilot and daemon must share custom `ERGA_HOME`/`COPILOT_HOME`. Server and daemon
credentials are distinct; access is single-owner. Browser credentials use opaque
HttpOnly cookies, never URLs or local/session storage. Enforce same-origin cookie
mutations/sockets and TLS remotely. Tool-detail redaction is best effort, not DLP.
Compaction requires explicit approval and preserves metadata, receipts and sign-ins.

Inspect whole-page layout and actual desktop/mobile interactions, not only local
controls. Preserve neutral chrome, semantic dots, local fonts, icon-only navigation,
independent panels/gutters, 8px rectangular radii and 28px tool capsules across
pointer types. Compact navigation stays horizontal. Selection/focus do not change
title weight or shift layout. Queue/model/Usage stay left; circular Stop stays right.
Model/context tips remain anchored outside composer flow, session filters use an
anchored popup with spaced inline chips, and the
message rail centered. Account for message spacing in virtual geometry.

Sanitize Markdown and sandbox file previews; do not load arbitrary remote images.
Local file links open the owning session's Files panel. Keep previews
sandboxed, stream bounded chunks, preserve source bytes and confine relative
assets to the selected directory.
Avatars use the authenticated bounded proxy. Preserve DOM IDs, accessible names,
data attributes, keyboard containment, reading anchors and reduced-motion behavior.

## Deployment

For every formal deployment, increment the package and lockfile version with
`npm run release:version` and publish the reviewed main commit with
`npm run release` and release notes. See [Releases and updates](../docs/guide.md#releases-and-updates).

For erga, publish completed changes to the existing deployment after the relevant
checks pass; do not wait for a separate release request. For frontend-only
changes, publish the built web assets without restarting services.

Build before updating services. Check active Teams delivery and independent
terminals before restarting; do not end them without authorization. Backend
protocol updates must precede new extension installation/reload. Installing copies
files; existing sessions need their own reload. `erga ext status` compares installed
and bundled versions, while session Info reports the loaded version.

Use `erga ext`, `erga session`, `erga conn teams` and explicit `server run`/`daemon run`.
The interactive `connect` client, top-level `list` and `extension` alias are removed.
