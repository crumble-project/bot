---
title: Connect a Model Provider
description: Give your account access to a model with an API key, a provider account, or Claude Code.
sidebar:
  order: 2
---

A bot needs a model provider to answer, and the provider you connect decides
which models your bots can pick. Providers belong to your account, and the
server encrypts their keys and sign-ins with your account's key.

The server ignores provider API keys in its own environment, so
`OPENAI_API_KEY` in your shell does nothing here. All provider settings are in
the web app under **Settings** > **Providers**.

| Method           | Use it when                                             |
| ---------------- | ------------------------------------------------------- |
| API key          | You pay the provider per request.                       |
| Provider account | You already pay for ChatGPT, Codex, Claude, or Copilot. |
| Claude Code      | You have a Claude Pro or Max subscription.              |
| Soma             | You run a Soma server to share model access centrally.  |

## API Keys

Click **Add key** next to the provider, paste the key, and save. To replace or
remove the key later, open the provider's **More** menu.

### Keys in a Password Manager

Instead of storing the key in Crumble, you can read it from 1Password or
Bitwarden Secrets Manager. [Connect the password manager](/concepts/password-managers)
first. Then click **Add key**, or **Replace key** in the provider's **More**
menu, select the password manager, and paste the reference.

Over the API, send `reference` instead of `value` to
`PUT /v1/providers/{provider}`:

```json
{
  "reference": {
    "passwordManager": "1password",
    "reference": "op://Vault/OpenAI/key"
  }
}
```

Crumble reads the reference once to check it. If it can't, it keeps the
previous key. If a model call later can't read the key, the call fails with a
message that names the provider and the password manager's error.

## Provider Accounts

Some providers let you sign in with an account you already have instead of a
key, such as ChatGPT, Codex, Claude, or GitHub Copilot. Click **Sign in** next
to the provider, then **Start sign-in**, and follow the link or code prompt.

Closed the dialog by accident? Click **Continue sign-in** to pick up where you
left off. A sign-in stays open for 10 minutes per prompt and 30 minutes in
total.

## Claude Code

Claude Code lets your bots use a Claude Pro or Max subscription. It runs the
official `claude` command-line tool on the server, so you sign in from the
server's terminal, not from the browser. Any version of `claude` works.

1. Find **Claude Code** in the provider list.
2. Open its menu (**⋯**), select **Copy sign-in command**, and run the command
   on the server.
3. Refresh the provider list.

If the status still says you're signed out, wait a moment: it can take up to
30 seconds to update. To sign out, select **Copy sign-out command** in the same
menu and run that command on the server.

Each account gets its own Claude Code sign-in, so two accounts on one server
never share a subscription.

### Claude Code in Docker

The container doesn't ship with `claude`. Install it onto the persistent volume
once:

```bash
docker compose exec crumble sh -c 'mkdir -p /var/lib/crumble/claude-code && cd /var/lib/crumble/claude-code && echo "{\"trustedDependencies\":[\"@anthropic-ai/claude-code\"]}" > package.json && bun add @anthropic-ai/claude-code'
```

Then run the sign-in command inside the container:

```bash
docker compose exec -it crumble sh -c 'PASTE_THE_SIGN_IN_COMMAND_HERE'
```

## Soma

Soma lets your bots use models served by your own Soma server (`Soma-Protocol: 2`, the protocol of Soma releases after 0.1.3), exposing every configured upstream on that server as `<upstream>/<model>` (for example, `chatgpt/gpt-6.1-sol` or `claude/claude-sonnet-5-5`).

1. Find **Soma** in **Settings** > **Providers** and click **Connect**.
2. Enter the Soma server URL (such as `http://127.0.0.1:7662` or your Tailscale address) and bearer token (or a password manager reference).
3. Save and pick any discovered Soma model for your bots, judge model, or vision model.

When no per-account Soma connection is saved, Crumble falls back to `SOMA_URL` and `SOMA_TOKEN` from the server environment if both are set.

## Vision Model

Some models can't read images. The vision model reads images for bots that use
one, so you can pick a cheaper or text-only model for a bot and still send it
images. It's off until you choose one in **Settings** > **Vision model**, or
with `PUT /v1/vision-model`. The choices are the models your providers reach
that read images.

| Vision model | A bot whose model can't read images                                                                                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Off**      | Refuses images in its bot chat.                                                                                                                                   |
| **Set**      | Gets the vision model's description of each image, including any visible text, and can ask it follow-up questions about an image. The transcript keeps the image. |

The vision model describes each image once per conversation, and its tokens and
cost count toward [usage](#usage). Bots whose model reads images never use it.

## Usage

To see what your bots have spent, open **Settings** > **Providers** and select
**Usage**. It lists tokens and cost for each model, grouped by provider, with a
total for each provider and for your account. **Tools** lists tools that call a
model of their own, such as questions to the vision model and intent checks.

Usage covers every bot's chat and jobs since each started. Deleting a bot
removes its usage. Providers that bill by subscription, such as Claude Code,
report no cost, so only their tokens show. Over the API, use `GET /v1/usage`.

With a provider connected, [create your first bot](/getting-started/first-bot).
