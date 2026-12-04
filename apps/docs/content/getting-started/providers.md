---
title: Connect Soma
description: Connect your account to a Soma server so your bots can access its configured models.
sidebar:
  order: 2
---

Crumble connects to models through [Soma](https://github.com/crumble-project/soma) (`Soma-Protocol: 2`, the protocol of Soma releases after 0.1.3), exposing every configured upstream on your Soma server as `<upstream>/<model>` (for example, `chatgpt/gpt-6.1-sol` or `claude/claude-sonnet-5-5`).

## Connect Soma

1. Open **Settings** > **Providers**, find **Soma**, and select **Connect**.
2. Enter the Soma server URL (such as `http://127.0.0.1:7662` or your Tailscale address) and bearer token (or a password manager reference).
3. Save and pick any discovered Soma model for your bots.

When no per-account Soma connection is saved, Crumble falls back to `SOMA_URL` and `SOMA_TOKEN` from the server environment if both are set.

## Usage

To see what your bots have spent, open **Settings** > **Providers** and select
**Usage**. It lists tokens and cost for each model, grouped by provider, with a
total for each provider and for your account. **Tools** lists tools that call a
model of their own.

Usage covers every bot's chat and jobs since each started. Deleting a bot
removes its usage. Subscription-billed providers report no cost, so only their
tokens show. Over the API, use `GET /v1/usage`.

With Soma connected, [create your first bot](/getting-started/first-bot).
