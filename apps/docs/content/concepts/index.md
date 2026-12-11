---
title: Bots
description: What bots can do and which features need configuration.
sidebar:
  order: 1
---

A bot is an assistant you configure once and keep. It has a name, a model,
standing instructions, and one [continuous chat](/concepts/chats) with you.
Unlike a chat thread you throw away, a bot builds up memory and skills over
time.

Bots don't share much by default. Each one has its own chat, its own
[workspace](/concepts/workspaces), and its own private memory. Skills are files in that workspace, not managed profile settings.
If you edit a bot's name, standing instructions, or memory, its next chat turn uses the changes.

## Capabilities

Built-in capabilities are available to every bot. There are no per-bot capability switches.
Every bot can run [automations](/concepts/schedules-and-integrations#automations) and use code mode.
Some features need a configured provider, workspace, or integration:

| Capability       | What the bot can do                                                    | Details                                                                           |
| ---------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| **Memory**       | Save facts to its private memory note.                                 | [Memory and Skills](/concepts/memory-and-skills)                                  |
| **Messaging**    | Ask your other bots questions, or hand work to them.                   | [Messaging Other Bots](/concepts/schedules-and-integrations#messaging-other-bots) |
| **Coding**       | Edit files and run commands in its workspace, and start coding jobs.   | [Workspaces and Jobs](/concepts/workspaces)                                       |
| **Bot desktop**  | Start desktop jobs that operate a desktop with mouse and keyboard.     | [Workspaces and Jobs](/concepts/workspaces)                                       |
| **Integrations** | Use tools from MCP servers you connect.                                | [MCP Integrations](/concepts/schedules-and-integrations#mcp-integrations)         |
| **Web search**   | Search the web and read pages.                                         | [Web Search](/concepts/web-search)                                                |
| **Create bots**  | Propose new bots, which you edit, approve, or decline in the bot chat. | [Request Cards](/clients/web#request-cards)                                       |

Direct workspace tools and coding jobs need a server that supports workspaces. Desktop jobs also need a bot desktop. See
[Set Up Workspaces](/self-hosting/workspaces).

## Visuals and Reactions

Bots can show stats, tables, and charts inline in the chat. When a reply would
be overkill, they react to your message with an emoji instead.
