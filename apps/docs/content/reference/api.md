---
title: API Reference
description: Authenticate, call the /v1 HTTP API, and subscribe to event streams.
sidebar:
  order: 1
---

Everything the web app does goes through the HTTP API under `/v1`, so anything
you can click, you can script. Every server serves its full contract at
`GET /openapi.json` (OpenAPI 3.1), matching the version it runs. The same file
for the latest source is
[`openapi/openapi.json`](https://github.com/crumble-project/bot/blob/main/openapi/openapi.json).

The API calls bots `agents`, so bot endpoints start with `/v1/agents`. The two
words mean the same thing.

## Authentication

Every `/v1` request needs a Crumble account session.
`GET /health` and `GET /openapi.json` are public.

Production users sign in through Authentik. Local email/password sign-in is available only during
[explicit account migration](/self-hosting/configuration#link-existing-accounts) or in isolated development and test profiles.
There is no production user CRUD, invite API, or sign-up setting. Admin access follows the configured Authentik group.

Browsers use the `better-auth.session_token` cookie. Cookie-authenticated writes require an `Origin` matching the server's configured address.
Signing out ends the Crumble session, not the global Authentik session.

### Desktop sign-in

Cortex uses the same Crumble origin for browser approval and API calls. Route `/api/desktop/` to the Crumble server alongside `/api/auth/`.

1. Send `POST /api/desktop/start` with `{}`. Keep `deviceCode` private and display `userCode` in the desktop app.
2. Open `/api/desktop/verify?code=USER_CODE` in the browser. Approve only if the displayed code matches the desktop app.
3. Send `POST /api/desktop/token` with `{"deviceCode":"DEVICE_CODE"}` every three seconds. Stop after five minutes. HTTP 202 means pending, 403 means denied, and 410 means expired or already used.
4. On HTTP 200, use the returned `token` as a bearer token for `/v1` requests. Send `POST /api/auth/sign-out` with that token to end only the desktop session.

Pending approvals live in memory. A restart cancels them. If you run multiple server instances, route all steps to the same instance.

### Access checks

Crumble introspects OAuth tokens approximately every 60 seconds; disablement and revocation are not instantaneous.
Denied checks invalidate session access and close the account runtime, stopping bots, automations, workspaces, and gateways while retaining data.
Authentik outages fail closed. Later checks allow recovery when access is valid again.
Verify actual Authentik disablement and revocation behavior before deployment.

## Endpoints

| Area                     | Paths                                                                                                                                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Capabilities**         | `GET /v1/capabilities`                                                                                                                                                                                                                                          |
| **Message gateways**     | `GET /v1/message-gateways`, `PUT /v1/message-gateways/{id}`                                                                                                                                                                                                     |
| **Bots**                 | `/v1/agents`, `/v1/agents/{id}`, `POST /v1/agents/{id}/duplicate`                                                                                                                                                                                               |
| **Bot chat**             | `/v1/agents/{id}/chat`, `/v1/agents/{id}/chat/history`, `POST /v1/agents/{id}/messages`, `POST /v1/agents/{id}/abort`, `POST /v1/agents/{id}/compact`, `/v1/agents/{id}/attachments/{entryId}/{index}`                                                          |
| **Jobs**                 | `/v1/agents/{id}/coding-jobs`, `/v1/agents/{id}/coding-jobs/{name}/history`, `POST /v1/agents/{id}/coding-jobs/{name}/cancel`, `/v1/agents/{id}/desktop-jobs`, `/v1/agents/{id}/desktop-jobs/{name}/history`, `POST /v1/agents/{id}/desktop-jobs/{name}/cancel` |
| **Bot desktop**          | `POST /v1/agents/{id}/desktop/viewer`, `/v1/agents/{id}/desktop/control`, `GET /v1/agents/{id}/desktop/status`                                                                                                                                                  |
| **Credentials**          | `/v1/agents/{id}/credentials`, `/v1/agents/{id}/credentials/{name}`, `/v1/agents/{id}/credentials/{name}/uses`                                                                                                                                                  |
| **Logins**               | `/v1/agents/{id}/logins`, `/v1/agents/{id}/logins/{name}`, `/v1/agents/{id}/logins/{name}/uses`                                                                                                                                                                 |
| **Memory changes**       | `/v1/changes`, `POST /v1/changes/{id}/revert`                                                                                                                                                                                                                   |
| **Schedules & activity** | `GET /v1/schedules`, `PATCH /v1/schedules/{id}`, `DELETE /v1/schedules/{id}`, `POST /v1/schedules/{id}/run`, `/v1/executions`, `/v1/activity/feed`                                                                                                              |
| **Event relay**          | `/v1/event-relay`, `/v1/event-sources`, `/v1/event-sources/{id}`                                                                                                                                                                                                |
| **Providers & models**   | `/v1/providers`, `/v1/providers/{provider}`, `POST /v1/providers/soma/oauth`, `POST /v1/providers/soma/oauth/{id}`, `DELETE /v1/providers/soma/oauth/{id}`, `/v1/models`, `/v1/usage`                                                                           |
| **Password managers**    | `/v1/password-managers`, `/v1/password-managers/{id}`                                                                                                                                                                                                           |
| **MCP servers**          | `/v1/mcp-servers`, `/v1/mcp-servers/{id}`, `/v1/mcp-servers/{id}/oauth`, `POST /v1/mcp-servers/{id}/oauth/callback`                                                                                                                                             |

## Workspace attachments

Attachments sent with a bot chat message are saved in that bot's workspace at
`/workspace/attachments/<id>/<safe name>` before the message is submitted.
Sending starts a sleeping workspace. A wake or write failure leaves the message
unsent, so the client can retry using the same request ID.
Attachments require a workspace; text-only messages don't.

Upload raw bytes to `POST /v1/agents/{id}/files`, not JSON or multipart data.
Set `Content-Type` to the file's MIME type and `X-File-Name` to its percent-encoded
UTF-8 name. Files can be up to 100 MB each. The response is `201` with a `file`
object and an `existed` boolean. Uploads of identical bytes reuse the existing ID
for that bot.

Send `POST /v1/agents/{id}/messages` with `content`, `requestId`, and `files`,
an array of up to eight uploaded file IDs. Content can be empty when files are
present. The web client uploads when files are selected, before the owner sends.
Retries reuse the same request ID, content, and file IDs.

Download originals through `GET /v1/agents/{id}/files/{fileId}`. Uploads and
downloads require the same account session as messages. The old library list,
search, description, and delete interfaces are removed. Bots and jobs use
ordinary workspace tools to read and edit attachment copies.

Original uploads remain separate from workspace copies and serve transcript
downloads. Editing or deleting a workspace copy doesn't alter the original.
Existing uploads aren't migrated or copied into workspaces.

## Transcript and display fields

Transcript messages expose `blocks` as an array discriminated by `type`. The
server normalizes provider content before returning it. Image blocks contain
metadata. Use `GET /v1/agents/{id}/files/{fileId}` for original uploads and the
bot attachment endpoint for desktop screenshots.

`TranscriptBlock` and `JobHistoryItem` are named OpenAPI schemas with named
variants. Event schemas reference the same block definitions through `$defs`.
Client generators reuse these names across HTTP and event responses. Use the
generated types directly, adding presentation helpers and local UI state where needed.

Assistant messages can include `presentation`, containing display text and
`citations` with `href`, `title`, and `site`. Render these fields directly.
The server associates sources with each reply and extracts citation chips outside
code. The original `content` remains available for transcript exports.

Coding and desktop job history responses include `items`, ordered for display.
Each item's `kind` identifies a task, reply, or tool step. Steps include a display
label, an icon identifier, an optional subject, and their result when available.
Render these items instead of deriving steps from provider blocks.

## Coding jobs

Coding job endpoints live under `/v1/agents/{id}/coding-jobs`:

| Request               | Result                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /`               | Lists the bot's coding jobs, each with `name`, `conversationId`, and a `status` of `working` or `idle`. |
| `GET /{name}/history` | Returns the job's steps.                                                                                |
| `POST /{name}/cancel` | Stops the job's current work and returns `204`. The job stays and can be given more work.               |
| `POST /{name}/answer` | Returns `503`. Coding jobs don't ask questions; the endpoint remains only for compatibility.            |

## Desktop jobs

Desktop job endpoints live under `/v1/agents/{id}/desktop-jobs`:

| Request               | Result                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET /`               | Lists the bot's desktop jobs, each with `name`, `conversationId`, and a `status` of `working` or `idle`. |
| `GET /{name}/history` | Returns the job's steps.                                                                                 |
| `POST /{name}/cancel` | Stops the job's current work and returns `204`.                                                          |

`GET /v1/capabilities` returns `jobKinds`. It contains `coding` when the
server has workspaces, and also `desktop` when the server has a bot desktop.
Without workspaces, it's `[]`.

Bot chat snapshots include `working`, which identifies the bot's current activity.
Use this field for activity indicators instead of interpreting tool calls.

Schedule responses include `description` for their timing and `timing` for the
same text with a `Paused · ` prefix when disabled. These fields include event
source names and use the schedule's time zone. Render them directly for saved
automations. `nextRunLabel` supplies the saved schedule's next-run display text.
Refresh schedule responses while displaying relative labels to keep them current.

`POST /v1/reasoning/preview` accepts a provider, model, and requested thinking
level. It returns labeled options and the effective level. Editors and composers
use these fields without duplicating model support or clamping rules. The request
does not change a bot.

## Event Streams

Streams use Server-Sent Events:

| Stream                           | Event                            | JSON Schema                                                                                                    |
| -------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `/v1/agents/{id}/events`         | `snapshot`                       | `openapi/chat-snapshot.schema.json`                                                                            |
| `/v1/agents/{id}/desktop/events` | `control`                        | `openapi/desktop-control.schema.json`                                                                          |
| `/v1/events`                     | `activity`, `pins`, `bot-status` | `openapi/activity-event.schema.json`, `openapi/pins-event.schema.json`, `openapi/bot-status-event.schema.json` |

Every stream sends `event: heartbeat` with `data: {}` every 15 seconds. A
client should ignore heartbeats and event types it doesn't know, and fetch a
fresh snapshot after it reconnects.

A chat snapshot's `partial` is empty unless you open
`/v1/agents/{id}/events?partial=true`. Then it carries the text of the reply
the bot is writing, updated about every 100 ms, and replies still appear in
`messages` only when the turn ends. When the bot calls a tool between two
pieces of text, `partial` starts over with the next piece.
