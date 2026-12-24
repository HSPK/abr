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

Run `erga ext auto on` once on each agent machine before starting the erga
daemon. Then use **`codex`** or **`claude`** normally in any project.
erga starts or reuses the [Codex shared App Server](docs/codex.md) and manages
the [Claude Code Mod](docs/claude-code.md). No proxy or model changes are needed.

Existing Claude terminals need `/reload-plugins`. Codex terminals already
running in embedded mode cannot be attached. erga does not import old sessions.

In **[Settings](docs/guide.md#agent-settings)**, select GitHub Copilot,
Codex or Claude Code, then choose the machine to configure.

## Documentation

[Build from source](docs/guide.md#1-install-and-initialize) · [Projects](docs/guide.md#projects) · [CLI reference](docs/guide.md#cli-reference) · [Upgrading from abr](docs/guide.md#releases-and-updates) · [Contributing](.github/copilot-instructions.md)
