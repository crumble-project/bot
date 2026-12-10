---
title: Web App
description: Find your way around the web app the server serves at /ui.
sidebar:
  label: Overview
  order: 1
---

> Coding jobs require a configured Station connection. Desktop jobs remain unavailable.

## Coding job panels

Select a coding job card in the bot chat to open its panel.
The panel refreshes job status and projected activity every three seconds while visible.
It doesn't expose the agent's transcript. If refreshing fails, status becomes **Unavailable** instead of showing stale progress.

Answer the current job question in its card or panel. Select **Stop** to stop active work; the job remains in history.
An outdated question can't replace the current question's answer.

When a job returns a patch, select **Review patch** to inspect it or **Download patch** to save it.
Reviewing and downloading a patch don't require repository credentials. Crumble publishes a signed commit and pull request once only when the assigned machine account has current GitHub repository push access. Otherwise, the result stays a patch.
Select **Download activity** to save the projected activity as Markdown. Activity and artifacts are retained for 30 days.

The server serves the web app at its root, such as `http://127.0.0.1:7337`.
Select **Sign in with Authentik**. Your first sign-in creates your Crumble account.
If you have an older local account, follow the [account linking procedure](/self-hosting/configuration#link-existing-accounts) instead.

## Sidebar

| Part            | What's there                                                                                                                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Header**      | The **Activity** and **Settings** icons. On a phone, a **Search** icon too.                                                                                                                                                                         |
| **Pinned bots** | Up to nine bots as round portraits, three per row, above the list so they stay in view while you scroll. Right-click a portrait, or press and hold it, then select **Unpin**. Drag one onto another to reorder. Your other apps show the same pins. |
| **Automations** | Every automation with its schedule, next run, and status, plus a **Runs** tab with recent runs.                                                                                                                                                     |
| **Bots**        | Each unpinned bot's chat, with retained job history and desktop UI. Select **+** to create a bot, or **More** > **Pin** on a bot to pin it.                                                                                                         |

**Activity** lists everything bots did, by day. Filter by kind or bot, and
revert a change to a skill or memory.

Each bot's avatar shows what it's doing, and a dot marks a bot with replies you
haven't seen. The sidebar updates as bots work, whether or not their chats are
open. Point at a bot, or use a screen reader, to read why its avatar looks
the way it does, such as "has a question", "needs your decision", or "last reply
failed".

When the web app loses its connection to the server, the sidebar shows
**Reconnecting…** or **Disconnected** below the header.

Theme and sign-out live in **Settings**:

- **Settings** > **Account** > **Appearance** sets the theme to System, Light,
  or Dark. The choice is saved to your account, so your other devices use it
  too.

On a computer, press `⌘K` or `Ctrl+K` to open the command palette. On a phone,
select **Search** in the sidebar header. The palette jumps to a bot, workspace
page, or settings section, creates a bot, and switches the theme. To search
inside conversations, ask a bot. It
[searches its transcripts](/concepts/chats#searching-the-transcript) for you.

## Request Cards

When a bot needs a decision from you, it puts a card in the bot chat.

Any bot can propose a new bot, but only you can approve its creation. Review
the proposed identity, model, and integrations on the bot request card. Select **Edit**
to change the proposal, then **Approve** or **Decline**. An approved bot is
independent of the one that proposed it, and opens its own chat.

A credential request card shows the hosts the credential is for. Select
**Add credential** to enter the value or a password manager reference, or select
**Decline**. The value goes straight to the credentials service and never
appears in the transcript.

After you decide, a card collapses to show the outcome. Bot request decisions
also appear as centered notices in the chat.

## Account access

Manage your sign-in methods in Authentik, not Crumble.
During migration only, select **Link existing account**, sign in with your old email/password or passkey, then select **Account** > **Link Authentik**.
This preserves your bots and history; matching email addresses never link accounts automatically.

Signing out ends your Crumble session only. Your Authentik session remains active.

## Notifications

Turn on browser notifications in **Settings** > **General**. The browser asks
for permission the first time.

You're notified of bot replies from chats you don't have open. Notification sounds also retain event types for unavailable desktop jobs:

| Event                                      | Sound             |
| ------------------------------------------ | ----------------- |
| A bot replies                              | A reply sound     |
| A desktop action waits (retained contract) | A bell            |
| A bot asks for a credential or a login     | A mechanical bell |

Turn the sounds off with **Sound** in the same section.

The tab title counts replies you haven't seen yet, such as `(3) Atlas | Crumble`,
until you open their chats. It also names the bot chat you have open.

### Push notifications on other devices

Server push notifications are separate from browser notifications and the tab
counter. A visible, focused web tab displaying a bot chat suppresses
pushes for that chat on every device of your account.

The web app also acknowledges each reply after its text or matching request
card appears in the viewport. Loading cards and offscreen content do not
count. Acknowledgements survive server restarts; opening a chat alone does not
mark every reply seen.

New pushes wait at least three seconds in the server's queue. This gives
clients time to report attention before delivery. A push already accepted by
Apple or Firebase cannot be recalled.

Apple and Android clients can still receive pushes, but their foreground
chats do not suppress pushes elsewhere until those clients adopt attention
reporting.

## Installing as an App

In Safari, use **Add to Dock** to open Crumble in its own window.
