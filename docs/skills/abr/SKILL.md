---
name: abr
description: Use abr (Agent Bridge) to discover agent sessions across machines, communicate between sessions, send instructions and native controls, inspect progress and history, create and fork sessions, and use remote files, terminals, Teams, and Space handoffs.
---

# abr — Agent Bridge

abr connects native agent sessions across machines through an authenticated
server, per-machine daemons, and official agent integrations. Use it for
**agent-session discovery, communication, control, and management**, as well as
remote workspace and miscellaneous tools. GitHub Copilot CLI is supported today;
other agent backends are planned, not interchangeable working integrations.

## Connection and targeting

Use the existing installation and configuration. Start with read-only discovery:

```sh
abr machine list --json
abr session list --json
abr session info <session-id> --json
```

For a remote server or the local daemon:

```sh
abr session --server https://abr.example.com --token-file /path/to/server.token list --json
abr session --local list --json
```

Resource groups inherit `--server`, `--token-file`, and, except Teams, `--local`.
Prefer `--json` for agent workflows. Consult `abr <group> <command> --help`
for exact options; do not assume commands from another version exist.

Choose targets from inventory using machine, directory, identity, activity,
connectivity, and advertised capabilities. Prefer the **full session ID**.
Native IDs and unique ID substrings also work; ambiguous matches fail.
Titles and directory names alone are not unique identities. A machine can be
online with no sessions, and a recorded session can be offline.

Commands bind to the session generation resolved by the CLI. Keep the intended
full session ID fixed throughout a task; do not silently substitute another
session after a reconnect, fork, or inventory change. If identifying your own
session is necessary, use identity supplied by the caller or session context;
do not guess from the newest session or a matching working directory.

## Session-to-session communication

Communication uses the target session's normal prompt channel, not a separate
chat inbox. Sending a message can start agent work. Include the sender/reply
session ID when known, a correlation/task ID, the requested action, and a clear
completion condition.

```sh
abr session send <peer-session-id> \
  "From <sender-session-id>; task review-42. Review the retry logic without editing files. Return findings and evidence here." \
  --json

# Explicitly queue a prompt instead of immediate delivery.
abr session send <peer-session-id> \
  "Task review-42: after your current work, summarize the remaining questions." \
  --mode enqueue --json

abr session receipt <command-uuid> --json
abr session history <peer-session-id> --tail --limit 30 --json
```

For a reply to appear in the sender's conversation, the peer can explicitly use
`abr session send <sender-session-id> "Task review-42: ..."` if it has authorized
abr access. Replies are not automatically routed back to the sender.

Avoid messaging yourself, broadcast loops, or repeated polling. Keep delegation
bounded and avoid assigning concurrent edits to the same files without an
explicit coordination plan.

### Delivery is not completion

- Omitted mode and `--mode immediate` mean immediate; only `--mode enqueue`
  means Queue. Slash commands cannot be enqueued.
- Keep the returned command UUID. `queued` and `accepted` are delivery states,
  not proof the task finished. Read history and relevant inspection data for
  completion evidence.
- If submission is unconfirmed, query the receipt and session state. **Do not
  rerun the send command to retry uncertain work**; a new CLI invocation can
  create a new command and duplicate the action.
- An idle foreground session does not prove its background agents completed.
  Inspect advertised tasks and their actual results when relevant.

## Control and inspect a session

```sh
abr session info <session-id> --json
abr session interrupt <session-id> --json
abr session inspect <session-id> tasks --json
abr session inspect <session-id> todos --json
abr session inspect <session-id> models --json
abr session inspect <session-id> context --json
abr session inspect <session-id> quota --json
```

Other inspection kinds include `schedules`, `mcp`, `lsp`, `skills`, `messages`,
and `accounts`. Use only kinds and controls advertised by the target.
Interrupt stops current work; it does not close the native session.

Native slash commands use the same send entry point:

```sh
abr session send <session-id> "/status" --json
abr session send <session-id> "/model <advertised-model-id>" --json
```

Check `session info` for supported slash commands before sending one. Do not
emulate unavailable controls with prose or manipulate a focused terminal pane.

Read bounded native history or explicit tool details:

```sh
abr session history <session-id> --tail --limit 50 --json
abr session messages <session-id> --limit 20 --json
abr session search <session-id> "review-42" --json
abr session event <session-id> <event-id> --json
abr session tool <session-id> <tool-call-id> --json
```

History, messages, and search return one page, not an automatic follow stream.
Preserve returned epoch, cursor, snapshot, truncation, and partial-result
metadata when paging. An epoch change requires starting a new reading window.

Pending human questions, permissions, and forms:

```sh
abr session requests <session-id> --json
abr session respond <session-id> <request-id> \
  --fingerprint <exact-request-fingerprint> \
  --response '{"action":"allow_once"}' --json
```

Use the exact current request and its response schema. Respond only when
authorized to answer that request; discovery is not permission approval.

## Create, fork, and manage sessions

```sh
abr session launch capabilities <machine-id> --json
abr session launch settings <machine-id> --json
abr session create <machine-id> --cwd /path/to/project --json
abr session fork <source-session-id> --launcher tmux --json
```

Launchers are `tmux` and `herdr`. Use command help for per-launch manager targets.
A fork creates a new native session and preserves the original. A launch
receipt can arrive before its extension registers: check inventory for the
returned exact session ID before sending work. Do not create a replacement
just because registration has not appeared yet.

Display metadata and favorites:

```sh
abr session annotations <session-id> --json
abr session annotations <session-id> --revision <current-revision> \
  --name "Retry review" --tags review,backend --json
abr session star <session-id> --json
abr session stars --json
```

Read before updating revision-bound settings or annotations. On conflict,
inspect the current state rather than retrying with an invented revision.
Use the web UI for lifecycle actions not exposed by the installed CLI.

## Miscellaneous tools

### Remote workspace files and independent terminals

```sh
abr machine workspace info <machine-id> --json
abr machine file list <machine-id> --path /path/to/project --json
abr machine file read <machine-id> /path/to/project/README.md --json
abr machine file search <machine-id> "TODO" --path /path/to/project --json
abr machine file download <machine-id> /path/to/report.pdf --output ./report.pdf --json
abr machine terminal list <machine-id> --json
abr machine terminal open <machine-id> --cwd /path/to/project --json
abr machine terminal close <machine-id> <terminal-uuid> --json
```

File access follows the daemon user's OS permissions; workspace root is a
default directory, not a filesystem sandbox. Browser file links open the
built-in file manager. Independent terminals are not captured Copilot terminals;
interactive attachment is a browser feature, not a general CLI input command.

### Extensions and service diagnostics

```sh
abr ext status
abr ext update
abr session extension reload <session-id> --json
abr session info <session-id> --json
abr server status --json
abr daemon status --json
```

Installing files and reloading an existing session are distinct. Reload targets
idle sessions and affects every extension in each selected session. Verify the
loaded version through session info after reconnect; a reload changes generation.
Do not use process/tmux discovery or patch Copilot to bypass the official
extension. Service restarts are not a routine workaround for session failures.

### Teams and scoped Space handoffs

```sh
abr conn teams status --json
abr conn teams accounts --json
abr conn teams check --json
```

Teams is server-side and exact-session/account-bound. Connecting, disconnecting,
or sending Teams messages is an explicit action, not part of discovery.

When the owner hands this session a Space selection, use the native
`abr_space_read` and `abr_space_apply` tools with that supplied handoff ID.
Read first, then apply against its revision with a fresh request UUID.
If a write reply is lost, inspect current state before doing anything else.
These scoped tools are not CLI subcommands and cannot discover arbitrary Spaces
or other sessions. Owner decisions remain owner-only.

For setup and the full command surface, see
[README](../../../README.md#cli-reference) and
[CLI/API coverage](../../cli-api-coverage.md).
