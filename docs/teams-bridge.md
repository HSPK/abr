# Teams bridge

`erga server` can host one optional bridge with separate Bot and delegated
Microsoft Graph identities. Without `teams-bridge.json` it opens no new ports.
The existing `erga conn teams connect` and `send` commands still use Agency
personal chat, not Graph. Do not replace the shared Agency manifest.

| Route | Inbound | Outbound |
| --- | --- | --- |
| `personal` + `bot` | Only the configured owner | Bot reply to the same personal chat |
| `groupChat` + `bot` | Allowed people directly mentioning the Bot by default | Bot reply to the whole group |
| `groupChat` + `draft` | Optional Graph notification when an allowed person mentions the owner | Private draft; sending as the owner requires explicit, one-time approval |

The **sender list controls who can prompt the session**, not who can see a
group reply. Use a separate Copilot extension session per route, with a workspace,
credentials and tool permissions appropriate for that audience. A session is
not an OS sandbox. Do not give a team session private project data or access
to the owner's erga server credentials. Only grant access to trusted senders.
These routes accept text, not slash commands or approvals. Review any pending
Copilot interaction separately in erga. No Teams message can approve a draft.

## Setup

1. Get the full `id` and current `generation` from `erga session info <session> --json`.
   Use a dedicated session, not one connected to Agency. Get the tenant and user
   **object IDs** from Entra. For a group, use the chat ID in a copied Teams
   message link, URL-decoded once, not a title or a channel ID.
2. For Bot routes, register a single-tenant Teams bot and set its client secret
   in the **server service environment**. Configure its messaging endpoint as
   `https://bridge.example.com/api/messages`. Reverse proxy only that POST path
   to `http://127.0.0.1:3978/api/messages`, preserving the Authorization header.
   Adapt [the manifest template](teams-manifest.json): replace the Teams app ID,
   bot ID, developer data and URLs; package it as `manifest.json` with your
   `color.png` and `outline.png`. Install in the intended chat under tenant policy.
   This integration targets the commercial Teams service.
3. For history or owner drafts, register an Entra public client with device code
   flow and delegated `Chat.Read`. Add `ChatMessage.Send` **only** for owner
   sends. `Chat.Read` is broader than a single chat; erga restricts operations
   to configured chat IDs and the pinned tenant and owner. To receive mentions
   of the owner, configure a public HTTPS `notificationUrl` and proxy only
   its POST path and query string to the same path on `127.0.0.1:3979`.
   Omit `notificationUrl` to skip subscriptions and use manual drafts/history.
   Do not forward either callback to the erga management API.
4. Create `$ERGA_HOME/teams-bridge.json` on the server (directory `0700`,
   file `0600`, both owned by the service user). Substitute real values.
   Omit unused `bot` or `graph` sections and their routes. Use different
   callback ports. Each route ID, session and `(tenant, chatId, mode)` must
   be unique.

```json
{
  "version": 1,
  "bot": {
    "tenant": "<tenant-uuid>", "appId": "<bot-uuid>",
    "secretEnv": "ERGA_TEAMS_BOT_SECRET", "port": 3978
  },
  "graph": {
    "tenant": "<tenant-uuid>", "clientId": "<public-client-uuid>",
    "ownerOid": "<owner-uuid>", "port": 3979, "allowSend": false,
    "notificationUrl": "https://bridge.example.com/graph/notifications"
  },
  "routes": [
    {
      "id": "personal", "mode": "bot", "kind": "personal",
      "tenant": "<tenant-uuid>", "chatId": "discover",
      "ownerOid": "<owner-uuid>", "senders": ["<owner-uuid>"],
      "sessionId": "<personal-session-id>", "generation": "<generation>"
    },
    {
      "id": "team", "mode": "bot", "kind": "groupChat", "trigger": "mention",
      "tenant": "<tenant-uuid>", "chatId": "19:example@thread.v2",
      "ownerOid": "<owner-uuid>", "senders": ["<colleague-uuid>", "<owner-uuid>"],
      "sessionId": "<team-session-id>", "generation": "<generation>"
    },
    {
      "id": "assistant", "mode": "draft", "kind": "groupChat",
      "tenant": "<tenant-uuid>", "chatId": "19:example@thread.v2",
      "ownerOid": "<owner-uuid>", "senders": ["<colleague-uuid>"],
      "sessionId": "<draft-session-id>", "generation": "<generation>"
    }
  ]
}
```

Run `erga conn teams bridge login` locally as the service user if Graph is
configured. Sign in as the configured owner. The private MSAL cache stays on
that host. This does not change Azure CLI's default account. Repeat login
after changing permissions. Restart **only the server** when idle to apply
configuration, then check `erga conn teams bridge status --json`.

For `personal` discovery, send the Bot one message as the owner. Check
`discoveredChatId`, replace `discover` with that exact conversation ID
and restart. Discovery never runs a prompt. `connected` refers to the
session binding. `botReady` requires an authorized incoming message since
startup or recovery of a pending authenticated message. `subscribed` indicates
a current Graph subscription. If subscriptions fail, check the callback and
login, then restart; Agency and Bot routes are independent. After a Bot
uninstall, verify reinstallation and restart before using the route again.
Graph subscriptions are separate: remove the draft route and restart to
stop them. A changed session generation needs an explicit config update.

To process **all allowed users' messages** rather than just direct Bot
mentions, set the Bot group route's `trigger` to `all` and add
[`ChatMessage.Read.Chat` application RSC](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/enable-receive-all-chat-messages)
to the package, including `webApplicationInfo`. Explain the data access in
the app description and obtain consent when installing/upgrading it. This
does not authorize sending as a person.

## Read, send and review

```sh
erga conn teams bridge status --json
erga conn teams bridge history team --limit 20 --json
erga conn teams bridge send team "Bot announcement" --revision <status-revision>
erga conn teams bridge draft assistant "Proposed reply" --revision <status-revision>
erga conn teams bridge drafts --json
erga conn teams bridge reject <draft-id> --revision <reviewed-revision>
# Alternatively, only after checking the account, chat and full text:
erga conn teams bridge approve <draft-id> --revision <reviewed-revision>
erga conn teams bridge receipt <delivery-id> --json
```

Graph verifies the group ID, chat type and hosting tenant before accessing
the group. History reads one recent Graph page (1–50), showing only the owner and
allowed senders in chronological order. No chat history is imported.
Before acknowledging a callback, the bridge queues up to 64 pending inputs
in the server's SQLite worker. A Bot input holds the pending message and
verified return address; a Graph notification holds only identifiers. Only
unclaimed work for the same binding can resume after restart, for up to
15 minutes. The bridge does not resubmit a claimed command or silently
send a reply to a different session. Bot replies and generated drafts
use the exact accepted native message ID.
As with any session, prompts and answers can remain in its native history.
Pending drafts expire after 15 minutes or on restart. To edit, reject and
create a new draft. Set `graph.allowSend` to `true` and grant the send scope
before enabling approvals. Approval uses the draft ID as the delivery ID.
The bridge claims delivery before sending. If the outcome is unknown,
check the receipt and the chat; do not automatically send again.
