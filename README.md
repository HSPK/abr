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

One daemon connects to one server at a time. Stop it before switching destinations:

```sh
abr daemon run --server https://abr-b.example.com --token-file /private/server-b.token
```

These flags apply to the current run. Keep the local daemon private. Remote
connections require HTTPS/WSS; expose the central server through a TLS reverse
proxy, using [the Nginx example](deploy/nginx.conf.example):

```sh
abr server run --host 0.0.0.0 --port 7789 --allow-remote
```

## Everyday use

- Select a session in the browser to read history and send messages. Enter sends;
  Shift+Enter adds a newline. Stars, search and filters organize the session list.
  Local file links open the original file in a new tab through port **7790**
  (`server run --file-port` to change it). Relative paths use the session's working
  directory; files stream without a file-size cap or HTML modification.
  When using HTTPS, also put the file port behind a TLS reverse proxy.
  Model selection loads the session's current catalog; use **Refresh models** to
  retry or fetch changes. Existing sessions need the updated abr extension loaded.
- Settings provides PWA installation and notification permissions (HTTPS or localhost).
  Enable **Notify when finish** in a session's menu for continuous Working → Idle
  alerts while abr is open. Click a notification to open its session.
- Use `abr session list`, `abr session info <session>` or `abr session send
  <session> "message"` from the CLI. See `abr --help` for more commands.
- `server run` and `daemon run` stay in the foreground. Existing systemd user units
  support commands such as `abr server restart` and `abr daemon status`, plus
  `start`/`stop`. These do not install units; put persistent runtime flags in the unit.
- Daemon restart ends independent machine terminals, not tmux background sessions.
  Server restart disconnects Teams; reconnect it explicitly.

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
