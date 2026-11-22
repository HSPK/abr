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
- Select a session in the browser to read history and send messages. Enter sends;
  Shift+Enter adds a newline. Stars, search and filters organize the session list.
  Local file links open the original file in a new tab through port **7790**
  (`server run --file-port` to change it). Relative paths use the session's working
  directory; files stream without a file-size cap or HTML modification.
  When using HTTPS, also put the file port behind a TLS reverse proxy.
  Model selection loads the session's current catalog; use **Refresh models** to
  retry or fetch changes. Existing sessions need the updated abr extension loaded.
  **Context length** uses compact option buttons such as **Auto**, **256K** and
  **1M**, populated from the model's advertised default and long-context tiers.
  Both native snake-case catalogs and SDK-normalized catalogs are supported.
  Select a capacity and **Apply**;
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
  process will close. The extension sends SIGTERM to its still-bound parent CLI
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
- **Manage queued messages** beside Queue lets you edit or withdraw native queued
  messages. For a sent user message, use its menu's **Edit message** or
  **Withdraw from here**: after confirmation, native rewind removes that message
  and later turns, without rolling back project files. Editing restores a draft;
  it never resends automatically. Rewind requires an idle session with no queued
  work. Update/reload the session's extension to enable these native controls.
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
  Enable **Notify when finish** in a session's menu for continuous Working → Idle
  alerts while abr is open. Click a notification to open its session.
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
Text UI assets also negotiate gzip, reducing initial downloads without changing
authentication, security headers or cache invalidation.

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
| `npm run check` | Type checking and frontend structure checks |
| `npm run build` | Build server, frontend and terminal assets |
| `npm test` | Build and run Node tests |
| `npm run test:browser` | Run isolated Playwright fixtures |

Set `ABR_DEV_SERVER` to select the development backend. Browser tests use ports
`18789`/`18790`; install missing Chromium with `npx playwright install chromium`.

After changes, rebuild and restart affected services. Extension changes also need
`abr ext update` and a reload in each Copilot session: installation copies files.

See [contributor conventions](.github/copilot-instructions.md) for architecture
and implementation rules. Third-party asset licenses are in `web/assets/`.
