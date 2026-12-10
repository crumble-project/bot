---
title: Configuration
description: Environment variables for the Crumble server, and what to set before exposing it to a network.
sidebar:
  order: 1
---

You configure the server with environment variables. Most have sensible
defaults, and the ones that don't are the ones this page spends time on.

When you run `bun run dev`, the coding and desktop images default to their
published `:main` versions. Every other startup command leaves both images
unset. Bot chat runs only on Pi, in-process, with no separate binary or runtime selector.
Station coding jobs are optional and off by default. Desktop jobs remain deferred, regardless of workspace configuration.

## Station coding jobs

Station is optional and off by default. To connect it, set both variables and restart Crumble:

```bash
CRUMBLE_STATION_URL=https://station.example
CRUMBLE_STATION_TOKEN=STATION_TOKEN
```

Replace `STATION_TOKEN` with your Station bearer token and the example URL with your Station server's URL.
Keep the token in the server's secret environment, not a bot's workspace.
Pi chat and direct workspace tools work without Station and keep their existing configuration.
Workspace images don't enable Station jobs. Desktop jobs remain deferred.

Assign a [machine account](/concepts/credentials#machine-accounts) to the bot for signed publication.
Crumble checks that account's current GitHub repository push access at publish time; repository assignments are untrusted hints.
With access and its server-side signing key, Crumble publishes a signed commit and opens a pull request once.
Otherwise, the result stays a reviewable, downloadable patch. Retries reuse the publication instead of opening another pull request.
Station receives a repository snapshot and bounded task prompt, without credential, signing-key, or provider-token grants.
Job activity and artifacts are retained for 30 days. See [coding jobs](/concepts/workspaces#jobs).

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

Web and native users select **Sign in with Authentik**. First sign-in creates a new Crumble account automatically.
Admins belong to `crumble-admins`, or the group named by `CRUMBLE_AUTHENTIK_ADMIN_GROUP`.
There is no first-user promotion. Crumble has no production user creation, editing, deletion, invites, or sign-up settings.
Manage identities and application access in Authentik. Admins still manage shared workspace settings in **Settings** > **Coding**.

Crumble introspects OAuth tokens approximately every 60 seconds. Disabled users and revoked tokens lose session access on a subsequent check, not instantly.
A denied check closes the account runtime: bots, automations, workspaces, and gateways stop. Data stays intact.
Authentik outages also deny access and stop runtimes; later checks allow recovery when access is valid again.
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

Use `bun run dev:emulate` for an isolated, credential-free profile with local identity and scripted model replies.
Ordinary `bun run dev` still requires Authentik configuration.
Local identity is allowed only in isolated development profiles or explicit programmatic tests with `identity: 'local'`.
Missing Authentik configuration never enables a production fallback.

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

## Push Notifications

Without push keys, the apps post local notifications only while they're
connected to the server. To reach a phone in the background, give the server
keys for the Apple Push Notification service (APNs), Firebase Cloud Messaging
(FCM), or both. Only keys that belong to the app's developer can reach that
build of the app, so this works for apps you sign yourself.

Put the APNs `.p8` key and the FCM service account JSON in a folder outside the
repository, readable by the container's `bun` user, then start the server:

```bash
CRUMBLE_PUSH_KEYS_DIR=/srv/crumble/push-keys \
CRUMBLE_APNS_TEAM_ID=TEAM_ID \
CRUMBLE_APNS_KEY_ID=KEY_ID \
CRUMBLE_APNS_PRIVATE_KEY_PATH=/run/crumble-push/AuthKey_KEY_ID.p8 \
CRUMBLE_APNS_ALLOWED_TOPICS=ng.crumbli.ios \
CRUMBLE_FCM_SERVICE_ACCOUNT_PATH=/run/crumble-push/fcm-service-account.json \
  docker compose -f compose.yaml -f compose.push.yaml up -d
```

Set all four `CRUMBLE_APNS_*` variables or none. A partial or invalid push
configuration stops accounts from starting, with an error that begins
`Push configuration:`. `GET /v1/push` shows which transports are active.

New pushes become eligible at least three seconds after entering the server's
queue. This delay is fixed, not configurable. Before each delivery or retry,
the server suppresses pushes to every device when the reply was acknowledged
as displayed or its bot chat is active in any reporting client.
Suppressed pushes do not return when you leave the chat.

The web app reports attention only while the chat is displayed in a visible,
focused tab. It acknowledges the exact reply text or loaded request card when
that content enters the viewport. Presence alone does not mark a reply seen.

Apple and Android clients still register devices and receive pushes. Their
foreground chats do not report attention until those clients adopt the new
[chat attention API](/contributing#chat-attention-api). Browser notifications
and unread counters are unchanged.

## Environment Variables

| Variable                          | Default           | Purpose                                                                                                   |
| --------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------- |
| `CRUMBLE_DATA_DIR`                | `./data`          | Where the server stores accounts and all account data.                                                    |
| `CRUMBLE_HOST`                    | `127.0.0.1`       | Listen address. Keep it on loopback unless the server is behind HTTPS.                                    |
| `CRUMBLE_PORT`                    | `7337`            | Listen port.                                                                                              |
| `CRUMBLE_PUBLIC_URL`              | Unset             | Public `https://` address, used for sign-in and for MCP OAuth client metadata.                            |
| `CRUMBLE_AUTHENTIK_ISSUER`        | Required          | Full Authentik provider issuer URL, including its application path.                                       |
| `CRUMBLE_AUTHENTIK_CLIENT_ID`     | Required          | Authentik OIDC client ID.                                                                                 |
| `CRUMBLE_AUTHENTIK_CLIENT_SECRET` | Required          | Authentik OIDC client secret.                                                                             |
| `CRUMBLE_AUTHENTIK_ADMIN_GROUP`   | `crumble-admins`  | Authentik group granting admin access.                                                                    |
| `CRUMBLE_AUTH_MIGRATION`          | Unset             | Set to `1` temporarily to link existing local accounts.                                                   |
| `CRUMBLE_MASTER_KEY`              | Unset             | 32 random bytes in base64 that wrap each account's encryption key. See [Encryption Key](#encryption-key). |
| `CRUMBLE_SKILLS_DIR`              | `./skills`        | Directory of default skills (reloaded live; follows symlinked folders).                                   |
| `CRUMBLE_STATION_URL`             | Unset             | Optional Station server URL for coding jobs; set with `CRUMBLE_STATION_TOKEN`.                            |
| `CRUMBLE_STATION_TOKEN`           | Unset             | Server-side Station bearer token. Station is off by default.                                              |
| `CRUMBLE_WORKSPACE_BACKEND`       | Microsandbox      | Set to `railway` to run workspaces on Railway. See [Set Up Workspaces](/self-hosting/workspaces).         |
| `CRUMBLE_WORKSPACE_IMAGE`         | Unset             | Microsandbox image for direct workspace tools. Does not enable jobs.                                      |
| `CRUMBLE_WORKSPACE_DESKTOP_IMAGE` | Unset             | Microsandbox image with a desktop. Does not enable desktop jobs.                                          |
| `CRUMBLE_RAILWAY_REGION`          | Railway's default | Region for new Railway workspaces, such as `europe-west4`.                                                |
| `NODE_ENV`                        | Unset             | Set to `production` to minify the web app.                                                                |

## Restore Pi chat

Back up the complete data directory before upgrading. Bot chat reads the existing per-bot Pi stores at
`users/USER_ID/agents/BOT_ID.sqlite` under `CRUMBLE_DATA_DIR`. Replace `USER_ID` and `BOT_ID` with the account and bot IDs.
Earlier Pi chats resume from these stores. Chats created during the Axon-only period are lost; they are not imported into Pi.
Profiles, memory, skills, files, and schedules remain unchanged.

Coding jobs use the optional Station connection. Desktop jobs remain deferred.
There is no runtime switch or Axon binary to configure.

## Upgrade from group chats

Back up the complete data directory before upgrading. Group chats are removed permanently during startup, including their histories, pins, queued notifications, and group-only uploads. This includes private group histories inside member bots' stores.

Member bots, direct bot chats, memories, skills, and bot libraries remain. Files still referenced by a bot library are preserved. The upgrade removes group provenance from retained memories and learned changes, but keeps their content and revert history.

Group APIs and older clients' group features no longer work. There is no export or conversion into bot chats. Cleanup finishes before bots or notification workers start and retries after interruption. A cleanup failure prevents startup. Restore the backup with the previous server version to recover removed data.
