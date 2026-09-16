# Agent Bridge (abr)

abr bridges existing GitHub Copilot CLI sessions to an authenticated terminal
client or browser without modifying Copilot. The official extension is the
primary integration; tmux/herdr are compatibility adapters. [README.md](../README.md)
is the operational and detailed browser-behavior specification.

## Build and test commands

Run commands from the repository root. Node.js >=22.13 is required for built-in
`node:sqlite` and the extension's native WebSocket client.

| Command | Purpose |
| --- | --- |
| `npm install` | Install dependencies |
| `npm run build` | Compile `src/**/*.ts`, including service tests, into `dist/` |
| `npm run check` | Strict TypeScript checking without emitting files |
| `npm test` | Build, then run `dist/test/*.test.js` and `test/unit/*.test.mjs` with Node's test runner |
| `npm run test:browser` | Run Playwright against the isolated browser fixture server |
| `npm run build && node scripts/benchmark-events.mjs --events 100000` | Benchmark storage ingestion/query latency; writes to `benchmark-results/` or `$ABR_BENCHMARK_DIR` |

Targeted tests:

```sh
npm run build && node --test dist/test/store.test.js
npm run build && node --test --test-name-pattern="event persistence deduplicates IDs" dist/test/store.test.js
node --test test/unit/ui-model.test.mjs
npm run test:browser -- test/browser/console.spec.mjs
npm run test:browser -- test/browser/console.spec.mjs --grep "one timeline renders sanitized messages"
```

Node runner options precede test paths. Frontend unit tests import browser modules
directly; `npm run check` covers `src/`, not the plain JavaScript browser/extension
implementations.

Playwright builds automatically and starts the real server with synthetic sessions
at `127.0.0.1:18789`, plus a fixture control API at `127.0.0.1:18790`. Keep its
single-worker configuration: tests share the fixture server and reset scenarios
through `test/browser/fixtures.mjs`. If Chromium is missing, run
`npx playwright install chromium`. Failure screenshots/traces go to `test-results/`.
Service/extension tests use temporary homes, ephemeral ports, and fake SDK sessions;
they do not establish live Copilot model behavior.

For a live setup, build, run `node dist/cli.js init`, then
`node dist/cli.js extension install`. Run `node dist/cli.js server` and
`node dist/cli.js daemon` in separate foreground terminals (ports 7789 and 7788).
Extension installation copies files: source edits require reinstalling (with
`--force` to replace a differing installed copy) and reloading the extension in
each existing Copilot session.

Playwright MCP is configured for this project in [mcp.json](mcp.json), using
headless Chromium and an isolated in-memory browser profile. Artifacts go to
`test-results/playwright-mcp/`. Start a new trusted Copilot session to load it;
`/mcp show playwright` displays its status. Prefer the synthetic browser fixture
for automation rather than attaching to live user sessions or credentials.

## High-level architecture

```text
Copilot SDK extension -- local authenticated WS --> daemon
tmux / herdr / process adapters --------------------+
                                                   |
                                      outbound authenticated WS(S)
                                                   |
                                                 server
                                                   |
                             HTTP API + browser WS change notifications
                                                   |
                                        browser / CLI clients
```

- `extensions/copilot/extension.mjs` loads the host-provided SDK with
  `joinSession()`. `runtime.mjs` sends lightweight public activity hints, advertises capabilities,
  dispatches inputs, reconnects, and persists command claims/receipts. It runs
  independently of the compiled TypeScript application.
- `src/daemon.ts` owns local extension bindings and adapter discovery and reads
  Copilot native history on demand. `daemon.sqlite` retains bridge metadata and
  necessary command records, not replicated conversation bodies.
  `src/server.ts` routes commands and on-demand reads to the owning machine and
  maintains `server.sqlite`. Both use `src/http.ts`; only the server serves the
  browser UI. `src/protocol.ts` defines the Zod-validated wire contract and
  `TerminalAdapter` interface.
- `src/store.ts` has lightweight production mode for metadata, command
  fingerprints/receipts and browser sessions. Its legacy journal functionality
  exists for migration/tests, not production event ingestion.
  `src/event-public.ts` controls public projections. The daemon's bounded,
  read-only native reader supplies paged history and details without a disk cache;
  `src/history-source.ts` defines the shared native query and epoch contract.
  `src/storage-maintenance.ts` discards explicitly approved obsolete copies by
  building a metadata-only replacement, not by rewriting Copilot files.
- `web/` is a vanilla ES-module application served directly, without a frontend
  bundler. `app.js` coordinates auth, selection, drafts, and HTTP synchronization;
  `model.js` projects display state; `render.js` owns DOM/Markdown rendering;
  `timeline.js`, `timeline-view.js`, and `timeline-state.js` own paging, bounded
  caches, virtualization, and reading anchors. Connection, document lifecycle,
  composer measurement, and terminal reads have separate controllers.
- `src/client.ts` is the HTTP client used by the CLI. The existing
  `connect <session>` command is a legacy terminal client, not a messaging-platform
  connector. The Web Connect page is intentionally empty.

## Key conventions

- **Cross-runtime modules:** TypeScript uses NodeNext ESM with `.js` relative
  imports. `web/` and `extensions/copilot/` are not emitted by `tsc`. Reuse the
  extension's `input.mjs`, `message-content.mjs`, and `tool-details.mjs` helpers
  across applicable runtimes, and keep their `.d.mts` declarations aligned.
  New browser modules/assets need entries in the explicit asset map in
  `src/http.ts`; new installed extension modules need the `managedFiles` list in
  `src/extension.ts`. The SDK comes from the Copilot host, not a bundled dependency.
- **Identity and targeting:** Use `sessionKey(machineId, adapter, nativeSessionId)`.
  Every command carries a UUID idempotency ID and the exact session ID/generation.
  SDK history follows the stable native session across extension restarts, while
  terminal history stays generation-scoped. Display deduplication may prefer the
  SDK observation of a process, but must never silently change the command target.
  Drafts and input modes belong to the selected session generation.
- **Machine inventory:** Daemon registration, hostname and last contact are
  independent of session observations. Keep zero-session machines visible and
  persisted; session connectivity must not imply daemon connectivity. The browser
  joins primary session counts with the machine registry from the same inventory
  response. Machine-scoped browsing never retargets an active conversation.
- **Delivery is not completion:** Command IDs cannot be reused for different
  work. Preserve canonical fingerprints after settled prompt bodies are discarded;
  retain pending payloads only while delivery requires them. The extension durably claims
  an ID before entering the SDK. `queued` is bridge queueing, `accepted` is backend
  admission, and `delivery_unknown` must not trigger automatic resubmission.
  Activity acknowledgements do not establish native-file durability. Reconnect
  reconciles native history; never replay obsolete abr conversation journals.
- **Capability-driven input:** Ordinary prompts use Immediate; omitted/`auto`
  modes are compatibility aliases, not activity-based queue selection. Only
  explicit `enqueue` requests Queue. Slash commands use `kind: "slash"` and
  advertised capabilities, never LLM prompt emulation. Permissions, shell escapes,
  native file expansion, and attachment input remain in the local Copilot UI.
- **Recorded metadata is authoritative:** User identity, subagent names/ancestry,
  and historical models come from public SDK metadata, not prompts, tool output,
  the OS account, or Web credentials. Child events cannot rename, change activity,
  or shut down the root binding. Task-launch completion is not subagent completion.
  Extension stop/reload emits `bridge.detached`, not native `session.shutdown`.
  Hide internal user envelopes using metadata, not keyword matching; preserve
  public messages and do not expose private reasoning/encrypted fields.
- **Native history is authoritative:** Production server/daemon stores must use
  lightweight mode, without event bodies, persistent projections, FTS or tool
  detail copies. Read existing Copilot files without modifying them; memory
  indexes/caches must be bounded. Stable source epochs distinguish append from
  rewrite/rotation; stale cursors trigger explicit reset, not mixed histories.
  Large native records use bounded streaming, not larger whole-record buffers
  or temporary disk copies. Preserve committed-byte cursors, field-length and
  redaction metadata, and late record headers across streaming paths.
  Missing native files or an offline daemon are unavailable, not empty success.
  Old abr-only history may be discarded only after explicit approval; preserve
  metadata, command identity/receipts and browser sessions through compaction.
- **Notifications and reading state are separate:** Store notifications happen
  after commit; `src/browser-sync.ts` sends bounded/coalesced change flags, not full
  events. Fetch cursor deltas through HTTP. Advance a cursor to `highWatermark`
  only when that page has `hasMore=false`. Keep the historical reading window,
  live tail, and user-message index independent. Session changes/sign-out invalidate
  outstanding requests so late responses cannot replace newer state. Hidden views
  pause rendering/speculative reads while synchronization continues; activation
  restores geometry/anchors without unnecessarily replacing a healthy socket.
- **Bounded browser rendering:** Keep sequence-based identity, weighted caches,
  and reading anchors through hydration and prepends. Tool capsules pack into
  physical wrapped rows; messages are full-width boundaries. Fetch tool details
  only on opening their dialog, not hover. Composer measurement stays off-flow
  rather than temporarily shrinking the live input. `SessionInventory` caches
  sorted views, counts and search text for one registry snapshot; replace it on
  inventory updates and sign-out rather than mutating its session objects.
- **Terminal content is ephemeral:** Discovery does not capture screen contents.
  Reads go through the owning daemon and revalidate the exact binding; cache only
  in bounded memory. Do not reintroduce `terminal.snapshot` recording or replay.
  tmux/herdr input is opt-in (`--terminal-input` / `--allow-input`), with foreground
  process checks before writes. A discovered standalone PID is not controllable.
- **Trust boundaries:** `$ABR_HOME` defaults to `~/.config/abr`; configuration and
  bridge metadata are private (directory `0700`, credential files `0600`). Copilot must
  inherit the same custom `ABR_HOME` as the daemon. Daemon/server credentials are
  separate; the server is single-owner. Browser auth uses opaque HttpOnly cookies,
  never tokens in URLs or local/session storage. Cookie mutations and browser
  sockets enforce same-origin access; remote connections require TLS. Tool detail
  capture is opt-in, bounded, and best-effort redacted, not a DLP boundary.
- **Browser design:** Follow README's Operations console requirements.
  Inspect whole-page layout and main navigation flows before local controls.
  Use actual clicks and viewed desktop/mobile screenshots as the baseline;
  passing local interaction tests does not establish global page correctness.
  Preserve monochrome chrome, restrained tool-only colors,
  local IBM Plex fonts, the edge-to-edge conversation, and keyboard-contained
  dialogs. Focus uses background/text changes instead of outlines. Markdown is
  sanitized locally and cannot load arbitrary remote images; avatars use the
  bounded authenticated same-origin proxy. DOM IDs, accessible names, and data
  attributes also form contracts with the browser controllers and tests.
