---
title: Create Your First Bot
description: Give a bot a name, a model, and instructions, then start chatting.
sidebar:
  order: 3
---

A bot is something you set up once and keep, so the few minutes you spend on
its instructions pay off for months.

1. In the web app, click **+** next to **Bots** in the sidebar.
2. Pick an avatar, choose its body and eye colors, and enter a name.
3. Choose a provider, select a model from its dropdown, and choose a reasoning level.
4. Write the bot's instructions: who it is, what it's responsible for, and how
   it should talk to you.
5. Turn on the [capabilities](/concepts#capabilities) you want. You can change
   them later.
6. Click **Save**.

The bot's chat opens. Say hello.

## Move a bot profile

In the bot’s settings, select **Download profile (.tar)** and extract the archive. Open
`SOUL.md` in a text editor to change the bot’s identity or instructions.
The folder also includes `MEMORY.md`, `avatar.json`, and the bot’s own skills
and their references. You can read these files without Crumble.

- To create a separate bot, select **Import folder as new bot** and choose the extracted directory.
  The bot starts disabled. Review its settings and capabilities before enabling it.
- To replace the original bot’s profile, keep `revision.txt` unchanged and
  select **Update from folder** in that bot’s settings. Choose the extracted directory and confirm with **Replace profile**. This replaces its own
  skills, including removing any you deleted from the folder. Its chat and host
  settings stay in place.
- If Crumble reports a conflict, keep your edited folder. Download the latest
  version, compare the two, and apply your edits to the new download.

The archive excludes credentials, capability grants, schedules, and chat
history. Before sharing it, check the text and references for sensitive
information you or the bot may have written there.

## Customize an avatar

In the bot's settings, click its avatar to open the editor. Choose a shape from
**Gallery**, or paste an Open Bot Avatar definition into **Import**. Invalid
geometry is rejected with validation errors. Click **Save** to keep your changes.

**Material** makes the avatar **Flat**, **Fluffy**, or **Glass**. Fluffy and Glass
show on animated avatars at least 32 pixels wide in browsers with WebGL2.
Smaller avatars, static previews, and the Apple and Android apps stay flat.

To design a shape, open **Generate** and enter a description. Click
**Copy generation prompt**, give the prompt to any bot or model, then paste its
JSON response into **Import**. The copied prompt includes your description.
For self-hosted bots, the editor saves the avatar in `avatar.json` in the [profile folder](/contributing/architecture#on-disk). It contains the same shape, colors, and optional material as the API’s `avatar` field.

Crumble doesn't call a model from the avatar editor. A bot can also suggest its
own definition in chat for you to import.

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

Tell it something about yourself and ask it to remember. This one needs the
**Memory** capability. Without it, the fact stays in the
[transcript](/concepts/chats), but the bot can't save it to memory.

Add more bots for different responsibilities, each with its own bot chat.
