---
title: Set Up Workspaces
description: Run bot workspaces on Microsandbox on your own hardware.
sidebar:
  order: 2
---

Bots use direct tools and run coding jobs and desktop jobs in [workspaces](/concepts/workspaces).
Each workspace is a Microsandbox microVM on the
server's own hardware, one per bot, running NixOS with the bot desktop. The
server needs Apple silicon on macOS, or `/dev/kvm` on Linux.

Without workspaces, bots still chat but can't use workspace tools or start coding jobs or desktop jobs.

## Microsandbox

Start the server with workspaces turned on:

```bash
CRUMBLE_WORKSPACES=1 bun run start
```

From a checkout, `bun run dev` turns them on for you. Set
`CRUMBLE_WORKSPACES=0` to turn them off.

Every workspace boots the same NixOS system, declared in
`apps/server/workspace-image/`: `workspace.nix` lists the tools, `desktop.nix`
the bot desktop (Xvnc, the XFCE window manager and panel, Thunar, the XFCE
terminal, Chromium, and `cua-driver`), and `flake.lock` pins every input. You
don't build it yourself. The first time a workspace starts, the server builds
the template in a separate builder machine, `crumble.template-builder`, which
takes a few minutes and needs the network. The server keeps the result in
`workspace-template/` in the data directory and builds again only when the
template changes, such as after an upgrade. The builder machine stays stopped
between builds and keeps its downloads.

Workspace volumes live in `MSB_HOME`, which defaults to `~/.microsandbox`. Each
bot's root disk is a private copy of the template's disk, kept in
`workspace-disks/` in the account's data directory. Include both in your
[backups](/self-hosting/backups).

### Network

Workspaces reach the network over TCP through Crumble's proxy.

Outbound UDP is blocked, except DNS, so HTTP/3 and other UDP traffic can't
bypass the proxy. The builder machine uses the same proxy and rule.

### Docker on Linux

Add `compose.kvm.yaml` and pass the KVM group:

```bash
CRUMBLE_KVM_GID=$(getent group kvm | cut -d: -f3) \
docker compose -f compose.yaml -f compose.kvm.yaml up -d --build
```

### Building the Template Yourself

To build the template outside the server, such as in CI or on a machine
without Microsandbox, use Nix on Linux, or Nix with a Linux builder on macOS:

```bash
nix build ./apps/server/workspace-image#packages.aarch64-linux.default -o /srv/crumble/workspace-template
```

Use `x86_64-linux` on an x64 server. Then start the server with
`CRUMBLE_WORKSPACE_TEMPLATE=/srv/crumble/workspace-template`. The server
refuses to start if the template is built for another architecture or guest
contract.

## Template Updates

When the template changes, the server builds it at the next workspace start.
A new template never replaces a machine while it works. Each running workspace
switches at its next idle stop, and a stopped one switches when it next starts.
`GET /v1/admin/workspaces/outdated` lists the ones still on an older template.

Switching gives the bot a fresh root disk from the new template. Files in
`/workspace` are kept. The bot's
[declared packages](/concepts/workspaces#declared-packages) are installed again
while the workspace starts, from the new template's nixpkgs. Programs installed
anywhere else, such as with `nix profile add`, are not: bots note in their
[workspace notes](/concepts/workspaces#workspace-notes) how to install them again.

## Declared Packages

Each bot's declared packages are a list of nixpkgs attribute names that the
server keeps in `workspace-packages/BOT_ID.json` in the account's data
directory. Replace `BOT_ID` with the bot's ID.

The workspace builds them itself, into a Nix profile next to the NixOS system:

- The template's own expression, `/etc/crumble/packages.nix`, resolves each
  name in the pinned nixpkgs, without the user's nixpkgs configuration or
  overlays. Unfree and insecure packages are refused.
- The new profile replaces the old one only after it builds, without a reboot
  or a system switch, so running work isn't interrupted.
- A change runs in the bot's own machine, with its CPU, memory, and root disk.
  It can't affect other bots or write to the server's disk outside that root
  disk. A build that takes over 20 minutes is stopped.
- A starting workspace installs the declared set when its root disk doesn't
  have it yet. A failure there logs a warning and the workspace starts
  anyway.

Old package versions stay in the workspace's Nix store until the bot runs
`nix-collect-garbage`. A bot declares at most 64 packages.

## Upgrading from Debian Workspaces

Earlier versions booted Debian images from `CRUMBLE_WORKSPACE_IMAGE` and
`CRUMBLE_WORKSPACE_DESKTOP_IMAGE`. The server now stops at startup while
either is set: unset them and set `CRUMBLE_WORKSPACES=1`. The **Coding image**
setting is gone.

Each bot keeps its `/workspace` volume. Its Debian machine is never deleted or
replaced: the NixOS machine gets its own name, ending in `.nixos`, and the
Debian machine stays stopped, with whatever was installed on it outside
`/workspace`. The server logs a warning naming it when the bot's NixOS machine
is created. Both machines use the bot's volume, so Microsandbox starts the
Debian machine only while the NixOS one is stopped. Deleting the bot removes
both.

To copy something off a Debian machine, stop the server, then start the
machine named in the warning from `apps/server`:

```bash
bun -e 'import { Sandbox } from "microsandbox"; const m = await (await Sandbox.get("NAME")).start(); console.log((await m.shell("COMMAND")).stdout()); await m.stop()'
```

Replace `NAME` with the machine's name, and `COMMAND` with a shell command,
such as one that copies files into `/workspace`, which the Debian machine
shares with the bot's NixOS machine.

## Workspace Settings

Admins set these for every workspace on the server in **Settings** >
**Coding**, under **Workspaces**. That section also says when the server lacks
workspace infrastructure.

| Setting               | Default      | Applies                                                                   |
| --------------------- | ------------ | ------------------------------------------------------------------------- |
| Workspace size        | 2 CPUs, 4 GB | When a workspace's machine is next created. A running one keeps its size. |
| Question grace period | 15 minutes   | No effect. Coding jobs don't ask questions.                               |

The server writes its own helpers into every workspace when it starts, and
sets `vm.overcommit_memory` to `1`, so tools that reserve more memory than the
machine has, such as oxlint, don't crash. A machine that refuses the setting
still starts, and the server logs a warning.
