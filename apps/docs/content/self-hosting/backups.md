---
title: Back Up
description: What to back up, and which keys a restored server needs.
sidebar:
  order: 3
---

A backup of Crumble is a copy of a few directories, plus one key if you use a
master key. Miss the keys and the backup restores, but nothing encrypted in it
can be read.

## What to Back Up

| What               | Where                                    | Why                                                                                              |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The data directory | `CRUMBLE_DATA_DIR`                       | Accounts, bots, chats, the auth secret (`.auth-secret`), and each account's key (`.secret.key`). |
| Workspace disks    | `MSB_HOME`, `~/.microsandbox` by default | The files in each bot's `/workspace`. Only with Microsandbox.                                    |
| The master key     | Wherever you keep `CRUMBLE_MASTER_KEY`   | Only if you set one. See below.                                                                  |

The data directory also holds two kinds of workspace files you can leave out
of backups. `workspace-template/` holds the built [workspace template](/self-hosting/workspaces),
which the server rebuilds when it's missing. Each account's
`workspace-disks/` holds its bots' root disks: without them, bots get fresh
root disks from the template and keep `/workspace` and their declared
packages, which the server installs again from `workspace-packages/`, but lose
programs they installed elsewhere. Back up `workspace-packages/` with the data
directory.

Include each account's `files/` directory inside the data directory. It holds
original uploads used for transcript downloads, including uploads from before
workspace attachments. Back up the entire data directory, not just the database.

Workspace attachments also have working copies under `/workspace/attachments/`
on each bot's workspace disk. Include these disks in backups. Changing a working
copy doesn't change the original upload. Upgrading doesn't migrate or copy old
uploads into workspace disks.

Include each account’s `profiles/` directory. After migration, the profile folder holds the bot’s identity, memory, and avatar. The database alone can’t restore them. Before upgrading, back up the entire data directory. To roll back, restore that backup rather than running an older server against migrated data.

Workspace disks also hold each bot's own skills at `~/.agents/skills/<name>/SKILL.md`.
Here, `~` is the guest tool user's home, not the server user's home.
Include these files in workspace backups; profile downloads don't include them.
Defaults ship separately at `/usr/local/share/crumble/skills` in the workspace image.

Include each account's `agents/` directory. Bot chats live in `agents/chat-log/BOT_ID.sqlite`, and Axon execution state in `agents/axon/BOT_ID/`; replace `BOT_ID` with the bot ID.
The original Pi stores, `agents/BOT_ID.sqlite`, are imported one-way into the chat log and never updated afterwards.
Before upgrading from Pi chat, let bots finish their work and back up the data directory: restoring that backup is the only way back to an older server. See [Upgrade from Pi chat](/self-hosting/configuration#upgrade-from-pi-chat).

Without the account keys, encrypted provider sign-ins and credentials can't be
read.

With [`CRUMBLE_MASTER_KEY`](/self-hosting/configuration#encryption-key) set,
each account's key is stored wrapped in `.secret.key.wrapped`, and a backup of
the data directory alone can't decrypt anything. That's the point. **Back up
the master key separately, away from the data backups.** Without it, the
backups can't be restored.
