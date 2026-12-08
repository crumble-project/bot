# Accounts

Authentik is the only production identity source. Better Auth manages Crumble sessions at `/api/auth/*`. Set `CRUMBLE_PUBLIC_URL` to your HTTPS origin. Normal startup requires `CRUMBLE_AUTHENTIK_ISSUER` (the full issuer URL), `CRUMBLE_AUTHENTIK_CLIENT_ID`, and `CRUMBLE_AUTHENTIK_CLIENT_SECRET`. See [Authentik configuration](https://docs.crumbli.ng/self-hosting/configuration#authentik).

Users select **Sign in with Authentik**; new accounts are created on first sign-in. Admin access comes from `CRUMBLE_AUTHENTIK_ADMIN_GROUP`, defaulting to `crumble-admins`. There is no first-user promotion or production user management, invite system, or sign-up setting.

To preserve existing accounts, back up first and temporarily set `CRUMBLE_AUTH_MIGRATION=1`. Users select **Link existing account**, sign in with their old email/password or passkey, then select **Account** > **Link Authentik**. Linking requires Authentik authentication and preserves the user ID, bots, and history. Email addresses never auto-link. Disable migration and restart after linking. Unlinked accounts lose access but retain their data; they are not automatically deleted.

Token introspection runs approximately every 60 seconds. Disabled or revoked access denies sessions and closes the account runtime, stopping bots, automations, workspaces, and gateways without deleting data. Authentik outages fail closed too; later checks allow recovery. Verify real Authentik behavior before deployment. Signing out of Crumble does not globally sign out of Authentik.

Each account owns its data under `CRUMBLE_DATA_DIR/users/USER_ID`. The root `auth.sqlite` contains account identities and sessions. Back up `.auth-secret` and every user's `.secret.key` with the databases. With `CRUMBLE_MASTER_KEY` set, each user's key is stored wrapped in `.secret.key.wrapped` instead, and the master key is backed up separately. Shared memories and skills belong to one account, and bundled skills remain read-only server defaults.

Claude Code uses `CRUMBLE_DATA_DIR/users/USER_ID/claude` for its account-specific configuration and `CRUMBLE_DATA_DIR/users/USER_ID/claude-work` as its working directory. The server ignores both `CLAUDE_CONFIG_DIR` and the legacy `CRUMBLE_CLAUDE_CONFIG_DIR` environment variable. It can use one shared executable from `PATH` or `CRUMBLE_CLAUDE_COMMAND`, while each account keeps a separate Claude Code login.

Native clients use browser Authentik sign-in and exchange a short-lived, one-use code for a Crumble bearer token. See the [native authentication contract](https://docs.crumbli.ng/reference/api#native-sign-in). Browser sessions use HTTP-only cookies; writes require the configured `Origin`.

Local identity is limited to isolated development profiles, such as `bun run dev:emulate`, and explicit programmatic tests with `identity: 'local'`. Ordinary `bun run dev` requires Authentik configuration; missing configuration fails startup.

## Claude Code sign-in

Claude Code sign-in is separate from provider API keys. In **Settings**, select **Providers**, find **Claude Code**, and run the displayed sign-in command on the server. The command sets that account's `CLAUDE_CONFIG_DIR` before it runs `auth login`, for example:

```bash
CLAUDE_CONFIG_DIR="/srv/crumble/data/users/USER_ID/claude" claude auth login
```

Run the displayed logout command to remove that account's Claude Code session. Crumble does not perform either command. Status is cached for up to 30 seconds. Refresh the provider list after signing in or out.
