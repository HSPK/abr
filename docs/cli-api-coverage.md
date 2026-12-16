# CLI and public API coverage

The inventory below covers `src/http/http.ts`, the workspace union, command union,
inspection/interaction schemas, and browser/daemon transports. “Before” refers
to the CLI before this change. All new commands offer human-readable output and
`--json`; resource groups inherit `--server`, `--local`, `--token-file`.
Teams is server-only and inherits `--server`, `--token-file`.

| Stable user capability / server API | Before | CLI now |
| --- | --- | --- |
| Session inventory: GET `/api/sessions` | list/info | `session list/info` (unchanged) |
| Machine inventory, including zero-session hosts: same inventory | missing | `machine list` |
| Prompt, slash command, interrupt: POST `/api/commands` | send/interrupt | unchanged; `session send-images` adds PNG/JPEG prompts |
| Command delivery state: GET `/api/commands/:id` | missing | `session receipt`; excludes pending payload/fingerprint |
| Batch native extension reload: POST `/api/sessions/extensions/reload` | missing | `session extension reload <sessions...>` or `--all [--machine ...]`; exact generation, idle sessions only |
| Background new session: workspace `session-open` | missing | `session create <machine> [--cwd ...]` |
| Native fork: workspace `session-fork` | missing | `session fork <session>`; exact source generation, original unchanged |
| Launch availability/default root/managers/fork support: `session-capabilities` | missing | `session launch capabilities <machine>` |
| Read/write default launch target: `session-capabilities` / `session-launch-settings` | missing | `session launch settings <machine>`; updates require `--revision` |
| Exact Herdr session / Space enumeration: `herdr-sessions`, `herdr-workspaces` | missing | `session launch herdr-sessions/herdr-workspaces` |
| Per-launch tmux isolated/shared socket/session | missing | create/fork `--tmux-mode`, `--tmux-socket`, `--tmux-session` |
| Per-launch Herdr existing/new session, existing/new Space and new tab | missing | create/fork `--launcher herdr`, `--herdr-session`, `--herdr-new-session`, `--herdr-space` or `--herdr-new-space`, `--herdr-tab` |
| Workspace host/root/shell/terminal inventory: workspace `info` | missing | `machine workspace info`, `machine terminal list` |
| Directory paging/filter/order/hidden/revision: `directory` | missing | `machine file list` |
| File support: `file-capabilities` | missing | `machine file capabilities` |
| Bounded text/binary detection: `file`, `file-document`, `file-window` | missing | `machine file read [--document \| --line N]` |
| Original file bytes: `file-serve` | missing | `machine file download --output ...`; bounded chunks, pinned revision, exclusive local creation |
| File content search/cancel: `search`, `search-cancel` | missing | `machine file search/cancel`; regex/case/hidden/glob; optional preselected `--id` allows cancellation from another client |
| Independent PTY lifecycle: `terminal-open`, `terminal-close` | missing | `machine terminal open/close`; explicit cwd and dimensions |
| Native history: GET `/api/sessions/:id/events` | client helper only | `session history`; bounded single-page after/before/tail, snapshot, epoch |
| Human-message index: GET `.../user-messages` | missing | `session messages`; same explicit paging |
| Native text search: GET `.../search` | missing | `session search`; same explicit paging |
| Full event and explicit tool detail: GET `.../events/:event`, `.../tool-calls/:tool` | missing | `session event/tool`; epoch and disambiguating identifiers |
| Live advertised todos/schedules/tasks/quota/MCP/LSP/skills/context/models/accounts: GET `.../inspect` | missing | `session inspect <session> <kind>` |
| Pending human requests: GET `.../interactions` | missing | `session requests` |
| One-shot permission/question/form response: POST `/api/commands` kind `respond` | missing | `session respond --fingerprint ... --response '{...}'`; rechecks exact pending request |
| Display name/tags: PUT `.../annotations` | missing | `session annotations`; explicit revision for updates |
| Session/project stars: GET inventory, PUT `/api/favorites` | missing | `session stars/star`, `machine stars/star`; `--off` removes |
| Teams state/accounts: GET `/api/teams`, `/api/teams/accounts` | check aggregation only | `conn teams status/accounts` |
| Teams connect/disconnect: POST `/api/teams` | missing | `conn teams connect <session> [--account ID]`, `disconnect`; revision-bound, no Azure default changes |
| Teams health/send: GET `/api/teams/check`, POST `/api/teams/send` | check/send | unchanged |

## Batch extension reload

`POST /api/sessions/extensions/reload` is available on both the server and local
daemon, with the same authentication and browser same-origin rules as command
submission. Send `Content-Type: application/json`:

```json
{
  "targets": [
    {
      "commandId": "<fresh client-generated UUID>",
      "sessionId": "<full session ID from inventory>",
      "generation": "<generation from the same inventory snapshot>"
    }
  ]
}
```

The entire request is validated before submission: 1–64 unique sessions and
unique command IDs, with no extra fields. Targets are processed independently
and in order through the existing durable command pipeline, using the native
`/extensions reload` control. There is no global transaction or automatic retry.
Only two batches per service can be active; new submissions stop after the
batch deadline or HTTP disconnect.

The response is `{ "results": [...] }`, in request order. Each item retains
`commandId`, `sessionId` and `generation`, plus one of:

- `status: "submitted"` with a normal `receipt`; this may still be queued,
  rejected or unconfirmed, and does not prove which version is loaded.
- `status: "not_sent"` with an `error`, for example an offline, busy, stale or
  unsupported target. No new command was dispatched for that item.
- `status: "unconfirmed"` with an `error` when submission cannot be confirmed.
  Query `abr session receipt <commandId>`; do not generate a replacement command.

The extension durably claims the command before entering
`session.rpc.extensions.reload()`. Reload can terminate its own connection before
returning a receipt; a new generation and the loaded `extensionVersion` in
`abr session info` are the observations to check after reconnect. Reusing the
original command ID never repeats the native invocation, including after reload.
The operation reloads every extension in the selected session, not only abr; it
does not restart Copilot, approve interactions, or send a model prompt.

Install/update extension files on each machine first. Legacy abr sessions
without this advertised control require a one-time native extension reload.
Neither machine processes nor tmux panes are searched or manipulated to bypass
that bootstrap requirement.

## Agent access to a Space selection

The owner selects nodes and a connected Copilot session **and generation** before
creating a handoff. The handoff UUID identifies that selection; it is not a
bearer credential. Creating a grant does not itself send a prompt. The selected
session can use the native `abr_space_read` and `abr_space_apply` tools; these
do not use owner CLI credentials. The read returns scoped structured nodes and
links. The write takes the read revision, a unique request UUID and a batch of
`add`, `update` or `link` operations. An agent can ask the owner for a decision
on a work item with `status: "decision"` and 2–8 `decisionOptions`. Only the
owner can answer; the agent must leave pending decisions open.
The write returns a revision receipt, not the
entire Space. If the reply is lost, read again; do not generate a replacement
request just to retry.

The extension connects to its loopback daemon. The daemon must connect to the
server over loopback or TLS; remote plaintext daemon links do not advertise
Spaces. Both services must support the Space protocol. Use `abr ext
update` (or `abr ext install` on first install) and reload the target session's
extensions to load abr extension 0.1.36 or later. A reload changes the session
generation and requires a new handoff. Grants expire after one hour and can
also be revoked by the owner. This flow has no agent shell/CLI fallback:
an ordinary shell cannot prove it is the selected SDK session. The scoped tools
do not list other Spaces, choose sessions, enqueue prompts, or start processes.
Calls attributed by the SDK to a child agent are rejected. The trust boundary
is the selected session/generation; older SDKs may omit child attribution.
This is an application-level boundary, not OS isolation from an agent separately
allowed to run arbitrary shell commands as the abr owner. Protect owner config
and credentials with the host's sandbox/account permissions.

## Deliberately not exposed as direct CLI commands

| API / transport | Reason |
| --- | --- |
| `/health` persistence details | Service diagnostics; use existing server/daemon status, not a public persistence dump |
| `/api/auth/login`, `/api/auth/session`, `/api/auth/logout` | Browser HttpOnly-cookie lifecycle; CLI already uses bearer credentials |
| `/api/sessions/:id/avatar` | Browser image proxy bound to recorded identity; session metadata already includes the user |
| Local file links and automatic workspace `asset` | Links open the built-in file browser with sandboxed previews and scoped relative assets; CLI reads/downloads original files instead |
| `/api/sessions/:id/images/:event/:index` | Native message-image rendering/recovery protocol (including pending backward scan), not a separate user action; no private image decoding wire command |
| `/api/sessions/:id/user-overview`, `user-window` | Virtual message-rail sampling/geometry; `session messages/search` provide user-facing history access |
| `/api/sessions/:id/sync`, `bootstrap`, browser change WebSocket | Browser composite hydration/invalidation; CLI uses explicit paged history without an automatic poll/tail loop |
| `/api/sessions/:id/terminal` | Server explicitly rejects it (legacy captured terminals removed) |
| Machine terminal WebSocket attach/input/resize/ack/detach | Interactive browser transport with flow-control/DOM lifecycle, not stable standalone HTTP actions; CLI exposes independent terminal inventory/open/close, not captured Copilot terminals |
| Daemon registration, upstream workspace/history/inspection/interaction requests, extension reports, receipt replay/claims | Internal exact-binding RPC and durable delivery implementation; never raw CLI commands |
| Focus workbench (`GET /api/focus`, `POST /api/focus/{operations,coordinator,sync}`) | Browser or authenticated owner HTTP. Mutations require an exact `baseRevision` and UUID `requestId`. No CLI subcommand. |
| `abr_focus_read`, `abr_focus_evidence`, `abr_focus_propose` | Native tools for the enabled coordinator session and generation only. Evidence is bounded; proposals remain pending until the owner acts. |
| Static UI/PWA/font/terminal-surface assets | Presentation resources, not operations |

Receipts do not mean task completion. A background launch returns request UUID,
machine ID, native UUID and full session ID before the extension necessarily
registers. Attach shell strings are omitted from both output modes. Command
receipts omit pending prompts, images, interaction answers and private fingerprints.
Network/5xx/invalid mutation responses report an unconfirmed outcome with no
automatic retries; check inventory or a command receipt before further action.
Settings and annotations require an explicit expected revision and never retry
conflicts. File previews and search results preserve truncation/partial metadata.
