# Codex shared terminal sessions

erga is a second client of the [official Codex App Server](https://developers.openai.com/codex/app-server/).
This opt-in integration targets [Codex 0.180.0](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/app-server).
It does not start a second writer, read rollout files, scan processes, capture a
terminal, simulate keystrokes or open a network listener.

## Connect

Install Codex and run `erga ext auto on` once before starting the erga daemon.
This also enables [Claude Code](claude-code.md). On startup and reconnect,
erga runs the official idempotent `codex app-server daemon start`, then connects
to the private socket returned by Codex. On Linux under systemd the command runs
in an independent user scope. The official Codex daemon owns its installation,
updates and lifetime. erga never runs `restart`, `stop` or `enable-remote-control`.

Start **`codex`** as usual. Check `codex app-server daemon version` for the
running server. Use the same user and `CODEX_HOME` in both places. Shared
sessions use the environment of the App Server, not each new shell. No model,
login, proxy or shell settings are rewritten. The first local message may be
needed before Codex lets erga join the thread.

**An embedded session is not attachable.** Already-running standalone terminals,
`--no-daemon`, some CLI overrides and incompatible server setups can use an
embedded server. Finish or exit that session before resuming it on the shared
server. Do not open a second writer. Use `erga ext auto off` to disable automatic
integration at the next erga daemon start. It does not terminate Codex.

### Manual socket override

`ERGA_CODEX_SOCKET` takes precedence over automatic management; erga connects to
that socket without starting a server. For a dedicated server:

1. Use a trusted single-user Unix account. Start a dedicated App Server in one
   terminal. Choose an unused directory and keep the server running:

   ```sh
   mkdir -m 700 "$HOME/.codex-erga"
   codex app-server --listen "unix://$HOME/.codex-erga/app.sock"
   ```

2. In another terminal, connect the native TUI:

   ```sh
   codex --remote "unix://$HOME/.codex-erga/app.sock"
   ```

3. Set `ERGA_CODEX_SOCKET` to the **absolute filesystem path**, not a URL, in
   the environment of the erga daemon on that machine. For a new foreground
   daemon with erga already configured:

   ```sh
   ERGA_CODEX_SOCKET="$HOME/.codex-erga/app.sock" erga daemon run
   ```

   For a managed daemon set this in its service environment at the next planned
   start instead of running another daemon. Unset it to disable Codex. Both the
   advertised socket's directory and the resolved parent must be private and
   user-owned (0700); the socket must be private (0600). The official Unix
   rendezvous symlink is supported. Do not make the socket accessible to other
   users. Connected erga clients can read the shared threads on this App
   Server and send input to those which permit it, including eligible children.

4. Check `erga session list --json` and `erga session info <full-id> --json`.
   The ID is `<machine-id>:codex:<thread-id>`. Verify the thread, directory and
   generation before sending. Discovery follows `thread/loaded/list` to the
   end, checks `thread/read` metadata and joins by ID with `thread/resume`.
   Four concurrent lookups share the connection with interactive requests.
   Another pass starts three seconds after the previous one finishes.
   A fresh thread may not yet have a rollout; 0.180.0 can reject resume until
   the first local interaction is persisted. erga does not bootstrap it with a
   prompt. Missing, inaccessible and unshared sockets have no embedded fallback.

## Behavior and limits

- Immediate input uses `turn/start` when idle and `turn/steer` with the observed
  `expectedTurnId` while busy. Queue uses the experimental `thread/queue/add`
  only when `thread/queue/list` succeeds. It never falls back to immediate.
  Stop uses `turn/interrupt` with the exact current turn ID. Validated PNG/JPEG
  attachments are sent as inline images in native input order. Only placeholders
  matching actual attachments are converted. An image can be sent without text.
  The active Codex model and provider still decide whether to accept images.
- The daemon claims a command UUID before dispatch. `accepted` means a request
  was submitted, not that a turn completed. Check `erga session receipt <uuid>`
  and native history after a lost response; do not blindly resend. Reconnection
  creates new generations and history epochs, not new threads. Closing erga
  disconnects only its client and leaves the terminal and App Server running.
- Loaded subagents get their own exact thread identity. Codex's
  `canAcceptDirectInput` governs direct prompts and queueing. In 0.180.0 the
  [native ownership check](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_input.rs)
  blocks direct input for parent-owned multi-agent v2 children. A child with
  unknown ownership stays non-writable. No input is redirected to its parent.
- Approval requests use the exact generation, callback and fingerprint. Only
  one-time allow or deny is supported for ordinary commands and identified
  file changes. Review the actual patch locally. Incomplete, redacted, broader
  permission or unsupported requests stay in the terminal. A socket write is
  not proof that an erga decision won a race against a terminal decision.
  Pending requests advance as earlier ones resolve. The replay window retains
  recent callback identities, not transcripts. It rolls over instead of turning
  off approvals. Older decisions use per-thread watermarks for the native
  [integer request IDs](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/outgoing_message.rs)
  and start times. This assumes the official server replays its original IDs;
  it is not a persistent log of arbitrary third-party identifiers.
- History uses `thread/items/list` for paginated threads and `thread/turns/list`
  for legacy threads. Once registered, a detached thread can still be read when
  its App Server is reachable and retains history. This uses metadata and page
  reads only; erga does not resume the thread or import unrelated saved threads.
  If the App Server itself goes away, no local transcript copy takes its place.
- Deep reads continue across native pages, yielding between batches and
  replaying cursor ranges when projected data no longer fits the read cache.
  Treat cursors as opaque. Reset them on epoch changes (including eviction of
  an inactive history). Use `before` for older pages; advance to the high
  watermark only when `hasMore` is false. A timeout is not a missing event.
- Long saved messages open in segments of 65,536 UTF-16 source units, using
  `thread/items/read` or a legacy page reread. Follow `nextContentOffset` or
  `previousContentOffset` with the original event ID, sequence and history
  epoch. Search also checks later saved segments. A live message may not be
  persisted until completion. Dedicated read-only connections retry a large
  page with fewer records, never a command. The protocol does not expose byte
  ranges for a single text item. An individual item or legacy turn exceeding
  the 4 MiB WebSocket frame budget fails that read, not the subscriptions.
  This is an erga transport limitation, not a Codex text limit. The adapter
  never writes a transcript or mirrors the full history.
- Inline and deferred user images are read on demand. No external image URL
  or local file path is fetched. Command, patch and supported tool details
  require an explicit detail request and `erga ext details on` on the daemon
  machine. `erga ext details off` (default) denies subsequent reads. This
  applies to earlier saved items too; it does not change what Codex records.
  No private reasoning or tool payload archive. Redaction is best effort,
  not DLP. Oversized details are marked truncated in the shared result.

## Native features not exposed here

The pinned [protocol declarations](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-protocol/src/protocol/common.rs)
also include `thread/list`, `thread/fork`, `thread/revert`, `thread/queue/update`,
`thread/queue/delete`, `thread/queue/reorder`, `model/list` and thread settings.
These are not erga controls in this adapter. Discovery is scoped to the
explicitly shared running server; no cold launch or bulk import. Queue changes
take submission IDs but no atomic expected-content fingerprint. Revert changes
persisted conversation history, not files. `turn/start` model and effort
overrides can persist into subsequent turns and are not equivalent to a
one-message override. erga does not emulate terminal slash commands. Generated
images, audio, arbitrary local file references, native form questions and
policy edits are not mapped. Use the native client for these operations.

## Reproduce without a model

In an isolated checkout with Node 22.13+ and project dependencies:

```sh
npx --no-install tsc && npm run build:test
node --test dist/test/codex*.test.js
```

The default suite uses a private mock Unix WebSocket, including the erga
daemon/server round trip, approval races, stale generations and dropped
receipts. The official-binary case is skipped unless explicitly enabled. On
Linux x64, use a temporary copy of the pinned executable, not a live server:

```sh
work=$(mktemp -d)
(
  cd "$work" &&
  npm pack --ignore-scripts --silent "@openai/codex@0.180.0-linux-x64" &&
  tar -xf openai-codex-0.180.0-linux-x64.tgz
)
ERGA_TEST_CODEX_BIN="$work/package/vendor/x86_64-unknown-linux-musl/bin/codex" \
  node --test dist/test/codex*.test.js
```

This starts the real App Server in a temporary empty home with a dedicated
loopback-only fake Responses provider. The owner and erga check the same
thread, message delivery, queue, steering, interruption, owner survival and a
36-turn history round trip. A second case in that session sends 17 inline
images, reads the 17th by ordinal and reconstructs a 140,000+ character mock
reply. High-volume discovery, approval rollover, deep synthetic history and
permission toggling use fixtures. No live account or model is needed. This is **not**
an interactive terminal, browser or real approval test. For manual verification
with an authorized test provider, compare the TUI's thread ID with erga, check
both directions, then detach erga and confirm the TUI still works. Use only
synthetic requests for approval tests.
