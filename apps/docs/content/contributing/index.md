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
| `apps/server/workspace-image/` | Workspace template (NixOS flake) and desktop scripts.    |
| `apps/web/`                    | The web app, grouped by feature.                         |
| `apps/docs/`                   | This documentation site, built with Blume.               |
| `apps/site/`                   | The landing page at crumbli.ng.                          |
| `openapi/`                     | The generated OpenAPI contract and event stream schemas. |

Server code uses [Effect](https://effect.website). Read `AGENTS.md`
before changing it. [Architecture](/contributing/architecture) shows how the
pieces fit.

## Run the server locally

1. Install the Bun version in `.bun-version`.
2. [Configure Authentik](/self-hosting/configuration#authentik).
3. Install dependencies and start the server with file watching from the `bot` root:

   ```bash
   bun install
   bun run dev
   ```

4. Open your configured public URL and select **Sign in with Authentik**.

To run bot chat, [connect a model provider](/getting-started/providers). Tests can opt into local identity with `identity: 'local'`.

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
| Commit         | Checks the Bun version, then runs lint, format check, and typecheck on the whole tree.                                                                                                                                                                                  |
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
the `crumble-server` image. The workspace template ships inside the server, so
a server and its workspaces always match.

1. In one pull request:
   - Set `version` in `apps/server/package.json`.
   - Rename `## Unreleased` in `CHANGELOG.md` to `## X.Y.Z`, and add a new
     empty `## Unreleased` above it.
2. Squash-merge it.
3. Tag the merge commit and push the tag:

   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

The Server image workflow publishes `X.Y.Z` and `latest`. If the server workflow fails right away, check that the tag
matches the version in `apps/server/package.json`. Every push to `main` also
publishes `main` and `sha-…` tags.
