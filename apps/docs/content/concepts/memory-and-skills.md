---
title: Memory and skills
description: How bots remember facts and use skill files in their workspaces.
sidebar:
  order: 4
---

Memory holds facts a bot remembers. Skills are task instructions stored as files in its workspace.
You can undo memory changes in **Activity**. Skill files aren't part of that change history.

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

A [coding job](/concepts/workspaces#coding-jobs) starts with the bot's memory but can't write to it.

Facts about a bot's workspace machine, such as where it cloned a
repository, aren't memories: the bot keeps them in
[workspace notes](/concepts/workspaces#workspace-notes).

## Workspace skills

A skill is a package of instructions for one kind of task, such as writing a weekly report.
Its `SKILL.md` has a YAML header with a name and description, followed by instructions.
Optional reference files sit beside it.

Skills are available only in a workspace. The bot and its [coding jobs](/concepts/workspaces#coding-jobs)
read and edit them with ordinary workspace file tools. There is no skills page, pinning, or managed installation API.

The workspace uses two skill directories:

| Directory                         | Contents                                                        |
| --------------------------------- | --------------------------------------------------------------- |
| `~/.agents/skills`                | The bot's own skill packages, on its persistent workspace disk. |
| `/usr/local/share/crumble/skills` | Default skill packages bundled in the workspace image.          |

`~` is the home directory of the guest user running workspace tools, not the server user's home.
Each own skill's main document is `~/.agents/skills/<name>/SKILL.md`. When an own skill and a default have the same name,
the own skill takes precedence for that workspace. Other bots keep their defaults.

To add a skill, copy its package into the bot's own skill directory, or ask the bot to create it there.
To customize a default, put a package with the same name in the own directory.
Skill changes are ordinary file edits: they aren't recorded or reverted in **Activity**.
Profile downloads don't include workspace skills. Back up the [workspace disk](/self-hosting/backups) to preserve them.

## Memory change history

Crumble records learned changes to a bot's memory with their source and before and after state.
Open **Activity** to inspect a memory change and revert it.
