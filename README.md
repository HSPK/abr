# erga

**Get Your Work Done.** Manage GitHub Copilot CLI, Claude Code and Codex sessions across your machines from one self-hosted workspace.

[Website](https://hspk.github.io/erga/) · [User guide](docs/guide.md) · [npm](https://www.npmjs.com/package/erga-cli) · [Releases](https://github.com/HSPK/erga/releases)

[![erga showing project issues, linked sessions and milestone progress](site/assets/issues.png)](https://hspk.github.io/erga/#tour)

Assign an issue to a new or existing session, follow the conversation from your
phone, and review the result before marking it done. Your agent keeps running on
the original machine. You can also inspect files, open a terminal, or use the CLI.

## Quick start

You need **Node.js 22.13+**. This example uses **GitHub Copilot CLI** with
extension support. For other agents, use the [native integrations](#native-integrations)
below instead of `erga ext install`.

```sh
npm install -g erga-cli
erga init
erga ext install
```

Start a new Copilot session or reload its extensions. In two separate terminals, run:

```sh
erga server run     # Terminal 1
erga daemon run     # Terminal 2
```

Open [127.0.0.1:7789](http://127.0.0.1:7789/) and sign in with the output of
`erga token server`. Keep the token private. Use [HTTPS for remote access](docs/guide.md#multi-machine--remote-setup).

## Native integrations

- [Claude Code](docs/claude-code.md): set `ERGA_CLAUDE=1` on the daemon and install
  the erga Mod. Start `claude` or run `/reload-plugins` in an existing session.
- [Codex](docs/codex.md): connect the terminal and erga to the same App Server
  over a private Unix socket. Set `ERGA_CODEX_SOCKET` on the daemon to the
  **absolute socket path**, not a `unix://` URL. erga cannot attach to an
  embedded `codex` session.

## Documentation

[Build from source](docs/guide.md#1-install-and-initialize) · [Projects](docs/guide.md#projects) · [CLI reference](docs/guide.md#cli-reference) · [Upgrading from abr](docs/guide.md#releases-and-updates) · [Contributing](.github/copilot-instructions.md)
