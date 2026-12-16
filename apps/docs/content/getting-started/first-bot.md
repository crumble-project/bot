---
title: Create Your First Bot
description: Give a bot a name, a model, and instructions, then start chatting.
sidebar:
  order: 3
---

A bot is something you set up once and keep, so the few minutes you spend on
its instructions pay off for months.

1. In the web app, click **+** next to **Bots** in the sidebar, then choose
   **Start from scratch**. To import a profile folder instead, see
   [Move a bot profile](#move-a-bot-profile).
2. Enter a name at the top of the page. The name and
   **Create bot** button stay in view on both tabs.
3. On the **Profile** tab, write a description and the bot's instructions: who
   it is, what it's responsible for, and how it should talk to you. The text
   boxes grow as you type.
4. On the **Setup** tab, select a model from the dropdown and choose a
   reasoning level. Bots chat only through Soma, so new bots start on Soma.
   If other providers are set up, **Provider** still lists them. A bot on
   another provider keeps its model, and the form asks you to choose a Soma model.
5. Click **Create bot**. If the model or provider is missing, Crumble opens
   **Setup** and tells you what to choose.

Both tabs edit one draft, so switching tabs loses nothing. On an existing bot,
the same button reads **Save**.

The bot's chat opens. Say hello.

## Move a bot profile

On a bot’s edit page, open the **Bot actions** menu (the three dots in the header), select **Download profile**, and extract the archive. Open
`SOUL.md` in a text editor to change the bot’s identity or instructions.
The folder also includes `MEMORY.md` and `avatar.json`. You can read these files without Crumble.
Workspace skills stay on the workspace disk and aren't included.

- To create a separate bot, click **+** next to **Bots**, choose **Import from folder**, and select the extracted directory.
  Use a folder of up to 512 files and 8 MiB. The bot is active as soon as it's imported. It uses default model settings and starts without MCP integrations.
- To replace the original bot’s profile, keep `revision.txt` unchanged and
  select **Update from folder** in that bot’s **Bot actions** menu. Choose the extracted directory and confirm with **Replace profile**. This replaces its profile. Its workspace files, chat, model settings, and integrations stay in place.
- If Crumble reports a conflict, keep your edited folder. Download the latest
  version, compare the two, and apply your edits to the new download.

The archive excludes credentials, schedules, and chat
history. Before sharing it, check the text for sensitive
information you or the bot may have written there.

## Customize an avatar

Ask a bot to change the shape, colors, or material of its avatar in chat.
The bot edits `avatar.json` in its own [profile folder](/contributing/architecture#on-disk).
Profile downloads include this file. If the profile changes during the turn, the edit fails without overwriting the newer profile.
Ask the bot to reconcile its draft with the current profile in a new turn.

The `/avatars` page previews the idle, thinking, working, waiting, blocked,
and done states. Select a bot and click **Save avatar to bot** to apply your
choice. Live avatars respect your system's reduced-motion setting.

An avatar shows what its bot is doing. While the bot thinks, its body turns
into three hopping dots. While it writes, searches, remembers, or uses tools, it
bends over the work, including while it retries. When it has a question for you,
needs your decision, or its last reply failed, it shows an exclamation mark.
When a reply finishes, it celebrates for a few seconds.

Bots without a saved definition get a fresh gallery avatar with default colors.
The bot ID selects the shape; previous avatar shapes and colors don't affect it.
Existing saved definitions stay unchanged.

The avatar API now returns a definition and colors instead of a seed string.
Native apps need updates before they can use this contract. Native support is
tracked in [apple#3](https://github.com/crumble-project/apple/issues/3) and
[android#7](https://github.com/crumble-project/android/issues/7).

## Things to Try

Ask the bot to remind you of something next week. Every bot can run
[automations](/concepts/schedules-and-integrations#automations), so it doesn't
need anything turned on for that.

Tell the bot a preference and ask it to remember. It can save the preference in `MEMORY.md` for future chats.

Add more bots for different responsibilities, each with its own bot chat.
