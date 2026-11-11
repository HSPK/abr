# abr — Agent Bridge

Access GitHub Copilot CLI sessions from an authenticated browser or command line,
without patching Copilot. The official extension provides session integration;
abr reads native history on demand rather than maintaining another transcript.

## Quick start

Requires Node.js **22.13+** and Copilot CLI with official extensions and
`joinSession()` support.

```sh
npm install
npm run build
node dist/cli.js init
node dist/cli.js ext install
```

Run these in separate terminals:

```sh
node dist/cli.js server run
node dist/cli.js daemon run
```

The browser is at `http://127.0.0.1:7789/`; the local daemon uses port `7788`.
Retrieve the sign-in token privately with `node dist/cli.js token server`.
Reload the extension in existing Copilot sessions, or start a new session.
Use `npm link` after building if you prefer the short `abr` command.

Add `--workspace-root /path/to/projects` to `daemon run` to enable file browsing,
independent terminals and background session creation. The root limits file
browsing; **it is not a shell sandbox**.

### Remote access

```sh
abr server run --host 0.0.0.0 --port 7789 --allow-remote
abr daemon run --server https://bridge.example --token-file /private/server-token
```

Put remote deployments behind a trusted TLS reverse proxy, preserving Host and
Origin. Serve the UI, API and WebSocket from the same origin; see
[`deploy/nginx.conf.example`](deploy/nginx.conf.example). Daemon-to-server remote
connections require HTTPS/WSS. Keep the local daemon and multiplexer sockets private.

### Services and updates

`server run` and `daemon run` are foreground processes. If the named systemd user
units already exist, use:

```sh
abr server status
abr server restart
abr daemon status
abr daemon restart
```

`start`, `stop`, `restart` and `status` manage `abr-server.service` or
`abr-daemon.service`; they do not install units or rewrite their settings.
Runtime flags belong to `run`.

After source updates, build and restart the affected services, then install the
extension bundle and reload it in each existing Copilot session:

```sh
npm run build
abr ext update
abr ext status
```

Update server/daemon before loading an extension that introduces new protocol
capabilities. `ext update` replaces local extension edits with the bundled files;
it does not download a release. Info reports the version actually loaded by each
session, which may differ from the installed version.

**Restart effects:** daemon restart ends its independent machine terminals, not
tmux/Herdr background sessions. Server restart disconnects Teams and requires an
explicit reconnect. Inspect active work before restarting.

## Browser workflows

### Sessions and input

- Sessions are grouped by machine and recorded project path. Project and session
  ordering is stable; filtering never changes the active command target.
- The session menu provides Info, abr-only names/tags, unread marks, Restart,
  Fork and Connect Teams. Names/tags use versioned server annotations and do not
  change Copilot's native title.
- Enter sends; Shift+Enter inserts a newline. Ordinary input uses **Immediate**;
  only the pressed **Queue** toggle requests queueing. IME confirmation does not send.
  Drafts and input modes survive tab refresh under the authenticated tab's scope.
- Paste images or use `+`: up to four source images are resized and re-encoded
  locally before native SDK attachment delivery. Image drafts are memory-only.
- Supported permission requests, questions and forms appear above the composer.
  Responses use native APIs and exact request fingerprints. Permissions allow one
  request only; unsupported interactions, shell escapes and native `@file`
  expansion remain in the local CLI. Re-selecting a dropdown item does not clear it.
- Working marks follow the root assistant, not queued delivery or background
  tasks. `assistant.idle` clears Working while background shells/agents may remain
  active; a new root turn restores it. Child events cannot change root activity.

Type `/` for the session's advertised commands. Supported native commands include
`/compact`, `/every` (`/loop`), `/after`, `/usage`, `/env`, `/session` and `/list-dirs`,
depending on the host. Slash commands are never emulated as prompts. Use the model
selector instead of `/model`, and Usage instead of `/context`.

### New, restart and fork

**New session** starts Copilot in a separate **tmux** (default) or **Herdr**
background process. New processes use `--yolo`; existing processes are unchanged.
tmux defaults to an isolated socket, so ordinary `tmux ls` will not list it.
Use the displayed attach command, or configure a shared socket/session in Machine
Settings. A missing shared target is created; an existing one gets a detached
window without changing focus. Herdr uses a private per-launch configuration.

The dialog waits for the exact native UUID to register through the extension
before selecting it. Closing the dialog does not stop the process. Durable launch
claims prevent duplicate/uncertain launches from being automatically repeated.
Service-managed launches require systemd 254+ for independent user units.

**Restart session** invokes Copilot's native restart and restores its history;
other sessions in that CLI process may also restart. **Fork session** uses native
`sessions.fork`, then resumes the returned UUID in a separate background process.
The source stays open, drafts are not copied, and project files remain shared:
forking does not create a git worktree.

### History, tools and navigation

The timeline shows public messages and compact tool/subagent capsules. Click a
capsule for metadata; **Arguments & Output** loads payloads only when opened.
Enable detailed reads explicitly:

```sh
abr ext details on
abr ext details off
```

Fields have Find, Save and Copy controls. Native tool details are bounded to
16,384 characters per field and best-effort redacted, **not a DLP boundary**.
Missing or truncated content remains explicit. `task_complete` summaries render
as ordinary assistant replies; failed calls retain diagnostics.

The right-hand message bar provides recorded times, exact jumps, search and
paging without loading every message body. It shows loading/indexing until totals
are known, reuses loaded ranges, and preserves the reading anchor during prepends,
hydration and live updates. Hidden views pause rendering/speculative reads.

**Usage → Context window arrow** replaces the Usage popover's contents with the
context breakdown; Back restores the summary. Quota and latest-call counters are
separate snapshots, not inferred totals. The `…` sidebar offers TODO, Scheduled
tasks, Tasks, Agents, MCP, LSP, Memory and Skills. Inspection is read-only and
capability-driven: it never starts MCP/LSP servers or activates skills. Memory
explicitly reports that the public SDK cannot list entries.

### Machines

Machine connectivity is independent of session connectivity; zero-session
machines stay visible. With workspace access enabled, the file explorer provides
a lazy tree, root navigation, bounded read-only previews and optional `rg` search.
HTML/Markdown previews are sandboxed; scripts and arbitrary remote assets are blocked.

Machine terminals use xterm.js/node-pty and run as the daemon's OS user. They are
new shells, not captured Copilot terminals. Closing a terminal ends it; otherwise
it survives browser refresh/sign-out until the daemon stops. Input is sequenced
and never replayed after uncertain delivery. Up to eight terminals are allowed per
daemon; terminal streams and screens are not written to abr databases.

### UI contracts

Keep neutral chrome, local IBM Plex fonts, an icon-only navigation rail, independent
panels/gutters and 8px rectangular controls. Compact navigation is horizontal.
Messages are full-width boundaries; tool capsules retain 28px geometry on desktop
and touch devices. Queue/model/Usage remain left, with circular Stop on the right.
Model/Usage tips stay anchored outside composer flow; filters remain inline.

Focus, resizing, virtual-row anchors and reduced-motion behavior must remain
usable on desktop and phones. Markdown is sanitized, citations use recorded source
maps, and avatars use a bounded same-origin proxy. Only public SDK metadata can
supply users, subagent ancestry and historical models; private reasoning is never
used to fill missing text. DOM IDs, accessible names and data attributes are tested
contracts, not incidental markup.

## Teams

The Agency shared bot is a **1:1 chat** integration, not group/channel routing.
In a session's **Connect Teams** dialog:

1. Download/install the bot package and send it a first DM in Teams.
2. Run `az login` on the **abr server host**, then select the matching work account.
3. Connect the session. The server must reach the shared service over CorpNet/VPN.

Non-current Azure accounts are selectable. Current marks Azure CLI's default;
abr does not change it. Accounts are grouped by user and tenant, with subscriptions
kept server-side. Token acquisition/renewal stays pinned to the selection, and a
removed or changed account never silently falls back to Current.

One session is connected at a time. Switching targets drains old mailbox messages;
browser closure/sign-out does not stop forwarding. Restarting the server or losing
the target binding requires reconnection. Only public final replies matched to the
SDK message ID are returned; a later root input closes the older reply window.
Permissions remain in abr/local Copilot. Unknown deliveries are never retried.

A new session may create `events.jsonl` only after its first message. Teams can
submit that first prompt, wait for the journal and then match its exact native ID;
missing history is not treated as an empty successful read.

```sh
abr conn teams check
abr conn teams send "Build finished"
```

`check` is read-only and sends no test message. `send` sends literal text to the
connected chat without invoking Copilot. Both support `--json`, `--server` and
`--token-file`, but not `--local`. Sends retain fingerprints/receipts, not message
archives, and non-sent outcomes exit with status 1. Other connectors are not implemented.

## CLI reference

| Command | Purpose |
| --- | --- |
| `abr init` | Initialize private configuration |
| `abr ext install/update/status/remove` | Manage the bundled extension |
| `abr ext install --project` | Install a project-scoped extension |
| `abr ext details [on/off]` | Inspect/change tool-detail access |
| `abr server run` | Run the authenticated API and browser UI |
| `abr daemon run [--offline]` | Run the local extension bridge |
| `abr server start/stop/restart/status` | Manage its existing systemd user unit |
| `abr daemon start/stop/restart/status` | Manage its existing systemd user unit |
| `abr session list/info/send/interrupt` | Inspect/control exact session bindings |
| `abr conn teams check/send` | Check the connector or send literal bot text |
| `abr web [--open]` | Print/open the UI URL without credentials |
| `abr token server` | Explicitly reveal the server token |
| `abr storage compact --drop-history` | Remove approved obsolete abr history copies |

Session commands accept an exact ID, native ID or unambiguous ID substring, plus
`--json`, `--server`, `--local` and `--token-file` where applicable. Groups require
subcommands; use `--help` for details. The old `extension` alias, top-level `list`
and interactive `connect` client are removed.

## Storage, protocol and trust

```text
Copilot extension ── authenticated local WS ── daemon
Copilot native files ── bounded read-only query ──┘
                                                   │ outbound WS(S)
                                                 server
                                                   │ HTTP API + WS notifications
                                              browser / CLI
```

Only extension-registered sessions appear or accept input. tmux/Herdr are launch
managers, not discovery or transcript sources. Production SQLite stores retain
machine/session metadata, browser sign-ins, pending command payloads and settled
fingerprints/receipts—not conversation bodies, FTS, tool-detail copies or disk indexes.
Native source files are not edited by abr; forks are created through Copilot's API.

Commands carry a UUID idempotency ID and exact session/generation. `queued` means
bridge queueing, `accepted` means backend admission, and neither means task completion.
`delivery_unknown` must not trigger resubmission. Activity hints do not prove native
file durability. Reconnect reconciles native history, never an old abr transcript.

History uses `$COPILOT_HOME/session-state/<UUID>/events.jsonl` (`~/.copilot` by default).
Carry `historyEpoch` through pagination, search and detail reads; `history_changed`
requires resetting cursors. Advance to `highWatermark` only when `hasMore=false`.
`scanBefore` can advance across invisible records; `complete:false` navigation
responses are progress, not complete totals. Unavailable files/daemons remain errors;
`history_missing` identifies an absent journal inside an existing valid directory.

Large records stream with a 256 KiB small-record buffer and bounded fields, including
late headers, truncation lengths and redaction metadata. Public text is capped at
65,536 characters and responses at 640 KiB. Memory-only indexes/caches are bounded.
Navigation scans sequentially in complete-record batches, caches recent previews,
and can bundle the last list page with `user-overview?includeWindow=true`.
Epoch/identity checks and record digests protect rereads; changes outside bounded
integrity guards may be detected only when that region is revisited.

Configuration lives in `$ABR_HOME` (default `~/.config/abr`): directory `0700`,
credentials `0600`, separate server/daemon tokens. Copilot must inherit the same
custom `ABR_HOME` as the daemon. This is a **single-owner** service: a server token
grants access to all registered sessions. Never expose tokens in URLs or browser storage.

Browser sign-in uses an opaque HttpOnly, SameSite=Strict cookie, Secure over HTTPS,
with a default 30-day lifetime. Cookie mutations and browser sockets require the
same origin. Sign-out revokes that browser session and clears private tab state.
Text drafts/presentation preferences may use scoped sessionStorage; credentials,
image drafts, conversation bodies and tool payloads do not. Local configuration is
permission-protected, not encrypted at rest.

To remove obsolete history from older abr databases, stop both services before
`abr storage compact --drop-history`. This permanently discards abr-only history
while preserving metadata, command identity/receipts and browser sessions.
Compaction requires exclusive database access and never changes Copilot's files.

## Development

The frontend is strict TypeScript + SolidJS + Vite + Kobalte, not shadcn/React.
Server imports use NodeNext `.js`; browser imports use explicit `.ts`/`.tsx`.
Frontend files must stay within 800 lines. Shared extension helpers remain
host-loaded JavaScript with matching `.d.mts` declarations.

| Command | Purpose |
| --- | --- |
| `npm run check` | Server/frontend types and frontend structure |
| `npm run build` | Server, web assets and isolated terminal renderer |
| `npm test` | Build and run Node unit/service tests |
| `npm run test:browser` | Single-worker isolated Playwright fixtures |
| `npm run dev:web` | Frontend development; `ABR_DEV_SERVER` selects the backend |
| `node scripts/benchmark-navigation.mjs` | Synthetic cold-index timing/I/O; `ABR_NAV_RECORDS` sets size |

Focused examples:

```sh
node --test dist/test/native-ranges.test.js
node --experimental-strip-types --test test/unit/navigation-model.test.mjs
npm run test:browser -- test/browser/message-navigation.spec.mjs
```

Playwright uses fixture ports `18789`/`18790`; install missing Chromium with
`npx playwright install chromium`. Artifacts go to ignored `test-results/`.
Fixtures are not live model executions. Validate whole-page desktop/mobile
screenshots as well as local interactions; benchmark timing depends on host load
and filesystem cache.

See [contributor conventions](.github/copilot-instructions.md) for architecture and
invariants. Vendored assets retain their licenses in `web/assets/`; terminal transport
follows [WeTTY](https://github.com/butlerx/wetty) and
[xterm.js flow control](https://xtermjs.org/docs/guides/flowcontrol/) principles.
