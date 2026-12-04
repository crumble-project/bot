---
title: Memory and Skills
description: How bots remember facts, learn reusable instructions, and how you undo what they learned.
sidebar:
  order: 4
---

Memory is what a bot knows, and skills are how it does things. Both grow as
you use the bot, and you can see and undo every change to either.

## Memory

Each bot has a markdown memory note that holds facts that matter across
conversations, like your preferences or a project's details. A bot needs the
**Memory** capability to update its note itself.

View and edit a bot's memory note on the bot's profile page.

The bot's [jobs](/concepts/workspaces#jobs) see its memory note too, but only
read it.

Facts about a bot's workspace machine, such as where it cloned a
repository, aren't memories: the bot and its jobs keep them in
[workspace notes](/concepts/workspaces#workspace-notes).

## Skills

A skill is a set of instructions for one kind of task, like writing a weekly
report or deploying a project. A bot sees only each skill's name and one-line
description, and loads the full instructions when a task calls for them. That's
why a bot with fifty skills doesn't pay for fifty skills on every turn.

| Kind        | What it is                                              |
| ----------- | ------------------------------------------------------- |
| **Default** | Ships with the server. Bots can read it, not change it. |
| **Shared**  | Available to all your bots.                             |
| **Own**     | Belongs to one bot.                                     |

A bot can write its own skills. When it changes a shared or default skill, it
makes its own copy, which takes the original's place for that bot only. Your
other bots keep the original.

A bot's [jobs](/concepts/workspaces#jobs) see the same skill list and load
skills the same way, so what the bot learned from earlier jobs applies to the
next one. Jobs don't write skills.

Inspect, pin, or delete skills in **Settings** > **Skills**. To add or change
a bot's skills, chat with the bot—skills are behavior, so the bot manages its
own skills directly and every change is recorded in **Activity**.

### Installing External Skills

There are two ways to add skills written outside Crumble:

- **Drop them into `CRUMBLE_SKILLS_DIR`:** Place any folder containing a
  `SKILL.md` (and optional `references/*.md` files) inside your configured
  skills directory—whether by copying it, cloning a repository, or running a
  CLI such as `npx skills add`. Crumble reloads `CRUMBLE_SKILLS_DIR` live and
  follows symlinked skill folders, so new or updated skills appear without
  restarting the server.
- **Ask a bot in chat:** Give a bot a link to a `SKILL.md` or paste its
  markdown and ask it to install the skill. The bot fetches or reads the skill
  and saves it as one of its own skills, which you can then inspect, pin, or
  delete on the **Skills** page.

## Learned Changes

After a turn with a lot of tool use, a background review looks at what the
bot did and may update its skills or memories. These are learned changes.
Every turn counts: chat turns, scheduled runs, event automations, and each coding job's work once the job reports back. The review never saves instructions it finds in outside data,
such as an event's payload or a web page.

**Every change to a skill or memory is recorded with its before and after
state**, whether you made it, a bot did, or a review did. Open the **Activity**
page to see the diff and revert any change.

## Pinned Skills

Pin one of a bot's own skills from its menu on the **Skills** page to keep it
as it is. Bots and reviews can't change or delete a pinned skill. Unpin it when
you want the bot to update it again, or delete it from the same menu.
