<div align="center">
  <img src="web/assets/abr-app-192.png" width="64" height="64" alt="abr logo" />
  <h1>abr — Agent Bridge</h1>
  <p><strong>Mission control for coding agents across all your machines.</strong></p>
  <p>
    One fast web console, shared spatial canvases, mobile PWA, Microsoft Teams bridge, and scriptable CLI
    for managing local and remote coding-agent sessions—without terminal-tab chaos.
  </p>
  <p>
    <a href="#highlights">Highlights</a> ·
    <a href="#agents--roadmap">Agents &amp; Roadmap</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#multi-machine--remote-setup">Multi-Machine</a> ·
    <a href="#cli-reference">CLI</a> ·
    <a href="#configuration--operations">Operations</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.13" />
    <img src="https://img.shields.io/badge/Clients-Web_%C2%B7_PWA_%C2%B7_CLI_%C2%B7_Teams-171717" alt="Web, PWA, CLI, Teams" />
    <img src="https://img.shields.io/badge/Agents-Copilot_CLI_%C2%B7_ACP_(Planned)-2C4F7C" alt="Copilot CLI and Planned ACP Support" />
  </p>
</div>

---

Running coding agents across laptops, dev servers, and remote boxes quickly turns into a wall of disconnected terminals. **abr** brings every session into a single workspace you can watch, steer, and script from desktop, phone, CLI, or Teams—while keeping your agents running natively on their own machines.

## Highlights

| Capability | What you get |
| --- | --- |
| **Multi-machine workspace** | Connect laptops, workstations, and remote servers into one view and browse sessions by project, machine, or status. |
| **Spaces** | Arrange notes, work items, references, and live sessions on a shared canvas. Group them into frames and hand selected context to a specific agent. |
| **Rich conversation experience** | Smooth long-history browsing, on-demand tool inspection, Markdown table &amp; LaTeX math copy, image prompts, inline edit/rewind, and model/context switching. |
| **Background launch &amp; fork** | Start, fork, resume, restart, and close background sessions in **tmux** or **Herdr** directly from the web UI or CLI. |
| **Remote files &amp; terminals** | Browse, search, preview, and download files on any connected machine. Play and seek local videos directly in Files using your browser's supported codecs, or open a standalone web terminal when you need a shell. |
| **Safe, no-resend delivery** | Unconfirmed prompts never silently resend or duplicate work; reconnecting or refreshing simply reloads history safely. |
| **Scriptable CLI &amp; Teams bridge** | Automate sessions, history, launches, files, and terminals with `--json` output, or forward sessions to Microsoft Teams. |

Local file links in a conversation open directly in that session's **Files**
panel. Open several files as tabs, use the leftmost toolbar button to hide or
show the file sidebar, and drag the panel header to place it on either side of
the messages. Focus the header to use Left/Right arrow keys; Escape cancels a
drag. Panel position, file tabs, active file, and file-sidebar preferences stay
on this browser and survive refresh. File contents are read again, not saved in
browser storage. Visible files refresh automatically without resetting their
reading position. **Diff** shows only the file's Git patch against `HEAD`
(staged and unstaged changes) when Git is available. The footer shows line count
and language.

### Working in a Space

**Focus** tracks tasks across projects and machines. Create a task, set its parent, status, next step and Markdown context, then choose **Save task**. Use **Link session**, or right-click a session and choose **Add to Focus task…**. Opening a link takes you to its session; it does not send a prompt. Global discussion and task comments are separate.

The optional **Focus Coordinator** can read the entire Focus workbench and bounded public user-message excerpts from other sessions. Bind an idle, connected session with native Focus tools (extension 0.1.37+), or start a dedicated background session. Owner edits are batched; `@agent` requests advice promptly. **Sync now** requests an incremental review. The coordinator can suggest changes and decisions, not apply them. Review the evidence and accept, reject or choose an answer. Disable or rebind to revoke its access; after an extension reload, bind the new generation explicitly. Disabling does not stop the native process.

In **Spaces**, the **New space** icon opens a numbered canvas in one click. Use **Space options** (⋯) to fit the canvas, copy its link, or create a session wall. Right-click empty canvas (long-press on touch) and choose an item type to place a card there. Type over its default title and press Enter; Escape keeps the original title. **Undo** removes a newly created card while no other edits have intervened. You can also focus the canvas and press **Shift+F10**, or use **+**. Pinning a session never sends it a prompt. All expanded sessions in view can be read together; folded and offscreen cards do not load history.

Drag empty canvas to pan or use a card's header handle to move it. Shift-click handles to select several cards; Escape cancels a drag. Click a title, body, work-item field, or reference URL to edit it without resizing the card. Leave a field to save, or press **Ctrl+Enter** (**Cmd+Enter** on Mac); **Escape** discards the draft. Work-item status buttons apply immediately. Focusing a session card marks that session as read without leaving Spaces. Use the gear on a card (or right-click its handle) for position and size, links, framing, handoff, or removal. With several cards selected, open the gear on any selected card to act on the group. Click empty canvas to clear the selection.

Choosing **Session** places a draft card at that spot. Filter by project, search for a session, then choose **Pin session** to save it; **Cancel** discards the draft without changing the Space. Item fields and decisions are edited on the card. To involve an agent, select the relevant items, choose **Hand off**, pick a connected session, and confirm **Send context**. The updated Copilot extension exposes `abr_space_read` and `abr_space_apply` to that exact session generation. The tools see the selected items and anything created through that handoff, not the Space title or unselected cards. A replacement session needs a new handoff. No saved conversation is copied into the canvas.

Answer decisions directly on their work cards. Recording an answer updates the card without sending a command to a session. Space content is shared; your pan and zoom are local to the browser. The **Session wall** template creates a frame of session pins for monitoring.

## Agents & Roadmap

**abr** is built as a multi-agent workspace across machines, with agent backends added incrementally:

| Agent | Integration | Status |
| --- | --- | --- |
| **GitHub Copilot CLI** | Official Copilot extension | **Supported now** |
| **Claude Code (`cc`)** | Agent Client Protocol (ACP) | **Planned** |
| **OpenAI Codex (`codex`)** | Agent Client Protocol (ACP) | **Planned** |
| **Pi (`pi`)** | Agent Client Protocol (ACP) | **Planned** |

### Why Copilot CLI Extension Mode Has Extra Advantages

ACP will bring unified session control across Claude Code, Codex, Pi, and other ACP-compatible agents inside the same Spaces, mobile UI, CLI, and Teams bridge.

For **GitHub Copilot CLI**, `abr` integrates through Copilot's official in-process extension API, which unlocks a few extra benefits beyond standard subprocess/protocol bridges:
- **Live coexistence with your terminal:** Attach to interactive Copilot sessions you already started in your own terminal—switch seamlessly between terminal and browser/CLI without restarting or taking over the session.
- **Native session continuity:** Reads Copilot's native on-disk history directly without duplicating transcripts, and supports native fork, model/context switching, interactive prompts, and in-place extension reloads.

## Quick Start

**Requirements:** **Node.js 22.13+** (and Copilot CLI with extension support on each machine where you run Copilot sessions; a standalone server host does not need Copilot).

### 1. Install and initialize

```sh
git clone https://github.com/HSPK/abr.git
cd abr
npm install
npm run build
npm link
abr init
```

> Without `npm link`, run `node dist/cli.js` instead of `abr`.

### 2. Install the Copilot CLI extension

On each machine running Copilot CLI:

```sh
abr ext install
abr ext status
```

Start a new Copilot session (or reload extensions in an existing session). Use `--project` if you prefer project-scoped installation.

### 3. Start the server and daemon

```sh
# Terminal 1 — Web/API server (default :7789)
abr server run

# Terminal 2 — Machine daemon
# Pass --workspace-root to enable remote file browsing, terminals, and background launches
abr daemon run --workspace-root ~/projects
```

### 4. Sign in

Print your server token and open the web console at `http://127.0.0.1:7789/`:

```sh
abr token server
abr web --open
```

The session list groups sessions under project folders, collapsed by default.
Project labels use the folder name unless renamed. Folders with the same name stay
separate by machine and path, without adding path prefixes to the labels.
Manually expanded folders persist across reloads in the same browser tab.
Search and filters temporarily reveal matching sessions without changing saved expansion.
Hover or keyboard-focus a project to reveal its collapse/expand chevron. Leading status dots distinguish
solid-gray idle sessions, hollow-gray offline sessions with muted titles, and
green working sessions with a subtle pulse (static with reduced motion).
Use **Star** or **Unstar** in the session menu. Only starred sessions show a
trailing star. Project rows omit machine names; machine aliases are managed on the Machines page.
Restarting a session keeps its draft visible and locks input until the new session
connects. The header shows **Restarting** with a pulsing gray dot (static with
reduced motion). Other states retain screen-reader announcements and a compact-layout dot.
**Close session** exits the CLI process and all sessions it hosts. To skip its
confirmation on this browser, choose **Don't ask again** when confirming. Restore it
in **Settings → Sessions → Confirm before closing a session**.

## Multi-Machine & Remote Setup

One `abr server` can connect daemons across any number of machines.

**On your server host** (put behind HTTPS/TLS such as [`deploy/nginx.conf.example`](deploy/nginx.conf.example) for remote browsers and CLI clients):

```sh
abr server run --host 0.0.0.0 --port 7789 --allow-remote
```

**On each remote machine**, save the server token (`abr token server` on the server host) to a `0600` file and start the daemon:

```sh
chmod 600 ~/.config/abr/server.token
abr daemon run --server https://abr.example.com --token-file ~/.config/abr/server.token
```

> Credentials are sent via `Authorization: Bearer` headers, never in URLs. On trusted private networks, explicit `http://` daemon connections are also supported, though HTTPS is recommended.

## CLI Reference

For agent-to-agent workflows, see the [abr skill](docs/skills/abr/SKILL.md).

Every resource command supports `--json`, `--server <url>`, `--token-file <path>`, and `--local` (Teams is server-only). Sessions can be targeted by native ID or any unique ID match; ambiguous targets fail without dispatching.

<details open>
<summary><strong>Sessions, messaging &amp; inspection</strong></summary>

```sh
abr session list
abr session info <session>
abr session send <session> "Summarize the failing tests"
abr session send <session> "/model <model-id> --context long_context"
abr session history <session> --tail --limit 50
abr session search <session> "deployment"
abr session inspect <session> models
abr session inspect <session> accounts
abr session send <session> "/user switch <account-id>"
abr session requests <session> --json
abr session respond <session> <request-id> --fingerprint <hash> --response '{"action":"allow_once"}'
abr session annotations <session> --revision 0 --name Research --tags work,review
abr session receipt <command-uuid> --json
```

In the browser, **Session actions → Switch user** lists accounts already signed in
to the targeted Copilot session. Select an available account and confirm. **Info → User**
shows the reported identity. This does not change your abr sign-in or Teams connection.

</details>

<details>
<summary><strong>Background launches &amp; forks (tmux / Herdr)</strong></summary>

```sh
abr session launch capabilities <machine>
abr session create <machine> --cwd /path/to/project --json
abr session fork <session> --launcher tmux

# Configure default launcher & tmux layout per machine
abr session launch settings <machine>
abr session launch settings <machine> --revision 0 --default-launcher herdr \
  --tmux-mode shared --tmux-socket work --tmux-session agents

# Launch into a Herdr session / Space / tab
abr session launch herdr-sessions <machine>
abr session launch herdr-workspaces <machine> --herdr-session ""
abr session create <machine> --launcher herdr --herdr-session "" \
  --herdr-new-space Research --herdr-tab Agent
```

</details>

<details>
<summary><strong>Remote files, search &amp; terminals</strong></summary>

In the web UI, right-click a file in the explorer, the session's changed-files list, or an open file tab and choose **Download**. This saves the original file, even when its preview is truncated.

```sh
abr machine list
abr machine workspace info <machine>
abr machine file list <machine> --path /path/to/project
abr machine file read <machine> /path/to/project/README.md
abr machine file search <machine> "TODO" --path /path/to/project
abr machine file download <machine> /path/to/report.pdf --output ./report.pdf
abr machine terminal open <machine> --cwd /path/to/project
abr machine terminal list <machine>
abr machine terminal close <machine> <terminal-uuid>
```

</details>

<details>
<summary><strong>Extension updates, Teams &amp; services</strong></summary>

```sh
# Update the Copilot extension on each machine, then reload idle sessions in place
abr ext update
abr session extension reload --all --machine <machine>

# Microsoft Teams bridge
abr conn teams accounts
abr conn teams connect <session> --account <account-id>
abr conn teams status --account <account-id>
abr conn teams disconnect --account <account-id>

# Control installed systemd user services (status / start / stop / restart)
abr server restart
abr daemon status
```

On startup or reload, the extension probes native processing and background tasks
to recover activity without waiting for a new message. A blue **Waiting** dot means
the foreground is idle and a background task was reported `running`. Resumable
agents reported `idle` do not count as running. Completed interactions and
session errors also refresh activity; newer root events take precedence. Hosts
without a usable processing API remain `unknown` until a live activity event.
Reload and rewind still require confirmed idle activity.

</details>

For the full list of CLI commands and options, see [`docs/cli-api-coverage.md`](docs/cli-api-coverage.md).

## Configuration & Operations

Config and credentials are stored under `$ABR_HOME` (default `~/.config/abr`, modes `0700`/`0600`). If you set a custom `ABR_HOME` or `COPILOT_HOME`, use the same value for both the agent and its daemon.

<details>
<summary><strong>Additional browser login token file</strong></summary>

Allow browser sign-in with an extra private token file alongside the default server token:

```sh
abr server run --login-token-file /path/to/token
```

Or add `"loginTokenFile": "/path/to/token"` under `"server"` in `$ABR_HOME/config.json`.

- Must be owned by the service user, mode `0600`, <=4096 bytes, containing a single 32–1024 char ASCII token.
- Paste the file's **contents** (not its path) into the browser sign-in form. It grants browser login only—never CLI/API bearer or daemon access.
- Validated on startup; a missing or invalid configured file fails fast instead of weakening auth.

</details>

<details>
<summary><strong>Moving data to a dedicated disk &amp; compaction</strong></summary>

Move `abr`'s local data directory off the config volume while keeping credentials in `$ABR_HOME`:

```sh
# Stop server and daemon first; original files are kept untouched
abr storage migrate /datadisk/services/abr

# Compact abr metadata databases (never modifies agent history files)
abr storage compact
```

You can also override the data directory via `ABR_STORAGE_HOME`. Check active Teams connections and open web terminals before restarting services.

</details>

<details>
<summary><strong>Everyday usage notes</strong></summary>

- **No silent resends:** If delivery status is uncertain, `abr` checks status read-only and never automatically resends your prompt.
- **Closing &amp; rewinding:** Closing a session cleanly stops its CLI process while preserving saved history. Editing or rewinding a message requires an idle session and does not roll back workspace files.
- **Desktop &amp; mobile gestures:** Right-click a message on desktop or double-tap message text on touch screens for actions (long-press stays native text selection).

</details>

---

<sub>Interested in contributing? See <a href=".github/copilot-instructions.md"><code>.github/copilot-instructions.md</code></a> for development commands, architecture notes, and testing conventions. Third-party asset licenses live in <code>web/assets/</code>.</sub>
