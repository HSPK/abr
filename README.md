# erga

**Get Your Work Done.** A self-hosted workspace for your projects and AI agents.

Link an issue to an agent session, follow progress from your phone and review
the changes on your laptop. Your agents keep running on their own machines
while you coordinate the work in one place.

[Website](https://hspk.github.io/erga/) · [Quick start](#quick-start) · [npm](https://www.npmjs.com/package/erga-cli) · [User guide](docs/guide.md) · [Releases](https://github.com/HSPK/erga/releases)

[![erga showing project issues, linked sessions and milestone progress](site/assets/issues.png)](https://hspk.github.io/erga/#tour)

- **Projects and issues** — Keep notes, milestones and acceptance criteria together. Link sessions to an issue, designate a lead and invite collaborators.
- **Live sessions** — Read native history, inspect tool calls, send prompts and respond to supported approval requests from the browser or CLI.
- **Machine workspaces** — Browse files, review Git diffs and open independent terminals on connected machines with workspace access enabled.

## Quick start

**1. Install and initialize.** You need Node.js 22.13+ and the CLI for your agent.

```sh
npm install -g erga-cli
erga init
```

**2. Connect your agent.** Run the command for each integration you use:

| Agent | One-time setup |
| --- | --- |
| GitHub Copilot CLI | `erga ext install` |
| Claude Code and Codex (Linux or macOS) | `erga ext auto on` |

**3. Start erga.** Run these in separate terminals and leave both running:

```sh
erga server run   # Terminal 1
erga daemon run   # Terminal 2
```

**4. Sign in.** In your project terminal, run `erga token server` and paste the
token into [http://127.0.0.1:7789](http://127.0.0.1:7789/). Keep it private.
Start `copilot`, `claude` or `codex` as usual. The session appears in erga.
Use [HTTPS for remote access](docs/guide.md#multi-machine--remote-setup).

For files, terminals and [per-machine agent settings](docs/guide.md#agent-settings),
start the daemon with `erga daemon run --workspace-root "$HOME"` instead.
The starting folder is **not** a sandbox. Workspace access uses the daemon
user's OS permissions.

## Documentation

[Build from source](docs/guide.md#1-install-and-initialize) · [Agent setup](docs/guide.md#2-connect-an-agent) · [Projects](docs/guide.md#projects) · [CLI reference](docs/guide.md#cli-reference) · [Upgrading from abr](docs/guide.md#releases-and-updates) · [Contributing](.github/copilot-instructions.md)

## License

erga is available under the [MIT License](LICENSE). Third-party assets retain their respective licenses.
