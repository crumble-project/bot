---
title: Memory and Skills
description: How bots remember facts, learn reusable instructions, and how you undo what they learned.
sidebar:
  order: 4
---

> Coding and desktop jobs are unavailable until Station integration. References to what jobs receive describe retained contracts; bot chat still uses memory and skills.

Memory is what a bot knows, and skills are how it does things. Both grow as
you use the bot, and you can see and undo every change to either.

## Memory

Each bot has a markdown memory note that holds facts that matter across
conversations, like your preferences or a project's details. Every bot can update its own note.

View and edit a bot's memory note on the bot's profile page. If you self-host,
`MEMORY.md` contains that same note in the bot’s [profile folder](/contributing/architecture#on-disk).

In that folder, `SOUL.md` contains the name and description in a YAML header,
followed by the bot’s standing instructions. For example:

```markdown
---
version: 1
name: Sage
description: A garden journal assistant
---

Keep planting dates and observations separate from recommendations.
```

In chat, you can ask the bot to read or edit its own `SOUL.md`, `MEMORY.md`, or `avatar.json`.
For example, ask it to add a standing instruction to `SOUL.md` or remember a preference in `MEMORY.md`.

You can also edit these files with a text editor. Keep the bot ID as the folder
name. Avoid simultaneous edits with a text editor: external editors don’t check
for conflicts before writing.

If a bot or another user changes the profile while you’re editing it in the web
app, saving leaves your draft in the form. Copy your changes, reload the page,
and compare them with the current profile before saving again. API clients can
use the same check: send the `profileRevision` from `GET /v1/agents/{id}` as
`expectedProfileRevision` in the PATCH body. A stale revision returns HTTP 409
without applying the patch. Omitting the revision skips the check.

The retained [job contract](/concepts/workspaces#jobs) gives jobs read-only access to the bot's memory. Jobs are unavailable until Station integration.

Facts about a bot's workspace machine, such as where it cloned a
repository, aren't memories: the bot keeps them in
[workspace notes](/concepts/workspaces#workspace-notes).

## Skills

A skill is a set of instructions for one kind of task, like writing a weekly
report or deploying a project. A bot sees only each skill's name and one-line
description, and loads the full instructions when a task calls for them. That's
why a bot with fifty skills doesn't pay for fifty skills on every turn.

| Kind        | What it is                                              |
| ----------- | ------------------------------------------------------- |
| **Default** | Ships with the server. Bots can read it, not change it. |
| **Own**     | Belongs to one bot.                                     |

A bot can write its own skills. When it changes a default skill, it makes its
own copy, which takes the original's place for that bot only. Your other bots
keep the original.

The retained [job contract](/concepts/workspaces#jobs) gives jobs the same skill list and read-only skill access. It doesn't make jobs available today.

Inspect, pin, or delete skills in **Settings** > **Skills**. To add or change
a bot's skills, chat with the bot—skills are behavior, so the bot manages its
own skills directly and every change is recorded in **Activity**.

### Read a bot’s skills offline

Each bot-specific skill has a `SKILL.md` file under `profiles/BOT_ID/skills/SKILL_ID/`.
Replace `BOT_ID` and `SKILL_ID` with the bot and skill IDs. The YAML header
holds the skill’s name and description. The body contains its instructions.
Supporting Markdown files live in `references/` beside `SKILL.md`.

Copy the skill directory to read the instructions and references without a
Crumble account. To edit an existing skill on the host, keep its directory
name unchanged. Direct file edits don’t create entries in **Activity**.
Default skills stay in the shared skills directory, outside the bot’s profile.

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

## Change History

Crumble records the before and after state when you or a bot changes a skill through the app. Open the **Activity** page to see the diff and revert any
change.

## Pinned Skills

Pin one of a bot's own skills from its menu on the **Skills** page to keep it
as it is. Bots can't change or delete a pinned skill. Unpin it when
you want the bot to update it again, or delete it from the same menu.
