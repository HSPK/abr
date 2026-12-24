# erga

**Get Your Work Done.** A self-hosted workspace for your projects and AI agents.

Link an issue to an agent session, follow progress from your phone and review
the changes on your laptop. Your agents keep running on their own machines
while you coordinate the work in one place.

[Website](https://hspk.github.io/erga/) · [Quick start](#quick-start) · [User guide](docs/guide.md) · [Releases](https://github.com/HSPK/erga/releases)

[![erga showing project issues, linked sessions and milestone progress](site/assets/issues.png)](https://hspk.github.io/erga/#tour)

- **Projects and issues** — Keep notes, milestones and acceptance criteria together. Link sessions to an issue, designate a lead and invite collaborators.
- **Live sessions** — Read native history, inspect tool calls, send prompts and respond to supported approval requests from the browser or CLI.
- **Machine workspaces** — Browse files, review Git diffs and open independent terminals on connected machines with workspace access enabled.

## Quick start

### Install erga

You'll need **Node.js 22.13+**. Download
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

On each machine where your agents run, install their native tools and follow
the [setup instructions for your integrations](docs/guide.md#2-connect-an-agent)
before starting the daemon. You can use different agents on different machines
or link several sessions to the same issue.

See [supported integrations](docs/guide.md#agents--roadmap) for requirements
and the controls available in each session.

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

## License

erga is available under the [MIT License](LICENSE). Third-party assets retain their respective licenses.
