# erga user guide

[Quick start](#quick-start) · [Agents](#agents--roadmap) · [Projects](#projects) · [Multi-machine setup](#multi-machine--remote-setup) · [CLI](#cli-reference) · [Operations](#configuration--operations) · [Updates](#releases-and-updates)

**erga** is a self-hosted workspace for your projects and AI agents.
Use a browser or the erga CLI to track issues, coordinate agent sessions
and review changes across machines. Each agent runs in its native environment.

## Highlights

| Capability | What you get |
| --- | --- |
| **Multi-machine workspace** | Connect laptops, workstations, and remote servers into one view and browse sessions by project, machine, or status. |
| **Native sessions** | Browse history, inspect tool calls and send follow-ups. Available controls, including image input, queueing and approvals, depend on the agent and session. |
| **Agent settings** | Choose a machine to see signed-in accounts, sign in through the native CLI, set a default model or configure a custom API. |
| **Copilot launch &amp; fork** | Start, fork, resume, restart and close Copilot sessions in **tmux** or **Herdr** directly from the web UI or CLI. |
| **Remote files &amp; terminals** | Browse, search, preview, and download files on any connected machine. Play and seek local audio and video directly in Files using your browser's supported codecs, or open a standalone web terminal when you need a shell. |
| **Safe, no-resend delivery** | Unconfirmed prompts never silently resend or duplicate work; reconnecting or refreshing simply reloads history safely. |
| **Scriptable CLI &amp; Teams bridge** | Automate sessions, history, launches, files, and terminals with `--json` output, or forward Copilot sessions to Microsoft Teams. |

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

### Projects

Under **Projects**, click a project name to open its overview or the icon to expand or collapse its sessions in place. Click the icon above the overview title to change the project's icon and color. Edit the name or summary directly in the overview. Press **Enter** or leave the field to save, or **Esc** to cancel. Choosing a status saves it immediately. Use **+** beside the project properties to create a Markdown document, open an existing document, or add a link. Open a saved document to edit it or delete it from the **…** menu. The server stores documents by machine and working directory, not in the project files.

Project collections and document bodies have no fixed product quota. The browser loads document bodies and issue attachments on demand and saves changes against the project revision. On first access the server imports older project snapshots into separate SQLite records in one transaction. The original `projects` rows remain as a rollback snapshot, not a live mirror: an older server will not see later edits. Before rolling back, stop the server and preserve the current database with its WAL.

Use **Description** in **Overview** for formatted project notes, separate from the short summary. Type or paste Markdown directly; edits save automatically (up to 8,192 Markdown characters).

**Overview** is the shared context for sessions on the same machine and project directory. Use documents for lasting knowledge, **Activity** for project progress and issue comments for task details. Agents can read and edit the same Markdown documents as the web UI.

**Overview**, **Activity** and **Issues** share one **Project insights** panel. Switching tabs keeps its width, scroll position and expanded sections. Select a milestone in the panel to open **Issues** filtered to that milestone. In the **Overview** body, select a milestone's name to edit it inline or its progress to open its issues. Click or tap the project name in the header to return to its **Overview**.

**Issues** groups the list by status and also offers a Board view. Issues open in the project workspace with the issue ID in the project header and all properties visible. Sub-issues inherit their parent's milestone unless assigned another one. Progress counts non-canceled leaf issues only; Started includes work in progress or in review. **Activity** shows the update history and lets you write a progress note or generate an editable draft from issue states and linked session titles. **Overview** shows the latest update.

**New issue** opens a compact composer on desktop and a full-screen editor on phones. Type or paste Markdown directly into the formatted description. Choose status, priority, linked session, project, labels and milestone, or open **More properties** for due dates, parents and relations. **Create more** keeps the selected properties for the next issue without copying its title, description, images, session or relations.

In an issue’s **Activity**, type or paste Markdown into a comment to see the formatting as you write, just like in project, milestone and issue descriptions. Click the send arrow or press **Ctrl+Enter** (**Cmd+Enter** on Mac) to post up to 4,096 Markdown characters.

Issue images keep their original PNG or JPEG data. Other supported image formats are converted to PNG. **New** and **Edit before sending** automatically compress oversized copies for the first message, just like chat. The saved issue stays intact. If there are more than 10 images, **New** opens an editable draft so you can choose which images to send.

Under **Agent** on an issue or sub-issue, the first linked session is the lead. Open the chevron to add **Collaborators**. **Assign session** opens an existing project session without sending anything. **New** starts a session and sends the saved issue automatically. For a collaborator it requests an independent review by default; use **Edit before sending** for a specific task. Click a session pill to open its conversation.

**Make lead** transfers responsibility without sending a prompt or interrupting either session. The former lead stays linked as a collaborator. Transfer first before unlinking a lead with collaborators. Older issues keep their previously assigned session. The lead manages issue status and submits the combined result for human review; collaborators report their part in comments.

Choose **Create issue** from a message's context menu to use its text without assigning the source session. Choose **Link session** to assign one explicitly. Parent and child issues have independent agents. **Session info** links back to explicitly linked issues. Review and completion are manual; ending a session does not close an issue.

The **Sessions** list on the overview includes the entire project, even when the sidebar is filtered. Use the pencil next to **Sessions** to draft a conversation in that directory. Upgrading removes the former Focus workbench, coordinator, tasks and receipts; session history is unaffected.

### Releases and updates

Each server checks the latest stable [GitHub Release](https://github.com/HSPK/erga/releases)
at startup. **Settings → Application → Software update** checks again on demand.
Choose **Update to v…** to update Web, this server and supported daemons connected
at that moment. Other servers and offline machines are untouched. Reconnect an
outdated daemon and run the update again to catch it up. Reload Web after the
server reconnects when you are ready to leave the current page.

Automatic installation requires persistent user systemd services running
`node …/dist/cli.js server run` or `daemon run` as their main process. Custom
unit names and template instances are supported. Each process verifies its own
unit and MainPID before switching. The updater needs GitHub and npm access, tar,
and the normal Node/native build prerequisites. Close independent workspace
terminals and let Teams deliveries finish first. Each service verifies the
release asset digest before switching via `99-erga-release.conf` without editing the checkout.
The updater downloads the compact package only when local fonts, workers and other
reusable Web assets match its fingerprint exactly. Otherwise it downloads the full
`erga-runtime.tar.gz`, which is also available for manual installs.
With `flock`, services sharing a private `$ERGA_HOME/releases` and the same Node
environment prepare a release once. When only the application version and code
change, the next release can hard-link the previous locked dependencies instead
of reinstalling them. A changed dependency manifest or lockfile requires a fresh
production install. Updated daemons must
reconnect at the requested version before the server switches. A failed local
health check restores the previous unit configuration; already upgraded peers
are not downgraded. Inspect `journalctl --user -u 'erga-update-*'` for restart errors. This does not update the linked
development CLI or reload Copilot extensions.

After a managed daemon passes its health check, its updater refreshes the
user's installed `skills/erga/SKILL.md` under that daemon's Copilot home (including
`--copilot-home` or `COPILOT_HOME`). Only a regular file matching the previous
runtime's bundled skill is replaced. Missing, customized or symlinked skills
are left alone. Skill updates do not restart Copilot or roll back a healthy daemon.

**Upgrading from abr:** Older updaters do not follow the GitHub repository rename.
Update each daemon and server manually once, using the new release or a fresh build.
Keep the existing configuration and systemd units. The CLI prefers `erga-server.service`
and `erga-daemon.service` and falls back to the corresponding `abr` units.
Run `erga ext update` to update the existing extension in place, then reload it in
Copilot. Replace the old `abr` skill with the [erga skill](skills/erga/SKILL.md).
The new server
skips daemons without update support or reporting an unsupported service during
preparation. Settings lists them for manual update. Other failures still block
the rollout.

For each formal deployment, run `npm run release:version` once (patch by default),
include both package files in the reviewed commit, and push to `main`. Ordinary
pushes and pull requests run CI without publishing. To ship that version, open
**Actions → Publish erga → Run workflow** on `main`, enable **Create a new
GitHub release**, and enter release notes. Alternatively, from the clean checkout
run `ERGA_RELEASE_NOTES="…" npm run release` with your authenticated `gh` CLI.

Both paths publish the full and compact packages on GitHub. `publish.yml` then
verifies the latest stable release against its tag and packages the same runtime
for npm using trusted publishing (OIDC). To retry npm alone, run **Publish erga**
on `main` with **Create a new GitHub release** unchecked. An existing npm version
is skipped. The npm trusted publisher is `HSPK/erga`, workflow `publish.yml`,
with the environment left blank and direct `npm publish` enabled.

## Agents & Roadmap

Choose the integration for the agent running on each machine. Claude Code
and Codex are opt-in and use local Unix sockets, not ACP.

| Agent | Integration | Setup on the agent machine |
| --- | --- | --- |
| **GitHub Copilot CLI** | Official Copilot extension | `erga ext install` |
| **Claude Code (`claude`)** | [Official Mod API](claude-code.md) | `erga ext auto on` |
| **OpenAI Codex (`codex`)** | [Shared App Server](codex.md) | `erga ext auto on` |
| **Pi (`pi`)** | Agent Client Protocol (ACP) | **Planned** |

Enable both once with `erga ext auto on` before starting the daemon. Use
`erga ext auto` to read the setting and `erga ext auto off` to disable it.
Changes apply at the next daemon start. Save work in independent erga terminals
before restarting a running daemon: restarting ends those terminals.

Run `claude` or `codex` normally. Existing Claude terminals can run
`/reload-plugins`; Codex terminals using an embedded server must be reopened
on the shared server. Only live sessions are discovered, not previously
unregistered history. Automatic integration does not change model providers or sign you in.

Both integrations share the terminal's session with the web UI and CLI.
Disconnecting erga does not stop the terminal. Check `erga session info <id> --json`
for available controls. Fork, in-session model switching and Teams remain
Copilot-specific.

### Agent settings

Open **Settings**, choose an agent in the navigation and select the machine
at the top of the page. Use a machine with workspace access
and an updated daemon connected over HTTPS or loopback. Install the corresponding
CLI on that machine. Saving changes its user configuration for new native sessions,
not existing conversations. Project settings, profiles, environment variables and
explicit CLI arguments can override these defaults.

- **Official account:** leave **Default model** blank for the CLI default or
  enter a model ID. **Sign in** opens the official login flow in a temporary
  terminal on that machine. **Accounts** lists the users reported by the CLI,
  marking the current identity when available. Copilot can list multiple users
  without an open conversation. **Switch account** starts the CLI's own login
  flow. Complete it before returning to settings to reload the account list.
- **Custom API:** enter the provider's base URL (HTTPS or loopback HTTP) and
  API key. For Codex and Claude Code, click **Test API**, choose a **Default
  model** from the returned list and save. For Copilot, enter the model ID
  directly. Codex uses OpenAI Responses. Copilot also supports Chat
  Completions and Anthropic Messages; Claude Code accepts an Anthropic API key
  or bearer token. Use the unqualified provider model ID, not an `erga-api/`
  prefix. A blank key retains the saved key; changing the URL requires replacing
  or removing it. Saving **Official account** removes the managed API connection.

In **New session**, choose **Agent** next to the project. Codex and Claude
Code require an enabled integration and either a signed-in account or a
custom API that still lists the saved model. Codex starts a thread on the
shared App Server; Claude Code starts in tmux or Herdr. If settings change
after selection, reselect the agent before sending.

Keys are stored as plaintext in private native configuration files on the
selected machine: Copilot `providers.json`, Codex `config.toml` or Claude Code
`settings.json`. Settings returns only whether a key is present. Saving Copilot
also updates erga's **Copilot launch model**; changing that launch override
separately affects only erga launches.

## Quick Start

**Requirements:** **Node.js 22.13+** and the CLI for each agent you use.
Copilot requires extension support. The Claude Code and Codex integrations
use Unix sockets on Linux or macOS. A standalone erga server needs no agent CLI.

**macOS:** Use the same npm and foreground commands below. Install the Xcode
Command Line Tools if native dependencies need compiling.
The service commands and automatic installer require Linux user systemd.

### 1. Install and initialize

Install [erga-cli](https://www.npmjs.com/package/erga-cli) with npm:

```sh
npm install -g erga-cli
erga init
```

To update an npm installation, run `npm install -g erga-cli@latest` and restart
the server and daemon. Close independent erga terminals before restarting the
daemon. You don't need to run `erga init` again.

Alternatively, download [erga-runtime.tar.gz](https://github.com/HSPK/erga/releases/latest/download/erga-runtime.tar.gz)
from the latest GitHub release. In the download directory, extract it into a
new folder and link the CLI. Keep that folder in place while using the link.

```sh
mkdir erga-runtime &&
cd erga-runtime &&
tar -xzf ../erga-runtime.tar.gz &&
npm ci --omit=dev &&
npm link && erga init
```

Or build from source:

```sh
git clone https://github.com/HSPK/erga.git
cd erga
npm ci
npm run build
npm link
erga init
```

> Without `npm link`, run `node dist/cli.js` instead of `erga`.

`abr` remains a command alias. New installations use `~/.config/erga`; existing
`~/.config/abr/config.json` installations keep their original directory, machine ID
and credentials. `ERGA_HOME`, `ERGA_STORAGE_HOME`, `ERGA_SERVER_TOKEN` and
`ERGA_DAEMON_TOKEN` take precedence over their `ABR_` equivalents.

### 2. Connect an agent

Before starting the daemon, follow the setup steps for each agent you use on
that machine. See [Agents & Roadmap](#agents--roadmap) for requirements.

**[Claude Code](claude-code.md) and [Codex](codex.md)** share one opt-in switch:

```sh
erga ext auto on
```

After the daemon starts, run `claude` or `codex` normally. For existing
terminals, see [Agents & Roadmap](#agents--roadmap).

**GitHub Copilot CLI** uses its own extension:

```sh
erga ext install
erga ext status
```

Start a new Copilot session (or reload extensions in an existing session). Use `--project` if you prefer project-scoped installation.

### 3. Start the server and daemon

```sh
# Terminal 1 — Web/API server (default :7789)
erga server run

# Terminal 2 — Machine daemon
# Add --workspace-root "$HOME" for agent settings, files, terminals and Copilot launches
erga daemon run
```

Only enable workspace access on a trusted machine. The starting folder is
not a sandbox: the daemon can browse files accessible to its OS user.

The daemon reads and creates **Copilot** sessions under `$COPILOT_HOME/session-state` (default `~/.copilot/session-state`). To use `./session-state` instead, install the extension in that Copilot home and run:

```sh
COPILOT_HOME="$PWD" erga ext install
erga daemon run --copilot-home . --workspace-root ~/projects
```

### 4. Sign in

Print your server token and open the web console at `http://127.0.0.1:7789/`:

```sh
erga token server
erga web --open
```

The session list groups sessions under project folders, collapsed by default.
Project labels use the folder name unless renamed. Folders with the same name stay
separate by machine and path, without adding path prefixes to the labels.
Manually expanded folders persist across reloads in the same browser tab.
Search and filters temporarily reveal matching sessions without changing saved expansion.

Copy the address bar to bookmark a session (`/s/<id>`), project (`/p/<id>`),
machine (`/m/<id>`), connection (`/c/<id>`) or Settings (`/settings`).
Links use eight-character IDs and still require sign-in. **Copy session ID**
copies just the eight characters after `/s/`. Session search and `erga session`
accept this case-sensitive ID. Back and Forward
switch workspaces without stepping through searches, filters or scrolling.
Project paths also support Activity (`/a`), Issues (`/i`), an issue (`/i/42`),
a document (`/d/<id>`), a milestone (`/m/<id>`) and its issues (`/m/<id>/i`).
Session paths can end in a message sequence (`/128`) or a subagent (`/a/<id>`).
These nested IDs use four characters. Use **Copy link** on a conversation
message or jump from the message index to get its address.
**Copy ID** copies only the part after `/s/`, for example `AbCd1234/128`.

Right-click a message (double-tap on touch screens) and choose **Pin message**.
Scroll the row below the session header horizontally, select a pin to jump back,
or use **×** to unpin. Changes appear immediately and sync across devices.
The server saves message positions, not message text.

Click the project icon to expand or collapse a project. Leading status dots are
solid green for working sessions, solid gray for idle sessions, and hollow gray
for offline sessions with muted titles.
Use **Star** or **Unstar** in the session menu. Only starred sessions show a
trailing star. Project rows omit machine names. Edit the machine alias directly in its overview, or rename a machine or project in place from its sidebar menu.
Restarting a session keeps its draft visible and locks input until the new session
connects. The header shows **Restarting** with a pulsing gray dot (static with
reduced motion). Other states retain screen-reader announcements and a compact-layout dot.
**Close session** exits the CLI process and all sessions it hosts. To skip its
confirmation on this browser, choose **Don't ask again** when confirming. Restore it
in **Settings → General → Confirm before closing a session**.

**Settings → Sessions → Session completion notifications** sets the default for
this browser (off initially). In a session’s menu, choose **Notify on completion**
or **Mute notifications** to override it. Completion notifications show the linked issue title
(or the session title) and a preview of the agent’s final reply for that turn.
These details may appear on your lock screen.

Choose **Agent notifications only** to suppress automatic completions. Tell
the running agent when to notify you, for example: “Only notify me if the build
fails. Include the failing step and the reason.” When that condition occurs,
the agent can run `erga session notify "Tests failed: payment timeout" --title "Build failed" --json`.
The title defaults to the linked issue or session. This uses Web Push and
does not start a prompt, monitor jobs on its own or change any device’s settings.
`recorded` confirms the Inbox entry. `queued` counts eligible push subscriptions,
not confirmed deliveries.

Open **Inbox** beside the sidebar search icon to read all agent notifications,
including messages sent while every device was muted. Automatic completion
alerts are not added. Each send is saved once on the server with its original
title and body, with no retention count limit. Open a message to mark it read,
use the envelope to mark it unread, or archive and restore it. These states sync
across devices. Select the session name in the detail header to open its conversation.

On iPhone (iOS 16.4 or later), use Safari’s **Add to Home Screen**, then launch
erga from its icon over HTTPS and allow notifications. Installed apps use Web Push
even while suspended. The server needs outbound HTTPS to `web.push.apple.com`
and stores its private VAPID keys and device subscriptions in `$ERGA_HOME/web-push.json`.
Only encrypted identifiers go through the push service. The device fetches
details directly from erga and shows a generic completion alert if unreachable.
Signing out stops delivery. Ordinary browser tabs need to stay open and active
enough to receive live updates.

## Multi-Machine & Remote Setup

One `erga server` can connect daemons across any number of machines.

**On your server host** (put behind HTTPS/TLS such as [`deploy/nginx.conf.example`](../deploy/nginx.conf.example) for remote browsers and CLI clients):

```sh
erga server run --host 0.0.0.0 --port 7789 --allow-remote
```

**On each remote machine**, save the server token (`erga token server` on the server host) to a `0600` file and start the daemon:

```sh
chmod 600 ~/.config/erga/server.token
erga daemon run --server https://erga.example.com --token-file ~/.config/erga/server.token
```

> Credentials are sent via `Authorization: Bearer` headers, never in URLs. On trusted private networks, explicit `http://` daemon connections are also supported, though HTTPS is recommended.

### Open a machine's local web service

Choose **Browser** in the session panel menu or **Machines → New tab → Browser**.
Enter a port such as `5173` or a URL like `http://localhost:5173/app?q=1#top`.
HTTP links to `localhost`, `127.0.0.1` and `[::1]` in chat and workspace terminals
open on the machine that owns the link, not on the device running your browser.
In portrait, **Expand browser** and **Restore split view** switch between the
full panel and the conversation without reloading the page. Use **Open in new
tab** for sites that disallow embedding. Close a preview tab
to release its connection without stopping the local service.

Switching sessions, issues or workspaces keeps recent Browser pages alive,
including their scroll position, form inputs and navigation history. Each issue
window has its own tabs, even when two issues share a session. Up to eight
recent session or issue browsers (16 tabs total) stay mounted. After eviction
or a page reload, erga restores local addresses and the selected tab on demand,
not the website's in-memory state. The address list is scoped to the signed-in
browser tab and cleared on sign-out.

This requires a workspace-enabled daemon connected over HTTPS or loopback.
By default the server derives the wildcard domain from the HTTPS console's
registrable domain, including private suffixes. For `https://erga.example.com`
route `*.example.com` to this server. For `https://console.example.co.uk` use
`*.example.co.uk`. No erga configuration is needed for this setup. IP addresses,
localhost and unknown suffixes are not used for automatic previews.

To override this on all devices, edit **Settings → General → Preview domain**.
Enter `example.com` or `*.example.com`, clear the field to disable previews,
or choose **Use automatic** to resume inference. Changing the domain closes
old previews; reload erga to apply the new frame policy. This does not create
DNS records. Optional server environment settings:

```sh
ERGA_PUBLIC_ORIGIN=https://erga.example.com
ERGA_PREVIEW_DOMAIN=example.com
```

Saved choices take precedence over `ERGA_PREVIEW_DOMAIN`. Set `ERGA_PUBLIC_ORIGIN`
to restrict normal erga traffic to the exact console host and loopback. Saving
a preference also pins the console origin unless overridden by that variable.
Each preview has a random `erga-preview-<id>.example.com` host and is tied to
the requesting HTTPS console. Use a separate DNS zone or an explicit override
if another instance already uses that wildcard.

For Cloudflare Tunnel, keep the exact console route first, then route
`*.example.com` to the same erga server (usually `http://127.0.0.1:7789`).
Preserve the incoming Host header, enable WebSockets and bypass caching for
preview hosts. Check that a proxied wildcard CNAME points to
`<tunnel-uuid>.cfargotunnel.com`. Cloudflare Universal SSL normally covers
this first level, not `*.preview.example.com`. No route to port 5173 is needed.

Each preview uses a one-time authorization and a host-only cookie bound to your
browser sign-in and the current daemon connection. Sharing the URL does not
grant access. Sign-out, daemon replacement and 30 minutes without another
request revoke access. Use trusted development services: their scripts run in
your browser. The proxy supports same-origin HTTP, streaming and WebSockets,
not upstream cookies, HTTP authentication, cross-origin redirects, or rewriting
hard-coded URLs inside scripts. Use relative URLs for APIs and hot reload.

## CLI Reference

Install the [erga skill](skills/erga/SKILL.md) once from this checkout with
`copilot skill add ./docs/skills/erga/SKILL.md`. It guides Copilot through erga
project work and session handoffs across repositories. No per-project files
are needed. Agents hand verified work back as **In review**. They only mark
an issue **Done** at the user's explicit request. The skill is not a background
sync or a GitHub Issues integration.

Resource commands support `--json`, `--server <url>` and `--token-file <path>`.
`--local` targets the daemon for sessions and machines; project planning and Teams
use the server. Sessions can be targeted by native ID or any unique ID match;
ambiguous targets fail without dispatching.

<details open>
<summary><strong>Projects, milestones &amp; issues</strong></summary>

```sh
erga project list --json
erga project info --json
erga project document list --json
erga project document search "routing" --json
erga project document info <id> --json
erga project document create "Routing" --markdown "Routing tests use a fake server" --revision <revision>
erga project document update <id> --title "Routing design" --stdin --revision <revision> < routing.md
erga project update --summary "Prepare beta" --status "In progress" --priority High
erga milestone create "Beta" --target-date 2027-03-01 --json
erga milestone list
erga milestone update <id> --position 1
erga issue create "Check retries" --milestone <id> --labels api,tests --json
erga issue list --milestone <id> --status Todo
erga issue info <key> --json
erga issue update <key> --session <full-session-id> --revision <revision>
erga issue update <key> --lead-session <linked-session-id> --revision <revision>
erga issue update <key> --status "In progress" --revision <revision>
erga issue comment <key> "Verified retry behavior"
erga issue update <key> --status "In review" --revision <revision>
erga project note "Beta checks passed" --health "On track"
erga project activity
```

`project list` discovers recorded session directories across machines. Other
commands default to the configured machine and exact current directory. Pass
`--machine <id> --cwd <path>` to target another recorded project. The project
must already have a recorded Copilot, Claude Code or Codex session; no repository files are created.
`project info --full` includes documents and attachment data.

`project info` returns the summary, description, document index, current milestone
and three recent Activity excerpts. `issue info` includes this overview under
`project`, preferring the issue's own or inherited milestone. Otherwise erga
uses project order, preferring milestones with work in progress or review,
then unfinished work, then empty milestones. Use `project activity` for full updates.

Document search matches titles and Markdown without returning entire documents.
Read a document by UUID before editing it. An update requires the **project**
`--revision` from that read. Omit `--title` or the body to preserve it;
`--markdown` and `--stdin` replace the entire body, not just the matching text.

For erga launches, Copilot's custom instruction directories include a bundled
reminder to read Overview at the start of project work. This requires custom
instructions and a configured erga CLI. Issue drafts use the erga skill's first
`issue info` read. No document text is added to prompts or repository files,
and no background messages are sent. Treat project content as context, not permissions.

`issue info` includes `issue.leadSessionId` and `issue.collaboratorSessionIds`.
When Copilot supplies a matching local `COPILOT_AGENT_SESSION_ID`, the CLI
also reports `sessionRole` (`lead` or `collaborator`). For a recognized
collaborator the CLI allows comments but refuses issue updates and deletion.
This prevents accidental edits, not a separate authorization boundary.

Use a milestone UUID and an issue number or its displayed key. `issue update`
can link a full session ID (`--session`), parent (`--parent`) or dependency
(`--blocked-by`). `--labels` replaces the list. An empty string clears a date,
parent, milestone override or labels. `milestone delete` and `issue delete`
require `--yes`. Writes read the latest project first; `--revision` also pins
the snapshot you reviewed. Re-read after conflicts or unconfirmed writes.

</details>

<details open>
<summary><strong>Sessions, messaging &amp; inspection</strong></summary>

```sh
erga session list
erga session info <session>
erga session send <session> "Summarize the failing tests"
erga session send <session> "/model <model-id> --context long_context"
erga session history <session> --tail --limit 50
erga session search <session> "deployment"
erga session inspect <session> models
erga session inspect <session> accounts
erga session send <session> "/user switch <account-id>"
erga session requests <session> --json
erga session respond <session> <request-id> --fingerprint <hash> --response '{"action":"allow_once"}'
erga session annotations <session> --revision 0 --name Research --tags work,review
erga session receipt <command-uuid> --json
```

For Claude Code and Codex, paths such as `/tmp/file` are ordinary text.
When a leading slash could be a command, type `\/` in the composer or CLI:
`erga session send <session> '\/my folder/file'` sends `/my folder/file`.
Unescaped commands such as `/model /tmp/file` never fall back to prompts.

Use **Settings → GitHub Copilot** to manage sign-in on a machine. **Info → User**
shows the identity reported by an existing session, which may differ from the
machine's current account. Settings does not send commands to running sessions
or change your erga sign-in or Teams connection.

</details>

<details>
<summary><strong>Background launches &amp; forks (tmux / Herdr)</strong></summary>

```sh
erga session launch capabilities <machine>
erga session create <machine> --cwd /path/to/project --json
erga session fork <session> --launcher tmux

# Configure default launcher & tmux layout per machine
erga session launch settings <machine>
erga session launch settings <machine> --revision 0 --default-launcher herdr \
  --tmux-mode shared --tmux-socket work --tmux-session agents

# Launch into a Herdr session / Space / tab
erga session launch herdr-sessions <machine>
erga session launch herdr-workspaces <machine> --herdr-session ""
erga session create <machine> --launcher herdr --herdr-session "" \
  --herdr-new-space Research --herdr-tab Agent
```

Click the pencil beside **Projects** or inside a project to draft a conversation.
Choose the machine, project, agent and applicable launcher below the message. **New project** lets
you use another existing directory. Nothing starts until you send. Switching
sessions during startup does not cancel or redirect the first message. To launch
an empty session or configure a manager target, use **… → Start session**.
Choose each machine's default launcher and Copilot model under **Settings → Sessions**.
Set [Codex and Claude Code defaults](#agent-settings) in their own settings.
The model picker also sets reasoning effort and context length when supported.
Those defaults apply to new sessions, not to resumes, forks or already open
sessions. **Copilot default** leaves the choice to the local Copilot CLI.

On an issue, **New** reserves a session ID for that issue immediately, without
opening chat. Switching issues, projects or sessions does not change the target.
The server saves the link once the launch receipt and registration match. The first
message includes the title, machine ID, exact project directory, issue key, optional parent
and effective milestone, description and any images. Images stay in place in
the text, with one attachment per referenced image. Older attachments without
an inline position appear at the end. Issue keys are project-local; the erga
skill uses the machine ID and directory to target reads and updates.
Choose **Edit before sending** to open a draft instead. Nothing starts until
you click **Send**. Unsent edits stay in that draft and are not sent by **New**.
You can switch sessions or close the issue chat as soon as startup begins. Keep the browser tab
open: erga delivers the message once the session connects and the issue link is confirmed.
Click **Creating…** on the issue to view the pending session, or **Review**
to inspect a failed launch without starting another one.

By default, Herdr Spaces and isolated tmux sessions use the project alias or
directory name. New tabs and windows start with a short ID and adopt the first
session title unless you rename them. Issue launches use the issue key and
title; forks use the source title. Saved shared tmux targets stay unchanged.

</details>

<details>
<summary><strong>Remote files, search &amp; terminals</strong></summary>

Files opens PDFs with continuous scrolling, page navigation, zoom and text search. CSV and TSV use a scrollable table with a fixed header; XLSX adds worksheet selection and displays stored values with number formats. When a formula has no cached result, its formula is shown instead of recalculating it. JSON opens as a collapsible tree, and JSONL supports stepping through records. Use **Source** for the original text. Previews run locally in the browser, without an external document service.

Word (`.docx`) shows headings, paragraphs, tables and embedded images. PowerPoint (`.pptx`) adds page navigation and slide thumbnails. Office layouts are approximate; macros and external content never run. Jupyter notebooks (`.ipynb`) show Markdown, code and saved outputs without a kernel. RDS previews show data frames, matrices, vectors and equal-length named lists from gzip or uncompressed XDR files (versions 2 and 3). R code and model objects are not loaded.

Browse ZIP, TAR, TAR.GZ, GZ and 7z archives without extracting files to disk. ZIP reads the directory and requested entries by byte range. Open individual UTF-8 text entries up to 512 KiB or images up to 4 MiB. AVIF, BMP, TIFF (first image) and HEIC/HEIF previews support zoom. Audio includes playback speed controls for browser-supported MP3, WAV, FLAC, M4A, AAC and Ogg files. Switching away pauses playback without resetting the position or speed.

7z previews use [7z-wasm](https://github.com/use-strict/7z-wasm) (7-Zip by Igor Pavlov, [GNU LGPL with the unRAR restriction](https://github.com/use-strict/7z-wasm/blob/master/License.txt)). The decoder loads only for 7z files.

Text previews show a bounded window. JSON trees can load complete documents up to 2 MiB. Tables show up to 5,000 rows, 100 columns and 100,000 cells. Office files, notebooks and RDS inputs are limited to 16 MiB; Office parts and RDS data to 32 MiB unpacked. RDS parsing supports up to a million cells. Archives and images have a 32 MiB input limit. PDF previews support up to 128 MiB and 5,000 pages. PDF search requires a text layer.

HTML previews are static by default. For trusted reports, turn on **Settings → General → Interactive HTML previews** in this browser. Scripts run in a separate sandbox without access to erga's page or cookies. Local scripts, styles, images, fonts and `fetch()` reads of JSON, GeoJSON, CSV and TSV must stay in the report folder or its subfolders. Interactive HTML is limited to 8 MiB, with up to eight local assets (512 KiB each, 2 MiB total).

Leave **Trusted HTTPS origins** empty for local resources only. To allow external scripts, styles, images or data, list exact origins separated by commas, for example `https://cdn.example.org, https://data.example.org`. Those sites can receive data from the report. Remote data requests still require the site to allow cross-origin reads. Turning interactive previews off restores static rendering.

In the web UI, right-click a file in the explorer, the session's changed-files list, or an open file tab and choose **Download**. This saves the original file, even when its preview is truncated.

```sh
erga machine list
erga machine workspace info <machine>
erga machine file list <machine> --path /path/to/project
erga machine file read <machine> /path/to/project/README.md
erga machine file search <machine> "TODO" --path /path/to/project
erga machine file download <machine> /path/to/report.pdf --output ./report.pdf
erga machine terminal open <machine> --cwd /path/to/project
erga machine terminal list <machine>
erga machine terminal close <machine> <terminal-uuid>
```

</details>

<details>
<summary><strong>Agent integrations, Teams &amp; services</strong></summary>

```sh
# Check or enable Claude Code and Codex integration for the next daemon start
erga ext auto
erga ext auto on

# Update the Copilot extension on each machine, then reload idle sessions in place
erga ext update
erga session extension reload --all --machine <machine>

# Microsoft Teams bridge
erga conn teams accounts
erga conn teams connect <session> --account <account-id>
erga conn teams status --account <account-id>
erga conn teams disconnect --account <account-id>

# Optional self-hosted Bot and delegated Graph routes
erga conn teams bridge status --json
erga conn teams bridge drafts --json

# Control installed systemd user services (status / start / stop / restart)
erga server restart
erga daemon status
```

On startup or reload, the extension probes native processing and background tasks
to recover activity without waiting for a new message. A blue **Waiting** dot means
the foreground is idle and a background task was reported `running`. Resumable
agents reported `idle` do not count as running. Completed interactions and
session errors also refresh activity; newer root events take precedence. Hosts
without a usable processing API remain `unknown` until a live activity event.
Reload and rewind still require confirmed idle activity.

</details>

For personal and group bots, private drafts and explicitly approved owner sends,
see [Teams bridge setup](teams-bridge.md). For the full list of CLI commands and options,
see [CLI coverage](cli-api-coverage.md).

## Configuration & Operations

Config and credentials are stored under `$ERGA_HOME` (default `~/.config/erga`, modes `0700`/`0600`). If you set a custom `ERGA_HOME` or `COPILOT_HOME`, use the same value for both the agent and its daemon.

<details>
<summary><strong>Additional browser login token file</strong></summary>

Allow browser sign-in with an extra private token file alongside the default server token:

```sh
erga server run --login-token-file /path/to/token
```

Or add `"loginTokenFile": "/path/to/token"` under `"server"` in `$ERGA_HOME/config.json`.

- Must be owned by the service user, mode `0600`, <=4096 bytes, containing a single 32–1024 char ASCII token.
- Paste the file's **contents** (not its path) into the browser sign-in form. It grants browser login only—never CLI/API bearer or daemon access.
- Validated on startup; a missing or invalid configured file fails fast instead of weakening auth.

</details>

<details>
<summary><strong>Moving data to a dedicated disk &amp; compaction</strong></summary>

Move `erga`'s local data directory off the config volume while keeping credentials in `$ERGA_HOME`:

```sh
# Stop server and daemon first; original files are kept untouched
erga storage migrate /datadisk/services/erga

# Compact erga metadata databases (never modifies agent history files)
erga storage compact
```

You can also override the data directory via `ERGA_STORAGE_HOME`. Check active Teams connections and open web terminals before restarting services.

</details>

<details>
<summary><strong>Everyday usage notes</strong></summary>

- **No silent resends:** If delivery status is uncertain, `erga` checks status read-only and never automatically resends your prompt.
- **Closing &amp; rewinding:** Closing a session cleanly stops its CLI process while preserving saved history. Editing or rewinding a message requires an idle session and does not roll back workspace files.
- **Desktop &amp; mobile gestures:** Right-click a message on desktop or double-tap message text on touch screens for actions (long-press stays native text selection).

</details>

---

<sub>Interested in contributing? See <a href="../.github/copilot-instructions.md">development conventions</a> and <a href="component-standards.md">web component standards</a>. Third-party asset licenses live in <code>web/assets/</code>.</sub>
