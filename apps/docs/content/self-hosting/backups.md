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

Include `users/<account>/files/` inside the data directory. It contains library
file bytes and extracted text; `store.sqlite` holds their entries. Back up both
together, not just the database.

Include each account’s `profiles/` directory. After migration, the profile folder holds the bot’s identity, memory, and avatar. The database alone can’t restore them. Before upgrading, back up the entire data directory. To roll back, restore that backup rather than running an older server against migrated data.

Workspace disks also hold each bot's own skills at `~/.agents/skills/<name>/SKILL.md`.
Here, `~` is the guest tool user's home, not the server user's home.
Include these files in workspace backups; profile downloads don't include them.
Defaults ship separately at `/usr/local/share/crumble/skills` in the workspace image.

Include each account's `agents/` directory. Pi reads earlier chats from `agents/BOT_ID.sqlite`; replace `BOT_ID` with the bot ID.
Chats created during the Axon-only period are lost on return to Pi and are not imported. Keep a pre-upgrade backup.

Without the account keys, encrypted provider sign-ins and credentials can't be
read.

With [`CRUMBLE_MASTER_KEY`](/self-hosting/configuration#encryption-key) set,
each account's key is stored wrapped in `.secret.key.wrapped`, and a backup of
the data directory alone can't decrypt anything. That's the point. **Back up
the master key separately, away from the data backups.** Without it, the
backups can't be restored.
