---
title: Contributing
description: How the server repository is laid out, which checks to run, and how to release.
sidebar:
  order: 1
---

Crumble is split across repositories in
[`crumble-project`](https://github.com/crumble-project). The server and the web
app live in `bot`. So does the canonical glossary, `GLOSSARY.md`, which the
[glossary](/reference/glossary) page copies. When a word in the docs and a word
in the code disagree, the glossary wins.

The server and web app are licensed under the
[GNU Affero General Public License v3.0](https://github.com/crumble-project/bot/blob/main/LICENSE)
(`AGPL-3.0-only`). Contributions to `bot` are accepted under the same license.

## Repository Layout

`bot` is a Bun workspace:

| Path                           | Contents                                                 |
| ------------------------------ | -------------------------------------------------------- |
| `apps/server/src/`             | Server feature modules, with tests next to the code.     |
| `apps/server/drizzle/`         | SQLite migrations for the product store.                 |
| `apps/server/skills/`          | Default skills that ship with the server.                |
| `apps/server/workspace-image/` | Guest manifest, Dockerfile, and desktop scripts.         |
| `apps/web/`                    | The web app, grouped by feature.                         |
| `apps/docs/`                   | This documentation site, built with Blume.               |
| `apps/site/`                   | The landing page at crumbli.ng.                          |
| `openapi/`                     | The generated OpenAPI contract and event stream schemas. |

Server code uses [Effect](https://effect.website). Read `AGENTS.md`
before changing it. [Architecture](/contributing/architecture) shows how the
pieces fit.

## Run credential-free local development

Use Bun 1.4.4 and Node.js 24 or later. Bot chat runs in-process on Pi, without a separate agent binary or runtime selector. From the `bot` root:

1. Start Crumble and Emulate:

   ```bash
   bun run dev:emulate
   ```

2. Open `http://127.0.0.1:7338`.
3. Create a local development account, or sign in to an existing account in this isolated profile.
4. Create a bot with the preconfigured **Emulate (local)** provider and one of the scenario models.
5. Send the bot a message.

Emulate returns scripted responses through Pi's real HTTP transport, without provider keys or model inference.
The model picker offers only these local scenarios:

| Model          | Behavior                                                                                |
| -------------- | --------------------------------------------------------------------------------------- |
| `local-reply`  | Returns a fixed reply.                                                                  |
| `local-stream` | Streams a fixed reply incrementally.                                                    |
| `local-tool`   | Calls the actual `history_search` tool, receives its result, and returns a final reply. |
| `local-error`  | Returns a provider error with HTTP status `400`.                                        |
| `local-stall`  | Stalls the stream for 30 seconds. As the owner, select **Stop** to cancel it.           |

Account and chat data persist in `.cache/emulate/data` between runs. This directory is not automatically reset.
The profile never opens the ordinary `data` directory or imports its saved provider credentials.
Emulator state resets on restart. Press `Ctrl+C` to close Crumble and the emulator services owned by the command.

If Emulate is unavailable or a request does not match a scenario, the operation fails visibly.
Fallback to a live model provider is forbidden.

This profile does not provide workspaces or emulate GitHub, Google Workspace, payments, or other services.
It is not a full network sandbox: integrations you enable manually can make external requests.

Run emulator-backed verification separately:

```bash
bun run check:emulate
```

This command is local-only. It does not run in CI, default tests, or `bun run check`.
Existing `fauxProvider` tests are retained. Ordinary `bun run dev` and `bun run start` require
[Authentik configuration](/self-hosting/configuration#authentik) and fail startup without it.
Local identity is limited to isolated development profiles and explicit programmatic tests with `identity: 'local'`.

## Running the Checks

From the `bot` root:

```bash
bun run check   # lint, format check, typecheck, contract drift, and unit tests
bun run fix     # format and apply lint fixes
bun run ui:add COMPONENT  # add a shadcn/ui component to apps/web
```

`bun install` sets up the Git hooks in `.githooks/`. The commit and push
hooks require the Bun version in `.bun-version`, which CI also uses. Skip them once with
`--no-verify`:

| Hook           | Runs                                                                                                                                                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit         | Generates and stages OpenAPI artifacts from staged sources, then runs the steering-file path check, lint, format check, and typecheck on the whole tree.                                                                                                                |
| Commit message | Rejects a commit subject that isn't a Conventional Commit, such as `feat(web): add bot avatars`. Pull request titles get the same check in CI.                                                                                                                          |
| Push           | Runs the PR checks against the pushed commit and a freshly fetched `origin/main` (`bun install --frozen-lockfile`, `bun run check`, contract validation and compatibility, and `apps/docs` / `apps/site` when changed). Refuses dirty trees or un-checked-out branches. |

Unit test jobs in CI must finish in two minutes or less.

## Changing the Database Schema

Store tables live in each feature's `schema.ts` or `schema.<part>.ts`, which
`apps/server/drizzle.store.config.ts` finds automatically. Edit the schema,
then generate the migration from the `bot` root:

```bash
bun run --cwd apps/server db:generate --name short_description  # store.sqlite
```

## Changing the API Contract

Route and event schemas in `apps/server/src/contract/` generate everything in
`openapi/`. After changing them, regenerate and commit the files:

```bash
bun run openapi:generate
```

`bun run openapi:check` fails if the generated files are out of date, and
`bun run check` runs it for you.

The web client validates JSON responses against the route schema for the returned HTTP status.
Pass the route name to `api`, `call`, or `bodyOf`, such as `api("listAgents", "/v1/agents")`.
Mock responses in UI tests must match the schema and status, including required fields and UUID formats.

## Releasing

`apps/server/package.json` holds the version. A release publishes
`crumble-server`, `crumble-workspace`, and `crumble-workspace-desktop` with the
same version, so a server and its workspace images always match.

1. In one pull request:
   - Set `version` in `apps/server/package.json`.
   - Rename `## Unreleased` in `CHANGELOG.md` to `## X.Y.Z`, and add a new
     empty `## Unreleased` above it.
   - Update the image tags in `apps/docs`.
2. Squash-merge it.
3. Tag the merge commit and push the tag:

   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

The Server image and Workspace images workflows publish `X.Y.Z` and `latest`
for each image. If the server workflow fails right away, check that the tag
matches the version in `apps/server/package.json`. Every push to `main` also
publishes `main` and `sha-…` tags.
