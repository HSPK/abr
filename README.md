# erga

**Get Your Work Done.** One self-hosted workspace for **GitHub Copilot CLI**, **Claude Code** and **OpenAI Codex**.

Start a session in your terminal. Follow it from your phone, send a follow-up
from your laptop and review the changes against the original issue. The agent
keeps running on the machine where you started it.

[Website](https://hspk.github.io/erga/) · [Quick start](#quick-start) · [User guide](docs/guide.md) · [Releases](https://github.com/HSPK/erga/releases)

[![erga showing project issues, linked sessions and milestone progress](site/assets/issues.png)](https://hspk.github.io/erga/#tour)

- **Projects and issues** — Keep notes, milestones and acceptance criteria together. Link sessions to an issue, designate a lead and invite collaborators.
- **Live sessions** — Read native history, inspect tool calls, send prompts and respond to supported approval requests from the browser or CLI.
- **Machine workspaces** — Browse files, review Git diffs and open independent terminals on connected machines with workspace access enabled.

## Quick start

### Install erga

You'll need **Node.js 22.13+** and the CLI for each agent you want to use.
For multi-agent setup, use **erga v0.1.18 or newer**. Download
[erga-runtime.tar.gz](https://github.com/HSPK/erga/releases/latest/download/erga-runtime.tar.gz)
and run these commands from the download directory:

```sh
mkdir erga-runtime &&
cd erga-runtime &&
tar -xzf ../erga-runtime.tar.gz &&
npm ci --omit=dev &&
npm link && erga init
```

Keep the linked folder in place. You can also [build from source](docs/guide.md#1-install-and-initialize).

### Native integrations

On each machine, run the setup command for your agent **before starting the daemon**.
`erga ext auto on` enables both Claude Code and Codex in one step. If you also
use Copilot, run `erga ext install` too.

| Agent | One-time setup | Start or reconnect |
| --- | --- | --- |
| [GitHub Copilot CLI](docs/guide.md#2-connect-an-agent) | `erga ext install` | Run `copilot` or reload extensions in an existing session. |
| [Claude Code](docs/claude-code.md) | `erga ext auto on` | Run `claude` or use `/reload-plugins` in an existing terminal. |
| [OpenAI Codex](docs/codex.md) | `erga ext auto on` | Run `codex` on the shared App Server. Embedded sessions need to be reopened there. |

Claude Code and Codex connect to live sessions on Linux and macOS without
importing old conversations. Background launch, forks, in-session model
switching and Microsoft Teams are Copilot-specific.

### Start the services

Run these commands in separate terminals, then start your agent as usual:

```sh
erga server run     # Terminal 1
erga daemon run     # Terminal 2
```

Open [127.0.0.1:7789](http://127.0.0.1:7789/) and sign in with the output of
`erga token server`. Keep the token private. Use [HTTPS for remote access](docs/guide.md#multi-machine--remote-setup).

For files, terminals and [per-machine agent settings](docs/guide.md#agent-settings),
start the daemon with `erga daemon run --workspace-root "$HOME"` instead.
The starting folder is **not** a sandbox. Workspace access uses the daemon
user's OS permissions.

## Documentation

[Build from source](docs/guide.md#1-install-and-initialize) · [Projects](docs/guide.md#projects) · [CLI reference](docs/guide.md#cli-reference) · [Upgrading from abr](docs/guide.md#releases-and-updates) · [npm](https://www.npmjs.com/package/erga-cli) · [Contributing](.github/copilot-instructions.md)
