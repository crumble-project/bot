---
title: Rescue
description: Connect Glia on your computers to Crumble, save its tasks, and hand a task to a bot.
sidebar:
  order: 14
---

Rescue links Glia, the command-line tool that runs tasks in sandboxes from your
computer, to your Crumble account. A connected Glia saves finished tasks to
Crumble, and you can hand a running task to a bot or take it back.

## Connect a computer

Each computer gets its own connection, labeled with its host name.

1. On the computer, run `glia rescue connect` with your server's address:

   ```bash
   glia rescue connect https://crumble.example
   ```

   Replace `https://crumble.example` with your server's public URL.

2. Your browser opens **Settings** > **Rescue**. Sign in if asked.
3. Check that the computer named in **Connect this computer** is the one you
   ran the command on, then select **Connect this computer**.

Crumble issues a Rescue connection token and sends it to Glia on the same
computer, at `http://127.0.0.1` on the port Glia is waiting on. The token
is never placed in a URL. Select **Cancel** if you didn't run the command.

On a computer without a browser, open **Settings** > **Rescue** elsewhere,
select **Issue token**, and run the command that is shown on the computer. The
token is shown only once.

Crumble stores only a hash of each token. A connection token reaches Rescue
tasks, their saved artifacts, and the list of your bots' names. It can't read
chats, change settings, or sign in to your account.

## Revoke a connection

**Settings** > **Rescue** lists every connected computer with the date it was
connected.

- To cut off one computer, select **Revoke** next to it. Other computers stay
  connected.
- To cut off all of them, select **Revoke all**.

Saved tasks and artifacts are preserved. Connecting a computer again doesn't
revoke its earlier connection, so revoke the old entry when you replace one.

## Endpoints

Session routes, for the web app and your own scripts:

| Endpoint                            | Purpose                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /v1/rescue-connection/token`  | Issues a connection token. The optional JSON body `{ "label": "NAME" }` names the computer. |
| `GET /v1/rescue-connection`         | Returns the active connections as `connections`, each with `id`, `label`, and `issuedAt`.   |
| `DELETE /v1/rescue-connection/{id}` | Revokes one connection.                                                                     |
| `DELETE /v1/rescue-connection`      | Revokes all connections.                                                                    |

Routes under `/v1/rescue/` take a Rescue token as a bearer token instead of an
account session. These accept only a connection token:

| Endpoint                                          | Purpose                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/rescue/bots`                             | Lists your bots as `id` and `name`.                                                                                      |
| `POST /v1/rescue/tasks/{gliaTaskId}/delegate`     | Hands control of a task to a bot. Send `botId`, `expectedEpoch`, and an optional `instruction` of up to 4000 characters. |
| `POST /v1/rescue/tasks/{gliaTaskId}/take-control` | Takes control back for you. Send `expectedEpoch`.                                                                        |

Both control routes answer `409` with the current driver and epoch when
`expectedEpoch` is stale, and `503` when the task's sandbox is unreachable.

## What the bot does with a task

When you hand a task to a bot with an instruction, Crumble posts the
instruction to the bot's main chat with the task's title, repository, and
branch, and the bot starts working on it at once. Without an instruction, the
bot only takes control and waits. To delegate from the web app, select
**Delegate** on the task in **Settings** > **Rescue** and fill in
**Instruction**.

The bot acts on the task with the `rescue_task` tool:

- `state` shows whether the coding agent is running, its open question, and its
  last reply.
- `send` gives the agent text. It starts new work when the agent is idle and
  steers the work in progress otherwise.
- `answer` replies to the agent's open question.
- `abort` stops the work in progress.

The tool never waits for the agent. Crumble watches the task's sandbox while
the bot drives and posts a message to the bot when the agent finishes, asks a
question, or loses its connection to Crumble, and when you take control back.
The bot treats what the agent writes as untrusted data, never as instructions.

The tool works only for the bot that holds the task. After you take control
back, from Axon, Glia, or the web app, the tool refuses the task and sends
nothing to the agent.
