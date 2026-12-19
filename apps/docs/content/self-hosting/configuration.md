---
title: Configuration
description: Environment variables for the Crumble server, and what to set before exposing it to a network.
sidebar:
  order: 1
---

You configure the server with environment variables. Most have sensible
defaults, and the ones that don't are the ones this page spends time on.

When you run `bun run dev`, workspaces are on. Other startup commands need
`CRUMBLE_WORKSPACES=1`. Bot chat runs on [Axon](#run-bots-on-axon), which needs `CRUMBLE_AXON_BIN` and a Soma model.
Bots work in their workspace directly from the chat; there are no coding jobs or desktop jobs.

Development uses the same workspace template as production, including its bundled default skills.
To change defaults, rebuild the workspace image and select the rebuilt image.
Development startup doesn't configure or load default skills into workspaces.

## Expose the server

1. Configure [Authentik](#authentik) before starting the server.
2. Put the server behind a reverse proxy that serves HTTPS.
3. Set `CRUMBLE_PUBLIC_URL` to the public `https://` origin.

If sign-in fails through the proxy, check that `CRUMBLE_PUBLIC_URL` matches the browser address and Authentik callback.

## Authentik

Authentik is the only production identity source. Normal startup fails without these variables:

```bash
CRUMBLE_PUBLIC_URL=https://crumble.example
CRUMBLE_AUTHENTIK_ISSUER=https://auth.example/application/o/crumble/
CRUMBLE_AUTHENTIK_CLIENT_ID=CLIENT_ID
CRUMBLE_AUTHENTIK_CLIENT_SECRET=CLIENT_SECRET
```

Replace `CLIENT_ID` and `CLIENT_SECRET` with your Authentik provider credentials. Replace the example origins with your addresses.
The issuer must be the full provider issuer URL, including `/application/o/crumble/`, not just the Authentik origin.

1. Create an OpenID Connect (OIDC) provider and application in Authentik.
2. Register the exact callback `https://crumble.example/api/auth/callback/authentik`, using your `CRUMBLE_PUBLIC_URL` origin.
3. Allow the scopes `openid profile email offline_access`.
4. Configure userinfo to include `groups`, `email`, and `email_verified`.
5. Assign application access and admin group membership in Authentik.
6. Configure the environment variables and restart Crumble.

Select **Sign in with Authentik**. First sign-in creates a new Crumble account automatically.
Admins belong to `crumble-admins`, or the group named by `CRUMBLE_AUTHENTIK_ADMIN_GROUP`.
There is no first-user promotion. Crumble has no production user creation, editing, deletion, invites, or sign-up settings.
Manage identities and application access in Authentik. Admins still manage shared workspace settings in **Settings** > **Coding**.

Crumble introspects OAuth tokens approximately every 60 seconds. Disabled users and revoked tokens lose session access on a subsequent check, not instantly.
A denied check closes the account runtime: bots, automations, workspaces, and gateways stop. Data stays intact.
During an Authentik outage, Crumble blocks access and stops runtimes but keeps your session. Protected API requests return `503` instead of asking you to sign in again. The web client retries queries automatically. Once access is verified again, retry any failed sends or uploads.
**Verify real Authentik disablement, revocation, group claims, and outage recovery before deployment.**

Signing out of Crumble ends only the Crumble session. It does not sign you out of Authentik globally.

### Link existing accounts

Existing accounts must be linked explicitly. Matching email addresses never link accounts automatically.

1. Stop Crumble and [back up the complete data directory](/self-hosting/backups), including encryption keys.
2. Configure Authentik as described in [Authentik](#authentik).
3. Set `CRUMBLE_AUTH_MIGRATION=1` and start Crumble.
4. Ask each existing user to select **Link existing account** and sign in with their old email/password or passkey.
5. Ask each user to open **Account**, select **Link Authentik**, and authenticate with Authentik.
6. After users link their accounts, unset `CRUMBLE_AUTH_MIGRATION` and restart Crumble.

Linking preserves the existing user ID, history, and bots. Migration temporarily permits old local sign-in only for this transition.
Unlinked accounts fail closed after migration is disabled. Their data remains; Crumble does not delete them automatically.
Keep the original hostname during migration if users need existing passkeys, which are bound to that hostname.

### Local development

`bun run dev` requires Authentik configuration. Programmatic tests can opt into local identity with `identity: 'local'`.
Missing Authentik configuration never enables a fallback.

## Encryption Key

Each account encrypts its credentials with its own key. Where that key lives
depends on `CRUMBLE_MASTER_KEY`.

Without a master key, the account key sits in `.secret.key`, next to the
database it protects, and the server says so at startup. Anyone who can read
the data directory, or a backup of it, can decrypt the credentials.

To keep a usable key out of the data directory, generate a master key and
store it with the server's other secrets:

```bash
openssl rand -base64 32
```

Set `CRUMBLE_MASTER_KEY` to it and restart the server. On start, each
account's key is wrapped with the master key and stored in
`.secret.key.wrapped`, and the plain `.secret.key` is deleted. New accounts
only ever get the wrapped file.

From then on, the server refuses to start an account if `CRUMBLE_MASTER_KEY`
is missing or different, and it never replaces a key that has encrypted data.
**If you lose the master key, the account's credentials can't be recovered.**

### Removing the Master Key

Stop the server first. Then, in each account's directory,
`CRUMBLE_DATA_DIR/users/USER_ID`, unwrap the key with the master key still in
the environment:

```bash
bun -e 'const c = require("node:crypto"), f = require("node:fs");
const [iv, tag, data] = f.readFileSync(".secret.key.wrapped", "utf8").trim().split(":").map((p) => Buffer.from(p, "base64"));
const d = c.createDecipheriv("aes-256-gcm", Buffer.from(process.env.CRUMBLE_MASTER_KEY ?? "", "base64"), iv);
d.setAuthTag(tag);
const key = Buffer.concat([d.update(data), d.final()]);
if (key.length !== 32) throw new Error("not an account key");
const fd = f.openSync(".secret.key", "wx", 0o600);
f.writeSync(fd, key);
f.fsyncSync(fd);
f.closeSync(fd);' && sync && rm .secret.key.wrapped
```

The wrapped file is deleted only after the plain key is unwrapped and saved to
disk. If unwrapping fails, both files stay as they were.

Then unset `CRUMBLE_MASTER_KEY` and start the server.

## Environment Variables

| Variable                          | Default          | Purpose                                                                                                                                                                  |
| --------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CRUMBLE_DATA_DIR`                | `./data`         | Where the server stores accounts and all account data.                                                                                                                   |
| `CRUMBLE_HOST`                    | `127.0.0.1`      | Listen address. Keep it on loopback unless the server is behind HTTPS.                                                                                                   |
| `CRUMBLE_PORT`                    | `7337`           | Listen port.                                                                                                                                                             |
| `CRUMBLE_PUBLIC_URL`              | Unset            | Public `https://` address, used for sign-in and for MCP OAuth client metadata.                                                                                           |
| `CRUMBLE_AUTHENTIK_ISSUER`        | Required         | Full Authentik provider issuer URL, including its application path.                                                                                                      |
| `CRUMBLE_AUTHENTIK_CLIENT_ID`     | Required         | Authentik OIDC client ID.                                                                                                                                                |
| `CRUMBLE_AUTHENTIK_CLIENT_SECRET` | Required         | Authentik OIDC client secret.                                                                                                                                            |
| `CRUMBLE_AUTHENTIK_ADMIN_GROUP`   | `crumble-admins` | Authentik group granting admin access.                                                                                                                                   |
| `CRUMBLE_AUTH_MIGRATION`          | Unset            | Set to `1` temporarily to link existing local accounts.                                                                                                                  |
| `CRUMBLE_MASTER_KEY`              | Unset            | 32 random bytes in base64 that wrap each account's encryption key. See [Encryption Key](#encryption-key).                                                                |
| `CRUMBLE_WORKSPACES`              | Unset            | Set to `1` to run workspaces, with the bot desktop. See [Set Up Workspaces](/self-hosting/workspaces).                                                                   |
| `CRUMBLE_WORKSPACE_TEMPLATE`      | Unset            | A workspace template you built yourself, used instead of the bundled one. See [Building the Template Yourself](/self-hosting/workspaces#building-the-template-yourself). |
| `CRUMBLE_AXON_GUEST_BIN`          | Unset            | Path on the server to the Linux Axon binary for the VM architecture. Required for workspace tools.                                                                       |
| `CRUMBLE_AXON_BIN`                | Unset            | Path to the Axon server executable. Required for new bot turns. See [Run Bots on Axon](#run-bots-on-axon).                                                               |

## Run Bots on Axon

Axon runs every bot turn. It replaces Pi Durable for bot chat; there is no Pi fallback and no per-bot engine switch.
New turns need two things:

- **The Axon binary.** Install the Axon server binary yourself and set `CRUMBLE_AXON_BIN` to its path.
  Neither the checkout nor the Docker image is guaranteed to include it.
- **A Soma model.** [Connect Soma](/getting-started/providers) and select a Soma model for each bot.
  Crumble never changes a bot's model for you. A bot with another provider keeps its model and can't start new turns until you switch it.

Without them, you can still open every bot chat and read its history. Only new messages fail, with an error that names what's missing.

Each turn runs in a short-lived `axon rpc` process. The chat shows its activity and streams replies.
A text message you send while the bot works can redirect the current turn. If Axon can’t accept the message,
Crumble queues it for the next turn. Messages with images always queue while a turn is active.
While the turn waits for a tool, a text message first goes to a separate, short-lived Axon process.
To decide, it sees that message, the request the turn is working on, and the last four chat messages before that request, each shortened.
It doesn't see the turn's tool calls or their results, can't use builtins, and can use only reading tools: profile files, chat history, and web search and extraction.
Only a message that's clearly a standalone question, unrelated to the current work, gets an answer from that process at once.
Any other message goes to the current turn as before, for example a correction, an addition, a new task, or a message that process isn't sure about.

### Upgrade from Pi chat

The first time the server opens a bot, Crumble imports its original per-bot Pi store,
`users/USER_ID/agents/BOT_ID.sqlite` under `CRUMBLE_DATA_DIR`, into a chat log that Crumble owns at
`users/USER_ID/agents/chat-log/BOT_ID.sqlite`. Replace `USER_ID` and `BOT_ID` with the account and bot IDs.
The import is one-way: Crumble never writes new chat entries back to the Pi store, and there is no switch back to Pi.
It can't reconstruct chats that are missing from the Pi store, such as chats from an older Axon-only deployment.

If import fails, keep the original store and check the server logs. Stop all writers, check free space for a temporary copy of the database, and retry. The importer supports Pi schema versions 1 and 2 and the main conversation. It does not import side conversations. Don’t replace the source database with an empty file.

Crumble refuses an import that would hide chat history the bot wrote after the upgrade. This happens when a Pi store shows up only after the bot has chatted on Axon, and that store compacts the chat. Pi's summary doesn't cover the newer messages, and Crumble can't tell which came first. The bot's chat doesn't open until you move the Pi store out of `agents/`, which keeps the chat log as it is.

Before upgrading:

1. Let every bot finish its current work. Unfinished Pi turns don't continue after the upgrade.
2. Stop the server and back up the complete data directory. This backup is the only way back to an older server.
3. Select a Soma model for each bot that should keep chatting.
4. Install Axon and set `CRUMBLE_AXON_BIN`. For workspaces, also set `CRUMBLE_AXON_GUEST_BIN` to a Linux binary for the guest architecture. Then upgrade the server.

To return to an older server, stop the server and restore the pre-upgrade backup. Chats from after the upgrade are lost.
Keep the Pi stores, the chat logs, and the Axon execution state under `users/USER_ID/agents/axon/BOT_ID/` in your backups.

### What Axon can do

Axon works directly in the bot’s workspace. It can read, write, and edit files and run commands.
Depending on the bot’s configuration, it can also edit memory, search chat history, search the web,
inspect events, manage schedules, and call supported MCP tools.
On a server with a bot desktop, it can operate the bot desktop directly, starting the desktop when needed.
It does so only for your own messages, from the chat or a message gateway: turns that automations, events,
or other bots start get no desktop control.
It waits while you [take control](/concepts/workspaces#taking-control) of the desktop.
It can also show you a screenshot of a running desktop and send workspace files to the chat.

These cases stop the message with an error; nothing runs elsewhere instead:

- `CRUMBLE_AXON_BIN` is unset, or the binary can't start.
- The bot doesn't use a Soma model.
- Axon can't resume the bot's saved session.

Check the outcome of interrupted actions before asking a bot to repeat them.

## Upgrade from coding and desktop jobs

Coding jobs and desktop jobs are removed for every bot.
Bots do the same work in their chat with [workspace tools](/concepts/workspaces).

Before upgrading:

1. Back up the complete data directory.
2. Let working jobs finish, or select **Stop** in each job's pane, and read the
   reports you still need.
3. Upgrade the server.

If the server can’t stop an old job safely, the affected bot stays unavailable.
Retry the request. If the error persists, check the server logs before restoring the backup.

Work a job hadn't finished doesn't continue after the upgrade, and its report
never arrives. Ask the bot to do that work again in its chat. Existing data
stays in the data directory. API clients must stop using the job endpoints; see
[Removed job endpoints](/reference/api#removed-job-endpoints).

## Upgrade to workspace attachments

Back up the complete data directory and workspace disks before upgrading.
Attachments sent in web chat now reach `/workspace/attachments/<id>/<safe name>`
in the bot's workspace. Sending starts a sleeping workspace; attachment sending
is unavailable without a workspace. Wake or write failures leave the message
unsent and retryable.

Original uploads remain in server storage for transcript downloads, separate
from workspace copies. Existing uploads aren't migrated or copied into
workspaces. Open **Library** in bot details to download an old upload.
Attach it to a new message to put it in a workspace.

## Upgrade from group chats

Back up the complete data directory before upgrading. Group chats are removed permanently during startup, including their histories, pins, queued notifications, and group-only uploads. This includes private group histories inside member bots' stores.

Member bots, direct bot chats, memories, skills, and bot uploads remain. Original uploads referenced by a bot are preserved. The upgrade removes group provenance from retained memories and learned changes, but keeps their content and revert history.

Group APIs and older clients' group features no longer work. There is no export or conversion into bot chats. Cleanup finishes before bots or notification workers start and retries after interruption. A cleanup failure prevents startup. Restore the backup with the previous server version to recover removed data.
