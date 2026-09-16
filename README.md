# abr — Agent Bridge

Bridge existing GitHub Copilot CLI sessions to a local terminal client or browser,
without changing Copilot's code or binary. The official Copilot extension is the
primary transport; tmux and herdr are optional terminal-level compatibility
adapters.

## Requirements

- Node.js 22.13 or newer (lightweight bridge metadata uses built-in `node:sqlite`).
- A Copilot CLI version with official extensions and `joinSession()` support.
- tmux / herdr only when using their respective adapters.

## Quick start

```sh
npm install
npm run build
node dist/cli.js init
node dist/cli.js extension install
```

Run the services in separate terminals:

```sh
node dist/cli.js server
node dist/cli.js daemon
```

The server listens on `127.0.0.1:7789`; the local daemon on `127.0.0.1:7788`.
They run in the foreground and shut down on SIGINT/SIGTERM. Use your existing
tmux/herdr or service manager when you need persistence; abr does not silently
detach itself or change how an existing Copilot process survives terminal exit.

Reload extensions in each already-running Copilot session using its supported
extension reload mechanism, or start a new Copilot session. Installing a file does
not automatically inject it into every existing process.

```sh
node dist/cli.js list
node dist/cli.js connect <session-id>
node dist/cli.js connect <session-id> --message "Explain the current changes"
node dist/cli.js web
```

The browser UI is at `http://127.0.0.1:7789/`. Retrieve the server token privately
with `node dist/cli.js token server` and use it to sign in once. The server issues
an opaque HttpOnly cookie that keeps this browser signed in for 30 days by
default. The original server token is not saved in localStorage, sessionStorage
or a URL. `connect --message` prints a submission receipt, not a promise that the
task has finished.

For the short `abr` command, optionally run `npm link` after building.

## Operations console

IBM Plex Sans and IBM Plex Mono are served from local font packages; the console
does not request fonts from a third party.

The browser UI is an operator workspace rather than a transcript dump:

- Interface chrome remains black, white and gray, with compact single-line headings and no left accent rails or focus outlines. Tool capsules alone use a restrained, low-saturation palette. Keyboard focus uses an internal background or text change. Session details are available on demand in a keyboard-contained dialog at every screen size; there is no permanent inspector or summary dashboard.
- The sign-in screen has no header, including while restoring authentication or after sign-out. Once signed in, a compact toolbar switches between **Sessions**, **Machines** and **Connect**. Sessions contains the existing session browser and conversation workspace. Machines lists registered daemons and machines with recorded sessions; Connect is intentionally empty and does not configure platform integrations.
- Session search, the filter button and refresh occupy one sidebar row, without a Sessions/count heading. Status, source, machine and secondary-observation filters open in a keyboard-contained popup with outside-click/Escape dismissal and reset. The selected session's title and identity are available in its details dialog, not repeated above the transcript. Conversation search has been removed from the Web UI; its existing HTTP API remains available to API clients.
- The session scrollbar is hidden unless the pointer is over the sidebar. Its track width remains stable, and native end buttons are removed where custom scrollbar parts are supported. Keyboard scrolling remains available without making an idle thumb visible.
- Drag the sidebar's single vertical divider to resize it. The separator also supports arrow keys (Shift for larger steps), Home/End for bounds, and double-click or Enter to reset. Width is retained while switching sessions in the current tab and clamped on narrower screens.
- On phones, the toolbar retains touch-sized controls and an expandable session drawer. Connection details, theme, session details, user-message browsing and sign-out stay accessible through its menu. User-message markers remain visible, with an optional expanded list for touch navigation. Wide screens with a coarse pointer, including landscape phones and touch tablets, also expose a touch-sized **User messages** toolbar button without forcing the narrow-screen sidebar layout.
- Workspace controls keep keyboard focus inside the open panel, including the desktop connection-only view. Escape returns focus to the toolbar trigger; clicking outside closes the panel without stealing focus.
- The composer has no outer frame: one full-width horizontal line separates it from the transcript. Enter sends and Shift+Enter inserts a newline; Ctrl/Command+Enter remains an alternative. There is no send button, `/ Commands` button or slash-command placeholder hint. Input modes and interruption remain available, and typing `/` opens supported command suggestions. Conversation text remains 15px.
- No helper text appears beneath the input. Necessary validation, terminal consent, remaining-character warnings and delivery receipts share a compact panel above the composer, hidden when empty. Incomplete slash prefixes show matching commands without an extra instruction message and remain non-submittable until complete.
- The mobile composer starts at one line and grows with input. Safe areas and the visual viewport keep it above the on-screen keyboard; text inputs use 16px fonts to avoid automatic iOS zoom. The session drawer isolates the workspace while open, and drafts remain bound to their selected session.
- By default, prefer the SDK over lower-level observations of the same live process on the same machine. Distinct logical sessions and archived observations remain separate. Enable secondary observations, or select a specific source, to inspect the raw inventory; this never changes the selected command target automatically.
- Search by session name, workspace, reported machine hostname/ID or PID; combine source, machine and status filters. Hostnames are included in the cached inventory search text without additional requests. Attention-required sources sort first.
- Live status updates preserve keyboard focus on a session card when it moves in the list, without changing the selected command target, draft or input mode.
- Session search and filters reuse sorted source views, counts and normalized search text from the current inventory. Live inventory updates replace these projections; signing out releases them. Typing does not repeatedly deduplicate or sort every session.
- Manual Sessions/Machines refresh requests show queued/reading feedback and temporarily disable both refresh controls while that inventory request is pending. Repeat clicks do not queue duplicate reads; server change notifications still schedule required follow-up synchronization. This indicator covers inventory transfer, not model work or command completion, and respects reduced-motion preferences.
- Session rows separate the name and compact source label from the workspace/status line. Selected names use stronger weight, while the search field has a quiet surface fill. Source labels identify SDK, tmux/herdr and process observations without changing their command targets.
- When browsing sessions from multiple machines without a machine scope, each row also shows its reported hostname and a stable short machine ID. Long names truncate without hiding the ID; missing hostnames remain explicitly unnamed. Single-machine inventories and machine-scoped lists omit the redundant line. This distinguishes otherwise identical sessions before selection without changing targets or drafts.
- A **Draft** marker identifies unsent text available for a session's current binding in this browser tab; changing only the input mode does not add a marker. The actively selected confirmation-locked text shows **Locked draft**. Markers never preview draft contents, migrate text to a new generation, or change the existing in-memory draft lifetime.
- Machines uses a full-width scrolling page with a centered, bounded content area on large screens. Names and full IDs form one identity column; primary session counts, connected session counts, daemon connection and last contact remain distinct. Phones stack identity, connection details and actions rather than squeezing them into desktop columns.
- **Online** means the registered daemon is connected to this server, not that a session is connected or the host is healthy. Machines with zero sessions remain visible, including after disconnect or server restart; restored records start offline. Hostnames come from updated daemons, never from session contents. Older daemons show **Unnamed machine** until they report a hostname. Historical IDs without a recorded daemon contact show **Not recorded** rather than an invented time.
- Machines provides a **View sessions** action for every machine. It opens that machine's primary session inventory and resets other list filters, but never switches the current conversation or discards its draft. On phones it opens the session drawer. Empty machines show guidance for connecting their daemon or loading the Copilot extension instead of silently removing the machine scope.
- The machine list supports local, case-insensitive name/ID search and Online/Offline filters. Its filter bar and refresh action stay reachable while scrolling; the page total remains independent of matching/paginated counts. Empty matches have an explicit reset action. Filtering reuses the current registry and primary-session projections without a search request or regrouping sessions on every keypress. Machine-page filters survive page switches but clear on sign-out. **Last contact** is the server-observed timestamp in the loaded snapshot; refresh to fetch the latest contact.
- **Copy ID** copies the machine identifier directly from its row without leaving Machines or changing filters, the selected conversation or drafts. Clipboard success or denial uses the existing on-screen feedback; **View sessions** remains a separate action.
- An active machine filter stays visible above the session list and can be removed independently of the search, source and status filters. The scope display is cleared on sign-out or when its machine disappears from the inventory.
- Active session status, source and secondary-observation settings are also shown as removable chips above the list. Each chip clears only its own setting, leaving the search text, other filters and current conversation/draft unchanged. The strip wraps on narrow screens and stays height-bounded; reset clears the whole strip.
- SDK session titles prefer the current public workspace display name, then the construction name and summary. `Copilot: <directory>` is only a fallback when no name is available. Root `session.title_changed` events update the daemon/server registry without reconnecting; child title events cannot rename the parent.
- Inspect the selected source's process, capabilities and exact generation. Source counts are not counts of unique agent processes.
- Session details can copy the recorded workspace path or session ID. Clipboard success or denial appears beside the corresponding field inside the dialog, not behind its backdrop. Empty workspace paths have no copy action. Closing/reopening the dialog, changing its binding/path, or starting another copy invalidates older feedback without changing the conversation or draft.
- The session-details title and Close control stay outside the scrolling metadata region. Long titles, paths and activity records remain fully readable without scrolling back to the top to dismiss the dialog.
- Sender identity occupies its own 24px avatar column. The larger sender name and date/time are vertically centered with the avatar on the same 24px heading line, with message text below. User names come from recorded public Copilot session metadata, not the Web sign-in token or OS account. The root agent is named `Copilot`; subagents use their own recorded name in that same heading position for replies and tool-first groups, without repeating it beneath a `Copilot` label. Unnamed subagents use a stable short-ID label. Historical model names and unknown-model labels are omitted. Tool-first assistant turns receive their sender header before any capsules, and subsequent text stays in that same sender group even if its recorded model changes.
- Internal task instructions, inter-agent handoffs, skill inputs and automatic continuations are not ordinary user chat. The Web timeline omits `user.message` records identified as internal by SDK metadata, without keyword filtering or changing Copilot's native files. Their identity metadata can still identify subsequent subagent replies and tasks, but the instructions do not create speaker headings, user markers or full-message hydration requests. Genuine user messages, including matching words or attachment-only input, and public subagent replies remain visible.
- The selected SDK session's current model appears only in the composer's existing control row. It updates with session metadata without redrawing the transcript or moving the reading position. Missing model metadata and non-SDK sources leave the label hidden; long names truncate rather than wrapping the controls.
- Public GitHub identities can load avatars through an authenticated, bounded same-origin proxy; unknown/enterprise hosts and failed images use a fixed-size local initials fallback. Copilot uses the official [Octicons Copilot icon](https://github.com/primer/octicons/blob/main/icons/copilot-24.svg), vendored with its [MIT license](web/assets/octicons-LICENSE.txt). Avatar loading does not change row dimensions or enable arbitrary Markdown images.
- Read one chronological SDK timeline containing messages, tool calls and actionable session events. Consecutive tool-name capsules share horizontal space and wrap automatically; messages remain full-width boundaries and calls retain their individual identities. Colors are fixed by normalized tool identity, not call order or success/failure, with matching light/dark variants. Terminal sources use a separate live view, not recorded snapshots in the conversation.
- Routine turn completion, renaming, model changes and normal shutdown do not appear as technical log rows in chat. Session details show up to 12 recent root-session lifecycle entries from already-loaded native history, with a 256 KiB estimated cache budget and no additional history scan. This is not a complete audit log. Unexpected shutdowns, errors and permission/input requests remain visible when present in Copilot's native journal.
- Stopping or reloading abr changes bridge connection metadata; it does not establish that Copilot exited and does not write a shutdown event into Copilot storage. Native Copilot shutdown events retain their original type. History contains only events actually present in the native source.
- Hover or keyboard focus shows only a tool's status and elapsed time, calculated locally; no arguments, output or detail request is involved. Click, Enter or a mobile tap opens recorded arguments, output, errors and metadata in a focus-contained task dialog, without expanding the timeline. The dialog tracks its selected call independently of virtual DOM eviction and stays current as results arrive. Escape, Close and the backdrop dismiss it; detail DOM is released while fetched data stays in a bounded cache.
- Subagent tasks use name-only capsules in the same wrapping flow as tools, without arrow prefixes. Hover shows their independent lifecycle state and elapsed time; descriptions and other metadata remain in the task dialog. Child messages still identify their actual speaker. A completed task-launch tool is not a completed subagent: only explicit subagent lifecycle events establish task completion/failure/cancellation. Selection/configuration events do not fabricate task progress. Unknown identity or ambiguous parent-call relationships remain explicit rather than guessed.
- Tool and task capsules use at least 44px in both dimensions on narrow layouts or coarse-pointer screens, including wide touch devices. Virtual width and height estimates use the same input rule, keeping wrapped rows and reading anchors aligned. Fine-pointer desktop capsules retain their compact dimensions.
- Messages form a continuous, edge-to-edge stream rather than separate cards. User and Copilot backgrounds fill each full-width row; there are no viewport gutters or white breaks between sections. Capsule runs use a 12px boundary, increased to 16px before headerless assistant continuations to compensate for their smaller top inset. This leaves 20px between visible message text and either side of a tool run; wrapped capsule rows have 10px spacing, included in the virtual row model. Text and capsules align after the avatar column, while the user-message rail overlays the right edge. Selection changes only the background color, without margins or geometry changes. Assistant Markdown is sanitized locally and does not load remote embedded images.
- Assistant prose is capped at `78ch` on wide screens, with a distinct heading hierarchy and bounded-width code blocks. The underlying message rows and sender alignment stay full-width, and body text remains 15px.
- Selecting tmux/herdr fetches its current visible terminal text on demand. While that view and browser tab remain visible, reads refresh at a bounded interval; switching sessions, toolbar pages or hiding the tab cancels the active read and pauses refreshing. The last view is held only in memory, never uploaded as an event or written to browser storage. Generation changes invalidate it and require confirmation; offline and failed reads are explicit.
- Empty tool-request envelopes and other messages without public display content do not create empty Copilot cards. Visible text blocks and attachment-only user messages are recognized; reasoning and encrypted fields are never used to fill an empty reply. Assistant headings appear at speaker changes and new user turns rather than on each internal step.
- Recent history requests up to 500 compact events, independently of the user index. Adjacent pages normally prefetch three screens before the reading edge; faster scrolling and measured request latency extend that distance up to eight screens, with a 1,200px minimum. Extra fetch-ahead warms the page cache without rebuilding the visible timeline; those pages merge when the reader reaches the normal nearby-page threshold. Sparse capsule views build a four-screen buffer. Initial loading and uncached jumps use a centered status. Waiting for older/newer history shows a compact status at the corresponding top/bottom edge, outside the message flow, without changing composer height or adding a footer. If the reader moves away before a page arrives, it stays cached without rebuilding the timeline.
- Prepending history preserves the visible message body or tool capsule, not a temporary sender heading that may disappear when groups join. Measured body offsets account for removed sender headings; fractional row heights avoid cumulative rounding drift. A short reading window retains the necessary bottom space during anchor restoration instead of being clamped to the new page's top. Following the live tail releases that extra space. The conversation retains a separate 24px end inset, included in virtual scroll geometry, so the final text or tool row does not touch the composer separator. Other virtual lists do not inherit that inset.
- Clicking a user marker updates its selected state immediately. An uncached jump requests only 80 compact events around the target first, then fills adjacent history normally; it does not wait for an unfinished initial live-tail request. The late initial response updates the live cache without overwriting the chosen reading window. Jumps reuse both cached historical pages and the independent live cache. Targets already in the reading window update only the affected highlights and scroll position, without rebuilding the full timeline. A newer click cancels the previous jump and ignores its late response.
- Native conversation scrollbars are hidden, but wheel, touch and keyboard scrolling remain available. Grouped user-message markers stay on the right. The current reading turn's marker darkens and extends six pixels left without moving adjacent markers; it follows scrolling, not just clicks. Hover or keyboard focus shows the existing left-side preview, and clicking jumps to that message. The independent index loads up to 1,000 previews per request and continues receiving new requests while browsing. Its touch-expanded list highlights the same current turn and shows the recorded local date/time, including seconds, above each preview so repeated short prompts can be distinguished before jumping. Collapsed markers keep their original compact geometry; timestamps come from the existing index response, not another request.
- When a focused user marker scrolls out of the virtual window, focus stays in the index instead of falling back to the page. Keyboard paging and Escape continue to work without retaining extra marker nodes or changing the selected conversation turn.
- Synchronization continues while browsing history or viewing another toolbar page. Hidden conversation rendering and speculative reads pause; returning to Sessions restores the selected session, draft, input mode and reading position, or follows new events if it was already following. The reading window and live tail stay independent. Scroll to the bottom to follow incoming messages; End inside the conversation returns to the live tail. There are no previous/next, pause or show-latest buttons.
- Forward prefetch preserves a reader who has not reached the end. When scrolling reaches the loaded edge and the final catch-up page reaches the live tail, both the data window and viewport resume following together, so arriving tool rows remain reachable.
- Synchronization uses lightweight activity and native-file change notifications. The browser subscribes to its selected session and fetches cursor deltas on notification, not on a recurring one-second timer. Reconnection and subscription acknowledgements trigger catch-up without resubmitting commands. Full history is queried through bounded HTTP/daemon responses rather than replicated into bridge journals.
- History availability is separate from server connectivity and command delivery. If the owning daemon or Copilot files are unavailable, the timeline shows an explicit notice and **Retry history**, retaining only messages already loaded in this tab. A history read failure alone does not disconnect the whole workspace or discard its drafts. Native journal replacement invalidates history cursors and caches and reloads the source without changing the command target.
- Browser activation has a separate lifecycle from transport reconnection. Returning to the page reconciles final viewport geometry and restores reading state before catch-up. A healthy WebSocket stays open and is probed when needed; background-paused measurements are not reported as fresh latency. Actual connection warnings are outside the conversation's layout. Backgrounding retains open task details, while switching workspace pages or signing out closes them.
- Public progress updates and final responses appear as ordinary messages without extra Progress/Response labels or a reserved label row. Public text keeps its recorded order within the documented field limits; private model reasoning is not exposed.
- Long-message notices distinguish pending reads, retryable failures and completed truncation. Once a detail read reaches the available text limit, the message shows the loaded character count and original length when reported, rather than continuing to claim it is loading. Only failed reads offer **Retry message**; retrying immediately returns to the loading state without discarding the draft or selected history position.
- Message and tool-detail read failures stay beside their own retry controls rather than leaving a second, stale warning above the composer after recovery. Authentication failures and native-source changes still follow their global handling; recovering a detail read does not clear an unrelated command warning.
- Variable-height virtualization indexes physical wrapped rows, not one row per capsule. Capsule widths are memoized by name and breakpoint; closed pills need no per-item resize observer. Newly mounted or hydrated message heights are reconciled before paint, and unchanged anchors do not rewrite scroll position. A 400-item conversation budget trims overscan without cutting off visible rows. The DOM cache has a weighted budget: up to 2,400 lightweight capsules or 300 rich messages, with visible rows always retained. The user-index overscan budget remains 60 items.
- In-memory caches retain up to 10,000 compact reading events, a 1,000-event live tail, 12 historical pages and 512 hydrated messages, with respective estimated payload budgets of 24, 4, 8 and 16 MiB. Size estimates account for UTF-16 serialized content and per-record overhead, not exact browser heap usage; an individual oversized record remains readable. Historical pages are cached only where append-only events cannot invalidate their contents. The user index stays capped at 50,000 previews. Full messages hydrate in a bounded overscan region; tool details remain click-only. Caches are cleared on session changes and sign-out.
- The header's green dot requires both a responsive API and a live browser WebSocket. Hover or focus it on desktop, or open workspace controls, to see measured ping/pong RTT rather than model inference time.
- SDK history follows the stable native session ID across extension reconnections, while the native files remain available. Commands still require the current bridge binding generation. Native history has its own source epoch; old native events are not relabeled as having occurred in the current bridge generation. Terminal reads remain generation-scoped so a reused pane does not mix unrelated processes.
- Keep drafts in memory per session generation. A generation change locks submission until explicitly confirmed; interrupting requires a target-bound confirmation dialog.
- Use keyboard navigation (`/` outside the composer to search sessions, End in the conversation to follow the live tail, Enter to submit), responsive mobile navigation, and light/dark appearance.

Drafts remain in memory and are cleared when leaving the page or signing out.
Live sender accounts come from the SDK's public GitHub authentication status.
Historical metadata comes from recorded native events, not from prompt content
or a guess based on the currently selected model. Update the services
before installing and reloading the new extension in each existing Copilot
session; older uncaptured model information is not backfilled.
Subagent names and ancestry come from explicit public SDK metadata, not inferred
prompts or tool output. Reload the updated abr extension in existing Copilot
processes to capture it; metadata missing from older recordings cannot be
reconstructed. Child activity never changes the parent session's activity or
shuts down its bridge.
Authentication is restored automatically from the HttpOnly session cookie.
**Sign out** revokes that browser session, including other tabs using the same
cookie. If sign-out cannot be confirmed, a persistent global notice remains on
every workspace page and offers **Retry sign out**. It does not claim the server
has revoked the session, automatically retry, or discard drafts before
confirmation. Pending requests show **Signing out** and suppress duplicate clicks.
Connection and account notices stack rather than cover one another. User-opened
drawers and popovers appear above notices so their controls remain usable;
closing them does not dismiss an unresolved notice.

Confirmed command receipts are not task-completion signals. The delivery panel
never automatically resubmits an unconfirmed instruction.
Receipt summaries show the target machine's short ID and submitted hostname,
while expanded details retain the full session ID, machine ID and exact command
generation. Names are captured when submitting, so later selection changes or
machine renames do not relabel older receipts as belonging to a new target.
Delivery updates retain opened receipt details and their target text instead of
replacing the disclosure. Status, input mode and error/output fields still update;
an operator's expanded/collapsed choice is not reset by a later receipt.

Resolved delivery receipts can be dismissed individually or with **Clear resolved**.
These actions only remove entries from the current browser view; server receipts,
the selected conversation and its draft are unchanged. Sending, queued and
unconfirmed deliveries cannot be dismissed, and bulk clearing is disabled when
no resolved entry remains.

Browser sessions are stored as hashes with expiry and are invalidated when the
configured server credential changes. Cookies use `SameSite=Strict` and are
`Secure` when accessed over HTTPS. Cookie-authenticated mutations and browser
WebSocket connections require a matching Origin; existing bearer-authenticated
CLI clients remain supported. A TLS reverse proxy must preserve the original
Host and Origin. Use HTTPS outside a trusted local development environment:
HttpOnly prevents JavaScript access, not interception on an unencrypted network.

`GET /api/sessions` returns the existing `sessions` array plus a separate `machines`
array containing `id`, `connected`, and optional `hostname` and `lastSeenAt`.
Machine connectivity follows the authenticated daemon connection, not aggregated
session flags. Restart the updated server and daemon to enable the registry and
hostname reporting; existing Copilot extensions do not need reloading for this.

History responses include `historyEpoch`. Send that value on subsequent history,
index, search and detail requests. A changed native journal returns
`409` with `code: "history_changed"`; restart pagination instead of reusing
positions from a different source. Missing files or an unavailable owning daemon
return an explicit `history_unavailable` error, not an empty successful history.
Reader restarts or expiry of integrity guards may conservatively require a source
reload rather than trusting unverifiable cached positions. Large native journals
can take longer to scan on a cold read; history requests use a separate bounded
timeout and do not extend command-submission timeouts.

History API consumers can use `tail=true` for recent events, `before=SEQUENCE`
for older pages, or the existing `after=SEQUENCE` cursor for forward polling.
These modes are mutually exclusive. Optional `generation` and
`view=conversation|activity|terminal|all` filters apply before pagination.
Responses add `oldestCursor`, `hasEarlier`, and `hasMore` while preserving the
existing `events` and `cursor` fields. View filtering remains available to API
clients; the browser uses the unified timeline without separate view tabs.
`visible=true` excludes empty display envelopes without deleting the original
journal records. `/api/sessions/:id/user-messages` accepts the same cursor modes
and returns bounded user-message previews for navigation, excluding known
autopilot and inter-agent prompts.

Use `compact=true` for bounded message/tool previews and
`/api/sessions/:id/events/:eventId` for a full public event. The
`/api/sessions/:id/search?q=...` endpoint performs literal, case-insensitive search
with cursor pagination and a `snapshot` upper bound. The bundled
`/api/sessions/:id/sync?after=...&usersAfter=...` endpoint advances both timelines
at one captured watermark; optional `q` and `searchAfter` include search deltas.
Only advance a cursor to `highWatermark` when its page reports `hasMore=false`.

### Web input and receipts

Input controls follow the selected extension's advertised capabilities, rather
than assuming every source supports the same operations:

| Input | Purpose |
| --- | --- |
| Immediate (`immediate`, default) | Sends like ordinary CLI input: starts or steers without cancelling background work |
| Queue (`enqueue`) | Explicitly request Copilot queueing |
| `/command` | Invoke an advertised command, never submit the slash string as an LLM prompt |

The Web UI selects Immediate whenever the extension advertises it, including
older extensions whose advertised default was Auto. Working status, background
servers and the SDK's broad `isProcessing` flag do not select the queue for an
ordinary send. Updated extensions also treat omitted/`auto` API modes as
compatibility aliases for Immediate; Queue remains explicit. This does not abort
tools, approve permissions or promise that Copilot has already processed an input.

Type `/` to browse supported commands. Arrow keys select suggestions; Tab or Enter
completes an incomplete command or an explicitly selected suggestion. Once the
command is complete, Enter submits it. Shift+Enter always inserts a newline,
Ctrl/Command+Enter remains supported, and IME confirmation or a held Enter key
does not submit or repeat unfinished input. Commands requiring local CLI UI or
permissions are not silently emulated.

The selected mode stays with the draft's exact session generation. If a mode
becomes unavailable, sending is disabled until an available mode is explicitly
chosen. Older extensions are labeled **Legacy send** and need the updated abr
extension reloaded before they advertise input modes and slash commands.

**Dispatching** means the bridge is waiting for an adapter receipt.
**Queue accepted** means the SDK admitted input through its queue interface,
not that the input is still waiting there.
Neither accepted delivery nor queueing means the agent task is complete.
Command output and rejection reasons appear in the receipt panel. A definitive
rejection restores untouched input; it cannot overwrite a newer draft or a
different session. Late receipts can resolve unconfirmed delivery, but abr never
automatically resubmits uncertain or previously queued instructions.

Supported slash commands are `/help`, `/status`, `/model`, `/model list`,
`/models` and `/model <model-id>`, depending on the host SDK's available model
APIs. Model changes use availability checks and compaction preflight without
automatic approval; deferred changes are reported as deferred, not already
applied. Other native CLI dialogs/commands, `!` shell escapes, `@file` expansion
and attachment payloads must use the local terminal. Ordinary path text and
email addresses remain ordinary prompt text.

### Tool details

Tool names and lifecycle metadata come from Copilot's native history. To opt in to
remote reads of native arguments, text output and error details:

```sh
abr extension details on
```

Use `abr extension details off` to disable further detailed reads. The setting is stored
privately in `$ABR_HOME/extension-settings.json` and does not change Copilot's
permission policy.

Details are limited to 16,384 characters per field, exclude binary results and
internal reasoning, and redact known abr tokens and common credential patterns.
Redaction is best effort, **not a data-loss-prevention boundary**: tool output can
contain source code or other sensitive information, so only enable it with a
trusted server.

Each recorded Arguments, Output and Error section in the task dialog has a Copy
button. It copies the entire currently displayed field, including text outside
the visible scroll area, without fetching additional data. Success or clipboard
denial is shown inside the dialog. Copying does not recover uncaptured content or
remove the existing truncation and redaction limits.

Tool details use two columns on desktop when both arguments and output exist:
arguments and errors sit beside the output. Narrow screens stack the same sections.
Wide coarse-pointer devices also receive 44px detail-action targets and a 16px
Find input. Short landscape screens use tighter vertical chrome spacing in the
expanded reader rather than shrinking controls into difficult touch targets.
Field headers show recorded line counts, and long text scrolls inside bounded
regions so output does not push diagnostics thousands of pixels down the dialog.
All recorded text remains available for reading and copying; partial or missing
fields keep their explicit recovery states.

Use **Expand** on a recorded field to give it a larger reading area within the
task dialog. **All fields** restores the normal layout. Scroll offsets are kept
where the resized content allows. Copy, recorded line counts and capture warnings
remain available; expanding does not fetch more data. Updated details stay in the
chosen reading view, with explicit
loading or unavailable-field feedback. The view resets when the dialog closes or
a different task opens.

Expanded fields include local **Find** with case-insensitive literal matching,
match counts and previous/next controls. Enter advances and Shift+Enter goes back.
Only the current match is highlighted, keeping the rendered node count bounded
even when a field contains thousands of matches. Copy retains the complete original
field text. Queries stay in memory through updates to the same field and clear
when returning to All fields, closing the dialog or switching tasks; no search
request is sent to the server.

Use **Save** in an expanded field to download a UTF-8 `.txt` snapshot of its entire
currently displayed text, not just the visible lines or highlighted search match.
Filenames include a bounded, filesystem-safe call identifier and the field name.
The operation uses already-loaded data; existing capture and redaction limits
still apply. The in-dialog receipt confirms that a download was requested; the
browser controls its completion and destination.

Opening a call reads its genuine input/output from the owning machine's Copilot
journal, if the journal exists and detailed access is enabled. Reads use bounded
in-memory offset indexes scoped to the native session and tool/agent IDs.
Up to 64 verified tool positions per active source are reused while its epoch,
committed prefix and file state still match. Arguments and results are reread and
hash-checked on every request, and detailed-access settings are checked each time;
the position cache contains no tool bodies and clears with source eviction.
Results remain in memory only; they are not inserted into abr databases or
synthetic conversation events. Missing, ambiguous or unavailable details are
reported explicitly and can be retried. Data no longer present in Copilot's
native files cannot be reconstructed. Disabling access prevents subsequent reads;
it does not remove text already displayed in a browser tab.

## Commands

| Command | Purpose |
| --- | --- |
| `abr init` | Idempotently initialize private configuration |
| `abr extension install/status/remove` | Manage the user-scoped official extension |
| `abr extension details [on/off]` | Inspect or opt in/out of bounded tool input/output capture |
| `abr extension install --project` | Install only in the current project's `.github/extensions/abr` |
| `abr daemon` | Extension bridge, upstream connection, process and terminal discovery |
| `abr daemon --offline` | Local-only operation, without a central server |
| `abr daemon --no-tmux --no-herdr` | Disable optional terminal adapters |
| `abr server` | Central authenticated API and browser UI |
| `abr list --local` | Query the local daemon directly |
| `abr connect <session> --local` | Interact through the local daemon |
| `abr tmux list/read/send/interrupt` | Inspect or explicitly control tmux Copilot panes |
| `abr herdr list/read/send/interrupt` | Inspect or explicitly control herdr Copilot panes |
| `abr web [--open]` | Connect to the web service and print/open its URL without printing a credential |
| `abr token server` | Explicitly reveal the private server credential |

## Terminal compatibility

Terminal adapters are read-only by default. Opt in with
`abr daemon --terminal-input`, or with `--allow-input` on a direct tmux/herdr
command. Input is permitted only after validating the selected Copilot process
and generation. This reduces, but cannot eliminate, a terminal foreground-change
race. Do not use terminal input for security-sensitive unattended actions.

Terminal output is fetched only when requested and cached in bounded memory.
Discovery does not read or record terminal content. The daemon and server do not
accept new `terminal.snapshot` events, and legacy pending snapshots are excluded
from replay. Existing archived rows are retained, not automatically deleted.
Live terminal text is rendered screen content, not semantic Copilot messages or
lossless stdout. herdr state is inferred from its UI; `done` is not proof of task
success. Reads avoid herdr's potentially interactive scroll-driven history capture.
An unintegrated Copilot process started directly in bash is discoverable on Linux
but is not controllable merely because its PID is known.

## Architecture

```text
Copilot native events.jsonl <-- bounded read-only query -- abr daemon
Copilot extension --- metadata / commands / receipts ------+
tmux / herdr / process adapters ----------------------------+
                                                           |
                                              outbound authenticated WSS
                                                           |
                                                      abr server
                                                           |
                                WebSocket notifications + HTTPS API
                                                           |
                                                        abr web
```

`src/protocol.ts` is the shared validated contract. Adapters implement
`TerminalAdapter`; storage, HTTP transport, routing, configuration and clients are
separate modules. Copilot extension code uses its host-provided SDK rather than
bundling or patching Copilot.

The message view separates four responsibilities: `web/lifecycle.js` coordinates
document presence and activation; `web/connection.js` owns the WebSocket and
liveness probes; `web/composer-layout.js` measures a temporary off-flow textarea;
and the timeline owns reading/follow anchors during viewport layout transactions.
Measuring the composer never shrinks the live input first, and unchanged sizes
do not trigger geometry writes. Data synchronization remains independent of
whether the conversation is currently rendered.

The intended `abr connect` responsibility is server-managed, persistent platform
connections (Feishu, Teams and other messaging platforms). Those connectors are
not implemented in this web-focused release. The existing CLI `connect <session>`
is a legacy terminal client, not a platform connector; Web does not depend on it.

Sessions are scoped by machine and adapter, with an explicit binding generation.
Every command carries its session ID, generation and idempotency ID. Reusing an ID
for different work fails. Command claims and delivery receipts remain durable;
conversation bodies do not. Acknowledging a lightweight activity hint is not a
claim that Copilot has flushed the corresponding native history record.

The daemon reads `$COPILOT_HOME/session-state/<native-session-id>/events.jsonl`
(`~/.copilot` by default) on demand. The server forwards authenticated history
requests to the owning daemon and does not maintain a second history or full-text
index. User/assistant messages, user-message navigation, search and tool details
use the same native source. Indexes and decoded pages are bounded in-memory
working data. Copilot's private on-disk format can change between releases;
unsupported or unreadable records must produce explicit errors rather than a
fabricated transcript.

Large native JSONL records stream through a bounded parser instead of blocking
history at a whole-record size ceiling. Small-record buffering is capped at
256 KiB; larger values use 8 KiB parser chunks and bounded retained fields, even
when record headers occur after the large payload. Public message text is limited
to 65,536 characters and tool fields to 16,384, with explicit truncation metadata.
A reply is capped at 640 KiB, so a page can contain fewer records than requested.
Malformed JSON or nesting deeper than 256 levels is reported explicitly;
incomplete final records remain uncommitted until their newline arrives.
Active source/watch state and integrity guards remain bounded in memory.
Repeated identical empty syncs reuse only their cursor metadata while the source
epoch, complete-prefix digest and validated file state still match. New content
or a changed query follows the normal read path; no conversation text is cached
for this optimization.
The interactive CLI carries the native epoch between reads and requires an
explicit reconnect if the source changes, rather than mixing sequence spaces.

Live terminal reads use `GET /api/sessions/:id/terminal?generation=...`.
The server routes the read to the owning daemon, which validates the binding and
uses its adapter's read-only operation. Successful responses contain `sessionId`,
`generation`, `content`, `capturedAt` and `truncated`; content is bounded to 65,536
characters. These request/response frames are not journal events, search data or
command receipts. Short-lived cache entries and in-flight reads are bounded and
scoped to the exact session generation.

The extension sends lightweight activity/metadata hints, not conversation bodies.
Reconnect restores inventory and triggers native-history reconciliation, not
replay of an old abr event journal. Unflushed native records, removed files and
history rewritten by Copilot cannot be recovered from abr. A stopped Copilot
session can still be read when its daemon is connected and its native files exist.

`queued` means the bridge queued a command. `accepted` means the backend accepted
the input, not that Copilot completed the task. `delivery_unknown` means the
bridge cannot prove whether delivery occurred; it must not blindly repeat that
work. Remote permission approval is intentionally not implemented: use the local
Copilot UI when a permission request is displayed.

## Configuration and trust boundaries

Configuration and lightweight private metadata live in `~/.config/abr/`, or `$ABR_HOME`.
Configuration contains separate daemon/server tokens and is created with mode
`0600`; the containing directory is created with mode `0700`.
When using a custom `ABR_HOME`, launch Copilot with that same environment variable
so its extension finds the same local daemon configuration.

This MVP is **single-owner**, not a multi-tenant authorization service. A server
token grants access to all sessions registered with that server; do not share it
with untrusted users. Platform adapters for email, Feishu, Teams and WeChat are
not part of this initial implementation.

For another machine:

```sh
abr daemon --server https://bridge.example --token-file /private/server-token
```

Initialize abr on the server host and run `abr server --host 127.0.0.1 --port 7789`
behind a TLS reverse proxy. Serve the Web UI and API from the same HTTPS origin;
the browser automatically uses that origin and WSS, with no key in the URL or
cross-origin API configuration. A proxy example is provided in
[`deploy/nginx.conf.example`](deploy/nginx.conf.example); use your actual domain
and trusted certificate, and keep port 7789 private behind the proxy.

Provision the remote server's token to the daemon using a private `0600` token
file or your secret manager. Use that server token to sign in to its Web UI once;
browser storage retains only the opaque HttpOnly cookie, never the API token.
TLS encrypts the key and traffic **in transit**. The local abr configuration is
permission-protected, **not encrypted at rest**; use encrypted storage or a host
secret manager where required. Do not store a ciphertext next to its decryption
key and treat it as added protection. Future third-party platform keys belong
on the server, not in the Web UI.

`ABR_SERVER_TOKEN` can also supply the upstream/client token. Remote connections
require HTTPS/WSS. Non-loopback server binding requires `--allow-remote` and a
trusted TLS reverse proxy. Do not expose the daemon or native tmux/herdr sockets.
The daemon intentionally does not offer a non-loopback opt-in CLI flag.

Conversation content may contain confidential source code. It remains in
Copilot's native files and passes through the configured bridge only when queried.
abr does not write conversation bodies, tool detail copies or history search
indexes to disk. Necessary pending command payloads remain durable until their
delivery is resolved; settled commands retain identity fingerprints and receipts
rather than duplicate prompt bodies. Native files are never modified by abr.

Older abr databases can still contain large conversation, terminal and FTS copies.
After stopping **both** abr services, explicitly remove those obsolete copies:

```sh
abr storage compact --drop-history
```

This permanently discards history that exists only in abr. It preserves machine
and session metadata, command identity/receipts and browser sign-ins, and never
touches Copilot's native files or abr configuration. The maintenance command
requires SQLite exclusive locks on both databases, rejecting busy databases
(including idle WAL connections), symlinked paths and unrecognized tables. It
holds the original database locks through replacement and
builds and checks a small metadata-only replacement before atomically replacing
each database, so deleting rows does not leave a multi-gigabyte empty SQLite file.

## Development and progress

```sh
npm run check
npm test
npm run test:browser
node scripts/benchmark-events.mjs --events 100000
```

Unit and service tests use Node's built-in runner. Browser tests use Playwright
with an isolated local fixture server and synthetic sessions, never the running
user's agents or credentials. If Chromium is missing, install it with
`npx playwright install chromium`. Browser screenshots and failure traces are
written to the ignored `test-results/` directory.

The benchmark writes timestamped JSON to `benchmark-results/`; set
`ABR_BENCHMARK_DIR` to keep results elsewhere. It measures transactional bulk
ingestion and warmed storage-query latency, not network or model latency.
The browser workload separately measures opening a 100,000-event conversation,
page switching, active scrolling and mounted DOM rows. Measured results and workload
differences are recorded in `report.html`, not advertised as universal limits.

The first startup after a projection upgrade rebuilds derived indexes in bounded
pages. Startup time depends on journal bytes and text diversity, not just event
count; large terminal journals can take longer than the synthetic workload.
Raw journals, recovered details, command receipts and browser sessions are
retained. Later starts reuse the durable indexes.

Protocol fixtures are not live Copilot model executions. `report.html` records implementation progress and observed results
during the requested thirty-minute window; it distinguishes fixture coverage from
actual live extension connections.
