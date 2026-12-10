---
title: Logins
description: Retained login settings and desktop sign-in contracts. Desktop jobs don't fill logins at present.
sidebar:
  order: 7
---

> Desktop jobs don't fill logins at present. Login settings and API contracts remain, but nothing fills them, so the filling workflow described here is not currently runnable. When a page needs a sign-in, a [desktop job](/concepts/workspaces#desktop-jobs) stops and reports it, and you can take control of the bot desktop to sign in yourself.

A login is a username and password, with an optional one-time code, that you
give one bot for a list of hosts. Under the retained desktop job contract, Crumble filled the login into sign-in pages on those hosts without showing the bot the password. Nothing fills logins today.

Logins and [credentials](/concepts/credentials) solve different problems:

| Kind           | For                          | Does the value enter the workspace?                                 |
| -------------- | ---------------------------- | ------------------------------------------------------------------- |
| **Credential** | Workspace API commands       | No. Commands only see a placeholder.                                |
| **Login**      | Sign-in pages in the desktop | Yes. The page holds it once it's filled, as in any browser sign-in. |

## Retained filling contract

The following describes the earlier desktop job behavior, not an available tool.

The desktop job read the sign-in page, then asked Crumble to fill a field, such
as the password. Crumble checked the page before typing anything:

- The page is served over `https`.
- The page's host is one of the login's hosts.
- The field is a text field of the page itself, not of a frame embedded in it.

If any check failed, nothing was typed and the job received the reason.

`*.example.com` covers every subdomain of `example.com`, but not `example.com`
itself. If you want both, list both.

A desktop job without a matching login named the host in its answer.

Chromium's own password manager is turned off on bot desktops, so it doesn't
save a filled password behind your back.

## What the Bot Sees

Under the retained contract, bots and desktop jobs saw login names and hosts, never stored values. Passwords were replaced in desktop readbacks, such as page text, for as long as the bot existed.

After a password fill, screenshots were blocked until the browser restarted, including across jobs. Historical passwords remained replaced after that restart. If safety records couldn't be read, Crumble refused the desktop call.

The username and one-time code are less protected. A page that says "Signed in
as ada@example.com" tells the bot the username.

## Configure a login

You can retain or edit login settings. Saving a login doesn't enable website sign-in today.

Open **Settings** > **Logins**, select **New login**, pick the bot, and fill
in:

| Field             | What to enter                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Name**          | How desktop jobs refer to the login, such as `github`. Lowercase letters, digits, `.`, `_`, and `-`.                    |
| **Hosts**         | The sites the login is for, such as `github.com`.                                                                       |
| **Username**      | The username.                                                                                                           |
| **Password**      | The password.                                                                                                           |
| **One-time code** | Optional. The setup key or `otpauth://totp/` link from the site's two-factor setup. Crumble computes each code from it. |

Values are stored encrypted and never shown again. To change one, enter a new
value. Leave a field empty to keep the saved one.

Over the API, send the login to `PUT /v1/agents/{id}/logins/{name}`:

```json
{
  "hosts": ["github.com"],
  "fields": {
    "username": { "value": "ada@example.com" },
    "password": { "value": "..." },
    "one_time_code": { "value": "JBSWY3DPEHPK3PXP" }
  }
}
```

Send `"one_time_code": null` to remove a login's one-time code.
`GET /v1/agents/{id}/logins` lists a bot's logins, without values.

## Retained login request contract

The following describes earlier job requests. No desktop job can use a login today.

Previously, a desktop job without a matching login could prompt the bot to request one. The card showed the name and hosts in chat and under **Waiting for you** in **Settings** > **Logins**.

**Add login** and **Decline** answered the request and sent the bot a message. The owner needed to check the proposed hosts before saving; the hosts came from the bot, not the owner.

Over the API, the request is listed under `requests` in
`GET /v1/agents/{id}/logins`. Saving a login with the same name answers it, and
`POST /v1/agents/{id}/logins/{name}/decline` declines it.

## Logins in a Password Manager

Each field can come from a [password manager](/concepts/password-managers)
instead of being stored in Crumble. Select the password manager above the
field and paste a reference:

| Password manager | Reference                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1Password        | A reference to the field, such as `op://Private/GitHub/password`.                                                                                                                                                        |
| 1Password item   | Select **1Password item** at the top of the editor and give the item, such as `op://Private/GitHub`. It fills the username, the password, and the one-time code if the item has one. 1Password computes the code itself. |

Over the API, send
`{"reference": {"passwordManager": "1password", "reference": "op://..."}}` for a
field, or
`"item": {"passwordManager": "1password", "reference": "op://Private/GitHub"}`
instead of `fields`.

Crumble reads every reference once when you save, and saves nothing if one
can't be read.

## Earlier fills

Fill records are retained for 90 days: when, which field, on which host, and why
the value couldn't be read, if it couldn't. Open a login's **More** menu and
select **Fills** to see them, or call `GET /v1/agents/{id}/logins/{name}/uses`.
A login's row shows when it was last filled, or the newest error.
