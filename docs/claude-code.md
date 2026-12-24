# Claude Code interactive sessions

This is an opt-in, local Unix integration for the [Claude Code 2.1.341
Mods API](https://github.com/anthropics/claude-code/blob/v2.1.341/mods/types/claude-code.d.ts).
The terminal owns the session. No process search, terminal capture, alternate
writer, API key or new TCP listener is involved. Only install it for a trusted
single-user account: erga clients can submit input and answer tool requests as
that user. A process running under the same OS account is inside that boundary.

## Install and remove

Run `erga ext auto on` once before starting the erga daemon to manage both
Claude Code and [Codex](codex.md). Start **`claude`** normally or run
`/reload-plugins` in existing terminals. Check `claude plugin list` for
`erga@skills-dir`. No shell alias or model configuration is needed.

At startup erga links `skills/erga` under the user's Claude config directory
to a versioned copy of the bundled Mod in the private erga home. It refreshes
its own link on upgrades and leaves unrelated skills and manual installations
alone. `erga ext auto off` removes only that link at the next daemon start.
Use the same `CLAUDE_CONFIG_DIR` and `ERGA_HOME` for both processes if customized.
The Mod also recognizes `ABR_HOME` and the legacy `~/.config/abr/config.json`.

### Manual installation

To manage the Mod yourself instead of using automatic mode:

1. Use matching builds of erga server, web and daemon. Set `ERGA_CLAUDE=1` on
   the **daemon** at startup. The default is off. Give Claude and the daemon
   the same absolute `ERGA_HOME` and, if customized, `CLAUDE_CONFIG_DIR`.
   Keep `ERGA_HOME` owned by you, mode 0700, and the full `claude.sock` path
   within 100 bytes. The daemon creates this socket with mode 0600.
2. From the checkout or installed `erga-cli` package root, copy the complete
   plugin, including `.claude-plugin`, into an **unused** user plugin folder:

   ```sh
   root="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
   mkdir -p "$root/skills" &&
     mkdir "$root/skills/erga" &&
     cp -R extensions/claude/. "$root/skills/erga/"
   claude plugin list
   ```

   Check `erga@skills-dir` is loaded. Do not overwrite an existing skill.
   `claude plugin disable erga@skills-dir` and `claude plugin enable erga@skills-dir`
   toggle this installation. Apply changes with `/reload-plugins` in each
   terminal. erga never enables a plugin or trusts a project on your behalf.
   For a single new terminal instead, use `claude --plugin-dir "$PWD/extensions/claude"`.
3. Start `claude` normally, or use `/reload-plugins` in an existing terminal.
   Accept only the plugin permissions you intend to grant. Check
   `erga session list --json` for `machine:claude:<native-id>` and confirm
   the exact ID, generation, directory and capabilities with `erga session info`.
   A second Mod instance cannot take over a live binding. After unload or loss
   of heartbeat allow about six seconds for the old binding to expire.
4. To remove it, move the installed `erga` directory out of `skills`, then
   `/reload-plugins`. Unset `ERGA_CLAUDE` for the daemon's next start. Closing
   erga never aborts Claude. Do not remove a socket while its owner is running.

## Behavior and limits

- `session.start` attaches interactive local terminals only. `session.id()` is
  checked on delivery; `/clear`, resume and plugin unload invalidate old work.
  No headless/SDK, hosted or remote workspace support. A missing transcript
  path or host policy blocking the Mod or socket prevents attachment.
  There is no terminal fallback.
- erga does not use `ANTHROPIC_BASE_URL` or Claude's `dataRules` labels to
  decide whether to connect. Even when labels such as `zdr` or `hipaa` are
  present, authenticated erga clients can read public messages and respond
  to supported requests. Enable the integration only where sharing is permitted.
- erga reads newline-committed records from the main
  `projects/<project>/<session-id>.jsonl` reported by the Mod. A missing file
  is not empty history. A rewrite resets pagination. The live preview follows
  the latest 8,192 characters of a step, with an ellipsis when the beginning
  has scrolled out. It is neither indexed nor persisted. Use **Previous part**
  and **Next part** for a long recorded message. Only the selected part stays
  in the message cache. Searches scan later parts without a disk text index.
- To allow read-only history after detach, set `ERGA_CLAUDE_OFFLINE=1` on
  the daemon **before** attaching. The default is off. Only sessions already
  registered with this daemon instance qualify, and only while the file
  still matches the identity, size and change time observed while attached.
  If it changed or the daemon restarted, reconnect the Mod. erga neither
  scans Claude's projects nor loads another session to make it visible.
- Inline PNG, JPEG and WebP user images are read by event, sequence and
  original image index, including the 17th image and later. Remote URLs and
  arbitrary file references are never fetched. Unsupported or missing images
  and images over 16 MiB are noted without renumbering the remaining images.
  Reads use at most 448 KiB per chunk. Invalid headers, dimensions over
  16,384 per side or over 24 million pixels prevent preview. A record over
  the parser's metadata or nesting budget returns an explicit error.
  `erga ext details on` opts this machine into on-demand tool details for
  Copilot, Claude and Codex; `erga ext details off` disables new reads.
  This can expose source code. Oversized inputs, ambiguous calls and unsafe
  values may be unavailable. No private thinking, child transcripts or
  persistent tool-detail archive. Redaction is best effort, not DLP.
- `prompt.submit` uses `asUser: true`, `wait: false` for immediate (next step
  if busy), `wait: true` for enqueue. Plugin-origin input is not a keyboard
  submission; no `@file` expansion or slash commands. There is no native
  message UUID in this response. `accepted` means entry, not task completion.
  While a prompt is waiting to enter, the Mod reports its ID on heartbeats.
  There is no fixed prompt deadline while that ID remains active. A missing
  ID for 10 seconds (30 seconds for older Mods without ID reporting) means
  delivery is unknown, not canceled. On detach, unsent work is rejected and
  unconfirmed submissions become unknown. Neither is automatically resent.
  Stop uses `turn.abort` only for the observed main turn. Remote Stop requires
  a server and daemon that support the timing handshake. The daemon checks the
  remaining server budget once and deducts the full check round trip using its
  own monotonic clock. Missing, mismatched or expired timing information rejects
  an unsent Stop. If the server connection drops before the daemon receives
  confirmation, the daemon rejects the Stop. Once confirmed and queued, it can
  still reach the Mod once during a server disconnect or after reconnect, but
  only for the original turn and generation before the original deadline.
  `delivery_unknown` does not cancel or retry it. A local daemon request uses
  its own deadline. No model changes, fork, launch,
  Teams or Copilot-specific inspection.
- Only new root `classic.PermissionRequest` hooks not already decided below
  the Mod can be answered. The exact request, generation and fingerprint are
  required. Only allow once or deny; no rule updates. Oversized, redacted,
  canceled or offline requests stay local. A pending hook waits up to 60 seconds
  for erga; on timeout normal Claude handling continues. A receipt is not
  evidence the tool ran or that a competing local decision lost.
  The client reads bounded batches; resolving requests reveals the next batch.
  The daemon records one-way digests of the request UUID and, when supplied,
  the Mod's serial number, scoped to the exact session and Mod instance.
  Rebinding the same instance does not reopen a request. A first delivery
  may arrive out of order. The replay check stores no tool input, decision or
  token and does not load past requests into memory. A failed claim stays local.

## Reading a recorded message

```sh
erga session event "$session" "$event" --sequence "$sequence" --history-epoch "$epoch" --json
erga session event "$session" "$event" --sequence "$sequence" --history-epoch "$epoch" --offset "$next" --json
```

Use `event.data.nextContentOffset` or `previousContentOffset` from the reply.
Offsets refer to UTF-16 source positions, not the length of the redacted text.
Keep the same event ID, sequence and epoch. Stop when there is no next offset.
Claude reads 32,768 code units per part, adjusting for split surrogate pairs.
Restart from the current history after `history_changed`.

## Native API boundaries

The [2.1.341 declarations](https://github.com/anthropics/claude-code/blob/v2.1.341/mods/types/claude-code.d.ts)
distinguish native support from what this adapter exposes:

- `session.model()` and `session.usage()` supply the current model and observed
  context tokens/window. erga does not request a paid context breakdown.
- `session.messages({ id })` can read saved project sessions since compaction.
  erga does not import arbitrary IDs. `session.load` changes the terminal's
  conversation; it is not a read-only history API.
- `command.list` and `command.run` exist but are not wired here. Future slash
  support must recheck advertised commands, never simulate them as prompts,
  and return public text only. Model switching, branch/rewind, background
  launch, nested agent control and Teams are not implemented for Claude.
- `PromptSubmitAttachment` describes engine-owned media handles. The public
  `prompt.submit` API does not provide a way to inject arbitrary image bytes.
  Images can be read from history, not sent by this adapter.

## Reproduce without a model

From an isolated source copy with Node 22.13+, dependencies and Claude Code
2.1.341, use a temporary home for the official plugin tests:

```sh
work=$(mktemp -d)
cp -R extensions/claude "$work/mod"
cp -R test/claude "$work/mod/tests"
(
  export HOME="$work" CLAUDE_CONFIG_DIR="$work/.claude" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
  claude plugin validate "$work/mod"
  claude plugin test "$work/mod"
)
npm run check
npm run build && npm run build:test
ERGA_TEST_CLAUDE_WAIT=1 node --test dist/test/claude.test.js dist/test/history-services.test.js
npm run test:browser -- test/browser/message-read-state.spec.mjs test/browser/native-adapters.spec.mjs
```

The official runner uses a simulated engine; Node tests exercise real local
transports with synthetic sessions. Playwright uses desktop and emulated touch
fixtures. These are **not** an interactive terminal or production model test.
For separately authorized manual acceptance, compare the native ID before and
after reload, send distinct markers from each side and check each appears once.
While busy, compare immediate vs queue, stop and continue. Race a harmless
one-time permission against its terminal reply; check no saved rule is added.
Disconnect and reconnect erga, verify the terminal survives, the generation
changes and no old command or approval repeats. Check a parallel Copilot and
shared Codex session for cross-delivery.
