# CLI and public API coverage

The inventory below covers `src/http/http.ts`, the workspace union, command union,
inspection/interaction schemas, and browser/daemon transports. “Before” refers
to the CLI before this change. All new commands offer human-readable output and
`--json`; resource groups inherit `--server`, `--local`, `--token-file`.
Teams and project planning are server-only and inherit `--server`, `--token-file`.

| Stable user capability / server API | Before | CLI now |
| --- | --- | --- |
| Session inventory: GET `/api/sessions` | list/info | `session list/info` (unchanged) |
| Machine inventory, including zero-session hosts: same inventory | missing | `machine list` |
| Project targets from session inventory | missing | `project list`; exact `--machine` and `--cwd` |
| Project plan: GET/PUT `/api/project` | browser only | `project info/update/note/activity`, `milestone list/info/create/update/delete`, `issue list/info/create/update/comment/delete`; revision-checked writes |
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
| Optional Bot and Graph bridge: POST `/api/teams/bridge` | missing | `conn teams bridge status/history/send/draft/drafts/approve/reject/receipt`; `login` runs only on the server host. See [setup](teams-bridge.md). |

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
  Query `erga session receipt <commandId>`; do not generate a replacement command.

The extension durably claims the command before entering
`session.rpc.extensions.reload()`. Reload can terminate its own connection before
returning a receipt; a new generation and the loaded `extensionVersion` in
`erga session info` are the observations to check after reconnect. Reusing the
original command ID never repeats the native invocation, including after reload.
The operation reloads every extension in the selected session, not only erga; it
does not restart Copilot, approve interactions, or send a model prompt.

Install/update extension files on each machine first. Legacy erga sessions
without this advertised control require a one-time native extension reload.
Neither machine processes nor tmux panes are searched or manipulated to bypass
that bootstrap requirement.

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
| Project documents, resource links, images and appearance | Edit in the browser. CLI plan edits preserve existing documents, resources and images on retained issues. |
| Static UI/PWA/font/terminal-surface assets | Presentation resources, not operations |

Receipts do not mean task completion. A background launch returns request UUID,
machine ID, native UUID and full session ID before the extension necessarily
registers. Attach shell strings are omitted from both output modes. Command
receipts omit pending prompts, images, interaction answers and private fingerprints.
Network/5xx/invalid mutation responses report an unconfirmed outcome with no
automatic retries; check inventory or a command receipt before further action.
Settings and annotations require an explicit expected revision and never retry
conflicts. File previews and search results preserve truncation/partial metadata.
