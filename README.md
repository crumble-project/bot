# Crumble

Self-hosted AI bots with persistent memory, continuous chats, and isolated workspaces, built on Bun, SQLite, and Pi Durable.

When the server supports workspaces, every bot can use workspace tools in chat and start coding jobs in the background. Each workspace includes a desktop, so every bot can also start desktop jobs.

On **Send**, the server copies chat attachments into the bot's workspace at `/workspace/attachments/<id>/<safe name>`. Bots and jobs use ordinary workspace tools; original uploads remain available for transcript downloads. Existing uploads aren't migrated or copied into workspaces.

Documentation lives at [docs.crumbli.ng](https://docs.crumbli.ng) ([`apps/docs`](apps/docs)).

## Quick start

Install the Bun version in [`.bun-version`](.bun-version) and [configure Authentik](https://docs.crumbli.ng/self-hosting/configuration#authentik).
Then install dependencies and start Crumble:

```bash
bun install
bun run dev
```

Open your configured public URL and select **Sign in with Authentik**. To run bot chat, [connect a model provider](https://docs.crumbli.ng/getting-started/providers).
For Docker and workspace setup, see [Install the server](https://docs.crumbli.ng/getting-started/server).

## Develop

```bash
bun run check   # Lint, format check, typecheck, contract drift, and unit tests
bun run fix     # Format and apply lint fixes
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [Contributing](https://docs.crumbli.ng/contributing) for repository layout, database migrations, API contract scripts, Git hooks, and releases.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
