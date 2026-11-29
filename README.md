# abr — Agent Bridge

Access GitHub Copilot CLI sessions from a browser or command line, without
modifying Copilot. Browse native conversation history, send messages, manage
multiple machines, and optionally use file browsing and terminals.

```text
Copilot CLI + abr extension -> local daemon -> server -> browser / CLI
```

Run one daemon on each Copilot machine; multiple daemons can share one server.
Sessions are integrated through the official extension, not terminal scraping.

## Installation

Requires **Node.js 22.13+**. Session hosts also need Copilot CLI with official
extension support; a server-only host does not need Copilot.

```sh
git clone https://github.com/HSPK/abr.git
cd abr
npm install
npm run build
npm link
abr init
```

Without `npm link`, replace `abr` below with `node dist/cli.js`.
Configuration is stored in `~/.config/abr` by default; set `ABR_HOME` to override it.
To place only SQLite databases on a different disk, create a private
`$ABR_HOME/storage.json` (default `~/.config/abr/storage.json`):

```json
{ "version": 1, "directory": "/datadisk/services/abr" }
```

Use directory mode `0700` and file mode `0600`. To safely migrate existing
databases, stop both services and run `abr storage migrate /datadisk/services/abr`;
this preserves the originals, verifies the copies and writes `storage.json`.
Restart both services afterward. `ABR_STORAGE_HOME` can override
this location with an absolute directory. Server, daemon and `storage compact`
use the same setting; credentials, Teams state and extension settings stay in
`ABR_HOME`. Changing the setting does not migrate existing databases: stop both
services, preserve a consistent SQLite backup including committed WAL data,
install it at the new location, and then restart. Check Teams delivery and
independent terminals before stopping services. Keep an additional durable backup
when the selected disk is local/ephemeral.

Receipt queries use a bounded read-only WAL worker independently of the durable
writer. Timestamp-only session observations are persisted at most once a minute;
meaningful state changes still commit promptly. If confirmation is delayed, the
browser keeps the submitted message and checks its existing receipt automatically.
It never resends uncertain commands or treats receipt admission as task completion.

## Install the extension

On each machine running Copilot:

```sh
abr ext install
abr ext status
```

Reload the extension in existing Copilot sessions, or start a new session.
Use `abr ext install --project` for project-scoped installation.
Copilot and its daemon must use the same `ABR_HOME` and `COPILOT_HOME` (if customized).
The Copilot home directory can be a symbolic link.

## Start the server

```sh
abr server run
```

Open `http://127.0.0.1:7789/` and sign in with the server token:

```sh
abr token server
```

Keep tokens private. The server is single-owner and grants access to its connected
machines and sessions.

To also sign in to the browser with an existing private token file:

```sh
abr server run --login-token-file /datadisk/services/token
```

For service restarts, set `"loginTokenFile": "/datadisk/services/token"` inside
the existing `server` object in `$ABR_HOME/config.json`. Keep its other fields,
especially `server.token` and the separate daemon token, unchanged. The command-line
option overrides this setting. The file must be owned by the service user, have
private permissions (`0600`), and contain one 32–1024 character ASCII bearer token
(letters, digits, `-._~+/` and optional trailing `=` padding). A trailing newline
is accepted; the file must not exceed 4096 bytes.

Enter the file's **contents**, not its path, in the browser's token field. This
additional token only exchanges for the existing HttpOnly browser cookie; it
does not authorize CLI/API bearer requests or daemon connections. The original
server token continues to work. Files are read at server startup, not per request.
Restart the server after changing the file or configuration. Changing/removing
the additional token invalidates its browser sessions without invalidating
original-token sessions; rotating the original server token invalidates both.
Missing, unreadable or invalid configured files prevent startup rather than
silently disabling the additional login.

## Start the daemon

In another terminal on the Copilot machine:

```sh
abr daemon run
```

The daemon listens locally on port `7788` and connects to the configured server
(`http://127.0.0.1:7789` by default).

To enable file browsing, independent terminals and background session creation:

```sh
abr daemon run --workspace-root /path/to/projects
```

The workspace is the default browsing/start directory, not a sandbox; file access
follows OS permissions. New background sessions default to tmux and `--yolo`.
Choose **Herdr** in New/Fork session to select the default or an existing session,
or create a named session; select or create a Space, and name the new tab. Existing session configuration and
focus are preserved.
New/Fork/Resume opens the session as soon as its extension registers, driven by
live inventory updates rather than polling. Model and account details load after
registration. Startup checks only the selected launcher; saved launch receipts
are returned without repeating capability probes or starting another process.

## Connect to a different server

Pass the destination URL and **that server's token**, obtained with `abr token
server` on the server host. Save the token in a private file on the daemon host:

```sh
chmod 600 /private/server-a.token
abr daemon run --server https://abr-a.example.com --token-file /private/server-a.token
```

Daemons also support an explicit HTTP address with the same server token:

```sh
abr daemon run --server http://192.0.2.10:7789 --token-file /private/server-a.token
```

The daemon sends the token in the `Authorization: Bearer` header, never in the
URL. HTTP/WS does not encrypt the token or traffic; use HTTPS for encrypted
connections. Update the daemon as well as the server when upgrading from a
version that rejected remote HTTP addresses.

One daemon connects to one server at a time. Stop it before switching destinations:

```sh
abr daemon run --server https://abr-b.example.com --token-file /private/server-b.token
```

These flags apply to the current run. Keep the local daemon private. Remote
browser and other CLI client connections still require HTTPS/WSS; use
[the Nginx example](deploy/nginx.conf.example) for a TLS reverse proxy.
To accept connections on the server's network interfaces:

```sh
abr server run --host 0.0.0.0 --port 7789 --allow-remote
```

## Everyday use

- Messages render inline and display math (`$...$`, `$$...$$`, `\(...\)` and
  `\[...\]`), including standalone `[ ... ]` lines containing LaTeX commands.
  Right-click a formula, or tap the formula/copy icon on mobile, to copy **LaTeX**,
  **Markdown**, **HTML** or **MathML**. HTML exports embed MathML without external
  stylesheets. Code stays literal, and **Copy message** retains the original text.
- Sent images load from native history independently. Larger native images,
  including edited images that grew after upload, are read in bounded chunks
  (up to 16 MiB per image) without changing the original bytes. Refreshing or
  reloading an image only reads history; it never resends the prompt.
- Select a session in the browser to read history and send messages. Enter sends;
  Shift+Enter adds a newline. Stars, search and filters organize the session list.
  Right-click a message on desktop, or double-tap its text on touch screens, to
  open message actions. Long-press keeps native text selection; links and buttons
  retain their own actions. Tab bars do not show context menus.
  Disconnected registrations whose native session directory is confirmed missing
  are hidden from the browser list and `abr session list`, including stale entries
  from shared runtimes. This only filters lists: stored metadata and exact-ID
  `abr session info` lookups remain intact. Unreadable or unknown directory status
  does not trigger this rule.
  Timeline scroll updates and composer measurements are batched per animation
  frame. Message lists and the message index stop at their boundaries without
  overscroll bounce or scroll chaining, while preserving normal touch scrolling.
  History pages already known to be pending load without the live-change
  debounce; weighted caches remain bounded and preserve the reading anchor.
  Searching and selecting sessions reuse unchanged inventory-wide views instead
  of rebuilding boards, notifications and machine filters on every interaction.
  Fresh inventory updates remain atomic, including aliases, stars and generations.
  Local file links open the original file in a new tab through port **7790**
  (`server run --file-port` to change it). Relative paths use the session's working
  directory; files stream without a file-size cap or HTML modification.
  When using HTTPS, also put the file port behind a TLS reverse proxy.
  Model selection loads the session's current catalog; use **Refresh models** to
  retry or fetch changes. Search filters model names and IDs without changing
  your selection; Enter selects a sole match and Arrow Down moves into the list.
  Only the model list scrolls; Effort stays fully visible. Existing sessions need
  the updated abr extension loaded.
  **Context length** uses compact option buttons such as **Auto**, **256K** and
  **1M**, populated from the model's advertised default and long-context tiers.
  Both native snake-case catalogs and SDK-normalized catalogs are supported.
  Select a capacity and **Apply** on the same row;
  the composer and Usage show the runtime-reported active window, not a guessed
  model maximum. Capacities include the output budget without exceeding the
  reported model maximum. Hover a button for the exact token count; when complete
  tier limits are missing, buttons use **Default / Long** rather than invented
  numbers. **Auto** leaves the tier to the runtime; arbitrary capacities outside
  the model's advertised tiers are not offered.
  Reducing context may require confirmation in the local Copilot
  terminal; abr never approves compaction or retries the change automatically.
  CLI users can use `abr session send <session> "/model <model-id> --context long_context"`
  (or `--context default`; optional `--reasoning <level>` goes before `--context`).
  To pick up installed extension updates in multiple sessions, use
  `abr session extension reload --all` or select explicit session IDs. Only idle
  sessions advertising `/extensions reload` are eligible. This reloads **all
  extensions in each selected session**, not the Copilot process, and sends no
  prompt. Old abr extensions need a one-time native reload to gain this control.
  Update extension files on each machine first; the reload command does not copy
  files between machines.
- **Close session** confirms the target and warns that all sessions in its CLI
  process will close. After confirmation, the dialog dismisses immediately and
  a target-named notification tracks the request without blocking other sessions.
  The extension sends SIGTERM to its still-bound parent CLI
  process for normal shutdown, preserving saved history. It does not enqueue
  `/exit`, send a prompt, or use SIGKILL. CLI `session send <id> "/exit --all-sessions"` has the same
  process-wide scope. **Restart session** uses the native
  CLI command queue; admission alone does not confirm execution. Errors name the
  target even when another conversation is selected. Uncertain requests are never
  resent. Update/reload the extension to pick up lifecycle-control fixes.
  Close is disabled without a verified local session and supported parent-process
  binding (Windows is unsupported). Receipt acceptance confirms the exit request,
  not process termination.
  Bare `/exit` from an older browser is rejected; refresh abr for the process-wide
  confirmation instead of silently expanding the operation's scope.
- For a sent user message, use its menu's **Edit message** or
  **Rewind from here**. Edit opens an inline editor at the original message;
  **Save and send** rewinds that message and later turns, then sends the edited
  text once, only after native rewind is confirmed. Cancel or Escape changes
  nothing. Your composer draft stays separate. Rewind executes directly, without
  a confirmation dialog, and sends no prompt. Neither action rolls back project
  files. Both require an idle session with no queued work. Uncertain outcomes
  only offer receipt checks, never automatic retries; a failed follow-up send
  keeps the edited text available to copy. Update/reload the session's extension
  to enable these native controls.
- **Boards** places independent session panels on the background canvas. Search
  and controls sit at the left, with board tabs directly after the search field.
  The default **Projects** tab groups panels by project. **New board tab** adds
  Projects, Machines, Status, Starred or Custom views (up to 16); **Tab actions**
  renames or removes a view without closing sessions. The default tab cannot be
  removed. Each tab saves its own search, filters, order, sizes and collapsed
  groups; inactive tabs release their readers and subscriptions. Existing saved
  settings migrate to Projects, or a separate Saved view for non-project layouts.
  The canvas uses an adaptive reading grid: small project groups share a row,
  while larger groups and manually widened panels reserve more columns. Default
  panels fill their column rather than leaving a narrow fixed-width chat in a
  wide viewport. Messages and pending requests never resize or reorder panels.
  **Board options** controls grouping, filtering and display settings for the
  current tab, including layout choices previously shown as toolbar shortcuts.
  It offers grid, list and horizontal status-column layouts, grouped by
  project, machine or across all sessions. Optional status groups follow Running,
  Needs input, Unread, Waiting, Idle and Offline automatically; dragging never
  changes a session's runtime state. Filter by text, status or stars, and sort by
  stars, update time, name or manual order. Drag a card's handle within its group,
  use Up/Down on the handle, or use Move earlier/later for manual ordering.
  Projects start collapsed, including newly discovered projects. Opening a project
  loads its visible panels; closing it unmounts those panels, releases history
  subscriptions and cancels pending reads/retries. Reopening catches up from native
  history without resending messages. Project expansion choices survive refresh.
  Collapse projects, status groups or individual cards; **Restore all cards**
  expands them without starting or resuming any session. Expand a card for more
  space from its corner menu, adjust the preferred column width/panel height, or drag
  each panel's right/bottom edge independently (keyboard Left/Right or Up/Down;
  Enter resets, Escape cancels a drag). **Reset card size** restores its defaults.
  Resize grips and the corner menu appear on hover or keyboard focus; touch
  devices keep the menu accessible. Each panel uses the same live conversation
  renderer as its session, with independent scrolling and paged native history.
  Scroll up for earlier messages; press End in the history area to return to
  the live tail. Clicking an unread panel marks that reply read without leaving
  the board; new replies become unread again. Star and collapse sit directly
  beside the title; **Refresh history** is in the corner menu and only rereads
  that conversation. Model, machine and update time are in that menu rather than
  repeated beneath every title. Compact text and controls leave the header and message area
  free of refresh or Latest buttons.
  Full-message loading status sits beside the timestamp without adding a row.
  The single-line input sends to that exact session and generation on Enter;
  drafts stay separate. Native slash commands and attachments use the session page.
  Pending ask-user forms, questions and one-shot permission requests use the same
  interaction component as session chat in a bounded bottom region. They share
  the panel's existing height with history instead of pushing other panels down.
  **Expand pending input** gives a complex request the panel's content area;
  **Restore conversation history** brings history back without clearing answers.
  The ordinary message input stays single-line and retains its separate draft. Answers
  target the exact session, generation and request fingerprint. Queued and
  uncertain response locks survive panel/tab switches; hidden panels stop reads,
  and reconnecting revalidates pending requests before enabling responses.
  Unconfirmed delivery is never resent automatically.
  Layout, filters, order and recent card settings survive refresh in the current
  browser tab and login scope; **Reset board view** resets only the current tab.
  Only visible, expanded cards read history, with at most three concurrent reads and 63 live
  panel subscriptions. Offscreen panels release their readers and restore their
  reading position when shown again. History loads over HTTP without waiting for
  the live-update connection; while that connection is unavailable, visible
  panels catch up through bounded read-only requests every five seconds.
  Offline machines show a static reconnect state, not a perpetual loader.
  Unavailable history retries read-only; it never creates another command.
  Panel subscriptions are batched; only newly subscribed histories catch up.
  Session-scoped notifications go directly to their subscribers, and inventory
  or receipt updates do not reread unrelated panels. Hidden main conversations
  pause history sync and catch up when reopened. Changing one session's binding
  preserves in-flight read deduplication for the others.
  Opening or rearranging the board never sends a prompt or launches a session.
- Settings provides PWA installation and notification permissions (HTTPS or localhost).
  Configure completion watches with `abr session annotations <session> --notify on
  --revision <revision>` for continuous Working → Idle alerts while abr is open.
  Click a notification to open its session; context menus contain no notification controls.
- Use `abr session list`, `abr session info <session>` or `abr session send
  <session> "message"` from the CLI. Session targets accept a native ID or unique
  full-ID match; ambiguous targets fail without sending anything.
- Create/fork background sessions, inspect live session data and manage machine
  files from the same CLI (examples below). Machine targets accept a full ID,
  exact hostname or unique ID match, including machines with no sessions.
- `server run` and `daemon run` stay in the foreground. Existing systemd user units
  support commands such as `abr server restart` and `abr daemon status`, plus
  `start`/`stop`. These do not install units; put persistent runtime flags in the unit.
- Daemon restart ends independent machine terminals, not tmux background sessions.
  Teams bindings survive server restarts and wait for their original sessions to
  reconnect. Explicitly disconnect Teams to stop automatic recovery.

```sh
abr machine list
abr session launch capabilities <machine>
abr session create <machine> --cwd /path/to/project --json
abr session fork <session> --launcher tmux
abr session launch settings <machine>
abr session launch settings <machine> --revision 0 --tmux-mode shared \
  --tmux-socket work --tmux-session agents
abr session launch herdr-sessions <machine>
abr session launch herdr-workspaces <machine> --herdr-session ""
abr session create <machine> --launcher herdr --herdr-session "" \
  --herdr-new-space Research --herdr-tab Agent
abr session history <session> --tail --limit 50
abr session search <session> "deployment"
abr session inspect <session> models
abr session extension reload <session> <another-session> --json
abr session extension reload --all --machine <machine>
abr session requests <session> --json
abr session respond <session> <request-id> --fingerprint <hash> \
  --response '{"action":"allow_once"}'
abr session annotations <session>
abr session annotations <session> --revision 0 --name Research --tags work,review
abr session star <session>
abr session stars
abr session receipt <command-uuid> --json
abr machine workspace info <machine>
abr machine file list <machine> --path /path/to/project
abr machine file read <machine> /path/to/project/README.md
abr machine file search <machine> "TODO" --path /path/to/project
abr machine file download <machine> /path/to/report.pdf --output ./report.pdf
abr machine terminal open <machine> --cwd /path/to/project
abr machine terminal list <machine>
abr machine terminal close <machine> <terminal-uuid>
abr conn teams accounts
abr conn teams connect <session> --account <account-id>
abr conn teams status --account <account-id>
abr conn teams disconnect --account <account-id>
```

Resource groups accept `--server <url>`, `--token-file <path>` and `--local`
(Teams is server-only). Every new command supports `--json`; see each command's
`--help` for paging, launcher and validation options. History and file listing
return one bounded page with continuation/epoch metadata, never silently fetch
everything. Launch and delivery receipts are not task completion; no mutation
retries automatically, including after an unconfirmed network outcome. Launches
return native and full session identities, but never print attach shell commands.
Independent terminal interaction remains in the browser.

Choose the default browser launcher under **Machines → Settings → Default launcher**.
The per-machine setting persists across restarts and initializes New, Fork and
Resume dialogs; each dialog can override it. An unavailable default is shown as
unavailable, never silently replaced. CLI launches retain their explicit
`--launcher` option (tmux by default). To update the browser default from the CLI,
use `abr session launch settings <machine> --revision <revision> --default-launcher herdr`.

See the [API/CLI capability matrix](docs/cli-api-coverage.md) for all exposed
operations and intentionally internal/browser-only endpoints.

### Command receipt storage recovery

Server/daemon storage stalls can leave session browsing and the WebSocket healthy
while command receipts are temporarily unavailable. The browser reports this
separately from network failures and shows **Delivery unconfirmed** beside the
message timestamp, not an icon. Lost submission responses trigger a read of the
same command receipt; unavailable receipts are checked again with bounded
backoff, without submitting another command or treating acceptance as completion.
Metadata observations are briefly batched to reduce disk commits; commands still
require durable claims before dispatch, and expired claims never dispatch later.

The extension durably claims each command before entering Copilot. If receipt
storage fails, that command remains rejected or unconfirmed; abr never retries
it automatically. A failure no longer disables unrelated new commands: after
storage access and space recover, each new command must pass its own durable
claim. Existing unreadable receipts are not deleted or treated as undelivered.

An older extension already reporting **Command receipt storage is unavailable or
full** needs a one-time native `/extensions reload` in the affected Copilot CLI
after `abr ext install` on that machine. Restarting abr's server or daemon does
not reload a session's extension. Check the loaded version in session Info.
For a rejected command, the browser restores the draft; sending it again is an
explicit new command. For an unconfirmed delivery, inspect native history first.

### Teams connection recovery

Each account's connection intent, exact session ID, verified identity, mailbox
cursor and acknowledgments are saved atomically in private `$ABR_HOME` metadata.
Tokens and message bodies are not saved there. Restarting the server restores
each binding without changing the Azure CLI default or sending another connection
announcement. A missing/offline session remains visibly waiting; only the same
full session identity can resume with its current generation. Temporary Azure
login, service and pre-delivery history failures retry automatically without
substituting another account or session.

New Teams messages received during downtime are processed after recovery.
Already-claimed commands, including unconfirmed deliveries, are never resent;
receipts still describe delivery, not completion. Cursor checkpoints follow
message admission so restarting cannot silently skip an unsubmitted message.
Explicit **Disconnect** removes the saved binding before confirming success and
remains disconnected across restarts. On the first upgrade from a version that
did not save connection bindings, connect each account once to establish them.

### Recorded reply recovery

An accepted command receipt confirms delivery, not completion. If a reply cannot
be displayed, select its session in abr: opening or refreshing reads Copilot's
authoritative native history, including a recorded last reply outside the initial
tail. Temporary history/RPC and message-body failures retry reads with bounded
backoff; reconnecting resumes them automatically. Old generations and native
epochs are rejected rather than mixed, and active historical reading is preserved.

Switching back to a cached session keeps its picture while history is revalidated.
Extension reconnection does not discard that window. When the native source
changes, abr prepares a bounded replacement around the same message identity
before publishing it; if that message is gone, it explains the fallback to current
messages. Refresh restores the saved reading window before showing unrelated tail
messages. Scrolling or choosing another message supersedes older pending reads;
background reply recovery does not trigger navigation dimming.
These paths never resend a prompt, replay a command, or change its receipt.

History opens with a small tail, then fills a bounded read-ahead buffer according
to the viewport and message density. Short tool rows do not leave the screen
underfilled; slow scrolling reuses loaded messages, while fast scrolling can
prefetch farther without moving the reading anchor. Cached sessions retain their
scan boundaries, including pages without visible messages. Larger history and
session inventory responses support gzip compression after credential redaction.
Text UI assets also negotiate gzip. Public scripts, styles and fonts revalidate
with content-based ETags, so unchanged builds do not download again on refresh;
HTML, the service worker and authenticated data remain uncached. Refresh prepares
inventory alongside the cookie-session check, publishing nothing until sign-in
and inventory validation succeed; a post-connect read catches changes before the
notification stream was connected. Opening another session reads its history even
while a previous session's command response is pending, without resending or
retargeting that command. Switching keeps bounded snapshots using existing payload
weights rather than serializing the conversation again.
There is no multi-session history prefetch. Only the selected conversation and
explicitly opened, visible panels read history. Already visited windows retain
their twelve-session / 128 MiB bounded in-memory cache; unvisited sessions do not
consume history requests or preview memory.
The selected conversation has an independent, single-flight read scheduler:
inventory, command submissions and receipt reads cannot block live updates.
Notifications arriving during a read coalesce into a follow-up read, partial pages
drain immediately, and switching sessions or generations cancels obsolete work.
Entire responses are validated before committing cursors or messages. Continuous
updates extend the current reading window without pulling the reader to the end;
native message reconciliation preserves the local bubble's DOM and reading anchor.
History read failures preserve the displayed conversation and retry read-only,
without declaring a healthy browser connection offline.
Reopening a cached session with a newer reply reads its current native tail
instead of paging through the intervening backlog, preserving historical reading
positions. Hidden views pause reads; sign-out clears the cache. Conversation bodies
are never persisted in browser storage.
Repeated Markdown uses a separate bounded, in-memory cache of sanitized templates
(up to 512 entries / 16 MiB estimated). Each render creates fresh controls,
citations and session-bound file links; sign-out clears these templates too.
Formula sizing batches geometry reads before applying scale changes, avoiding
per-formula layout flushes when reopening math-heavy conversations or resizing.
Compiled formulas have their own bounded, in-memory sanitized-template cache
(up to 512 entries / 16 MiB estimated), keyed by source and display mode.
Cache hits render immediately without repeating compilation, sanitization or
loading placeholders. Clones receive independent geometry through CSSOM, preserving
the existing CSP; sign-out clears completed and pending cache entries.

If both the native directory and session process are confirmed missing, abr
explains that the recorded reply requires restoring that history; a receipt alone
cannot reconstruct its body. **Reload** retries history reads, not delivery.
CLI inspection is also read-only:

```sh
abr session info <session> --json
abr session history <session> --tail --json
abr session event <session> <native-reply-event-id> --json
abr session receipt <command-uuid> --json
```

## Development

TypeScript backend, SolidJS/Vite/Kobalte frontend, and a host-loaded JavaScript
extension. Run commands from the repository root:

| Command | Purpose |
| --- | --- |
| `npm run dev:web` | Frontend development; keep the server/daemon running |
| `npm run check` | Type checking and architecture checks |
| `npm run check:structure` | Entry/module boundaries and frontend file sizes |
| `npm run build` | Build server, frontend and terminal assets |
| `npm run build:test` | Compile backend tests after building the backend |
| `npm test` | Build and run Node tests |
| `npm run test:browser` | Run isolated Playwright fixtures |

Set `ABR_DEV_SERVER` to select the development backend. Browser tests use ports
`18789`/`18790`; install missing Chromium with `npx playwright install chromium`.

### Source layout

The root `src/cli.ts`, `server.ts`, `daemon.ts`, `client.ts` and `protocol.ts`
remain stable entrypoints; their compiled paths (including `dist/cli.js`) do not
change. Implementation modules are grouped by responsibility:

| Directory | Responsibility |
| --- | --- |
| `src/cli/` | Commands, terminal output and OS service management |
| `src/protocol/` | Cross-runtime schemas and inventory/connection contracts |
| `src/shared/` | Configuration, service/transport helpers and version |
| `src/http/` | Routes, browser authentication/sync and avatars |
| `src/storage/` | SQLite workers, bounded caches and maintenance |
| `src/history/` | Native history, public projections, navigation, images and RPC |
| `src/sessions/` | Extension installation, commands, launch/fork/resume lifecycle |
| `src/workspace/` | Files, search, Git, independent terminals and file-serving origin |
| `src/teams/` | Teams accounts, connections, delivery and reply reads |

Frontend composition and the global context menu live in `web/src/app/`.
Feature pages, session lists and dialogs live in `web/src/features/<feature>/`;
reusable controls live in `web/src/components/`, with a primitive-only `index.ts`.
`domain/` contains projections, `shared/` contains non-visual utilities, and
`styles/` contains application-wide chrome/layout. Shared form styling lives in
`components/form.css`; feature-specific CSS stays beside its feature.

The official host-loaded extension stays in `extensions/copilot/`. Its installed
module names and runtime integration are unchanged.

All tests live under `test/`: TypeScript backend/service tests in `test/backend/`,
source-level tests in `test/unit/`, and Playwright fixtures in `test/browser/`.
Production builds exclude tests. `npm test` builds the backend tests separately
with `tsconfig.test.json` into `dist/test/`, preserving existing targeted Node test
commands. These tests import the compiled backend from `dist/`; `npm run check`
emits backend declarations before checking tests, but no runtime JavaScript.

After changes, rebuild and restart affected services. Extension changes also need
`abr ext update` and a reload in each Copilot session: installation copies files.

See [contributor conventions](.github/copilot-instructions.md) for architecture
and implementation rules. Third-party asset licenses are in `web/assets/`.
