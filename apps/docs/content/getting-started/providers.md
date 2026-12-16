---
title: Connect Soma
description: Connect your account to a Soma server so your bots can access its configured models.
sidebar:
  order: 2
---

Crumble connects to models through [Soma](https://github.com/crumble-project/soma) (`Soma-Protocol: 2`, the protocol of Soma releases after 0.1.3), exposing every configured upstream on your Soma server as `<upstream>/<model>` (for example, `chatgpt/gpt-6.1-sol` or `claude/claude-sonnet-5-5`).

## Connect Soma

1. Open **Settings** > **Providers**, find **Soma**, and select **Connect**.
2. Enter your Soma server URL, such as `http://127.0.0.1:7662` or your Tailscale address.
3. Select **Sign in**.
4. Open the verification link and approve the displayed code in Soma.
5. Pick a discovered Soma model for your bots.

Crumble stores the approved bearer token encrypted for your account. Soma bearer tokens don't expire, so Crumble doesn't refresh them. You can revoke the token in Soma.

## Device sign-in API

Start sign-in with `POST /v1/providers/soma/oauth` and a JSON body containing `baseUrl`.
The response contains `id`, `userCode`, `verificationUri`, `expiresAt`, and `interval`.
`expiresAt` is the expiry time in milliseconds since the Unix epoch. `interval` is the minimum polling interval in seconds.

Approve `userCode` at `verificationUri`, then poll with `POST /v1/providers/soma/oauth/{id}` without a request body.
The response is `{ "configured": false }` while approval is pending and `{ "configured": true }` after Crumble stores the token.
To cancel pending sign-in, send `DELETE /v1/providers/soma/oauth/{id}`; success returns `204`.
These responses never contain the device code or bearer token.

## Advanced and legacy connections

The existing `PUT /v1/providers/soma` endpoint still accepts `baseUrl` with a bearer token in `value` or a password manager `reference`.
Use this backward-compatible path only with a token supported by your Soma server.
New Soma versions no longer support root tokens; use device sign-in to obtain a revocable bearer token.

When no per-account Soma connection is saved, Crumble falls back to `SOMA_URL` and `SOMA_TOKEN` if both environment variables are set.
`SOMA_TOKEN` must contain a bearer token supported by your Soma server, not a legacy root token on new Soma versions.

## Usage

To see what your bots have spent, open **Settings** > **Providers** and select
**Usage**. It lists tokens and cost for each model, grouped by provider, with a
total for each provider and for your account. **Tools** lists tools that call a
model of their own.

Crumble counts usage reported by Axon for main turns and side questions. It doesn't estimate costs or recover older Pi totals.
If a bot has missing measurements, the total can be lower than actual usage. Deleting a bot removes its usage.
`GET /v1/usage` includes `unmeasured`, the number of bots with missing measurements.

With Soma connected, [create your first bot](/getting-started/first-bot).
