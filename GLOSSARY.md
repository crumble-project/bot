# Crumble

Crumble gives each bot an identity, ongoing responsibilities, and a continuous chat with its owner.

This is the canonical glossary for every Crumble repository. Other repositories link here instead of copying terms.

## Language

**Bot**:
An independently configured assistant with its own identity, memory, capabilities, and responsibilities.
_Avoid_: Persona, session

**Bot request**:
A bot's proposal for a new bot, which the owner approves, edits, or declines in the bot chat. An approved bot is independent of the bot that asked for it.
_Avoid_: Bot creation request

**Bot chat**:
The continuous direct-message exchange between a bot and its owner, including work the bot performs in the background.
_Avoid_: Conversation session, new chat

**Chat question**:
A bot's reply that it marked as a question it needs the owner to answer before it can go on. It stays open until the owner's next message in the bot chat.
_Avoid_: Job question, prompt, notification

**Bot status**:
What a bot is doing (idle, thinking, or working) or that its latest turn failed, unless it needs the owner: it has a chat question, or it is blocked by a request that waits for the owner's decision. A retry is working, not blocked.
_Avoid_: Presence, online status

**Bot chat delivery**:
The progress of an owner's message from sending to confirmation in the bot chat's transcript, including failed sends and retries.
_Avoid_: Message execution, completed bot work

**Message gateway**:
A connection that sends the owner's messages from an external platform to an existing bot chat and returns only their associated answers. Discord is the first supported platform.
_Avoid_: Chat mirror, new session

**Voice gateway**:
A connection that carries phone calls between the owner and a bot's chat over a telephone system: each bot has its own line, the owner's speech arrives as messages, and the bot's answers are spoken back. A bot can also call the owner, and, after the owner approved it, someone else in an outside call.
_Avoid_: Phone bot, voice session, call agent

**Spoken message**:
An owner message the voice gateway heard on a call. The transcript marks it as spoken, and the bot's answer is read aloud.
_Avoid_: Voice message, voice note

**Line**:
An account on the owner's telephone system that one bot answers and calls from. A call to it reaches that bot's chat.
_Avoid_: Extension, phone number, SIP account (in product language)

**Outside call**:
A call a bot places to someone other than the owner, after the owner approved its call request.
_Avoid_: Third-party call, external call

**Call request**:
A bot's proposal to phone someone other than the owner, with the number, the callee, the goal, and the opening line, which the owner approves or declines in the bot chat.
_Avoid_: Call approval, held call

**Callee**:
The person a bot phones in an outside call. What they say is not an owner message and never reaches the bot chat directly.
_Avoid_: Contact, recipient

**Voice gateway token**:
The credential a voice gateway connects with. It reaches only the account's lines, their bots' chats, and call requests; the owner issues and revokes it in settings.
_Avoid_: API key, password, session

**Transcript**:
The complete visible history of a bot chat, including messages, replies, tool activity, and compaction events.
_Avoid_: Model context

**Workspace attachment**:
A file the owner sends with a bot chat message, available to the bot and its jobs in its workspace. Its original upload remains separate from the bot's working copy.
_Avoid_: Library file, file description

**Working context**:
The selected recent messages, summaries, instructions, and recalled material available to the bot for its next response.
_Avoid_: Full history, transcript

**Compaction**:
Summarizing older working context while keeping the original transcript available to the owner.
_Avoid_: Deleting history, starting a new chat

**Reply**:
A new message linked to an earlier transcript message, recalling that message and bounded surrounding context for the bot.
_Avoid_: Fork, branch, session

**Shared**:
Available to every bot that opts in, as opposed to belonging to one bot. MCP servers can be shared.
_Avoid_: Global, public

**Skill**:
A package of instructions for a class of task, available in a bot's workspace: a main document with a name and description, plus optional references. A bot's own skill takes precedence over a default with the same name.
_Avoid_: Prompt snippet, plugin

**Learned change**:
A change a bot or its review made to its memory, recorded with its source and reversible by the owner.
_Avoid_: Auto-save, self-update

**Coding job**:
Work a bot hands to a separate agent in its workspace, for work that runs beside the chat: several tasks at once, or one that would block the chat for long. A coding job cannot ask questions: it reports what it needs, and the bot asks the owner. The job starts with the bot's standing instructions and memory, but not the chat's messages, so the bot gives it the whole task. It uses skills as files in the workspace. The job's answer returns to the bot's chat.
_Avoid_: Subagent, session, sub-chat

**Reporter**:
The bot that delegated a task to another bot.
_Avoid_: Requester, parent bot, manager

**Automation**:
A prompt a bot receives once at a set time, repeatedly on a schedule, or whenever an event arrives at an event source, answered in its bot chat. The owner or a bot can create one.
_Avoid_: Task, scheduled task, routine, cron job

**Script automation**:
An automation that runs a shell command in its bot's workspace instead of sending a prompt to the bot chat. Only a bot with coding jobs has script automations, and only for itself.
_Avoid_: Script task, cron job, routine, script job

**Event relay**:
The Doorstep server that receives webhooks for the account and forwards them to Crumble over Crumble's own outbound connection, so Crumble needs no public address.
_Avoid_: Webhook proxy, tunnel

**Event source**:
One webhook address on the event relay, named by the owner and usable by every bot of the account. Each event that arrives there starts the automations that use the source.
_Avoid_: Webhook, hook, trigger

**Workspace**:
A bot's persistent files, on a disk only that bot and its jobs can reach. A bot with coding reads, edits, and runs commands there itself, in its bot chat, and its jobs work there too. The machine running them starts and stops as needed.
_Avoid_: Sandbox, container, VM (in product language)

**Workspace notes**:
A short file in a bot's workspace with facts the bot and its jobs learned about the machine, such as installed tools, where clones live, and servers left running. Every job of the bot sees them in its prompt, and the bot sees them while the machine runs; the bot and its coding jobs keep them current.
_Avoid_: Workspace memory, scratchpad, job memory

**Workspace template**:
The declaration a workspace's machine is built from: a NixOS system, its packages, and pinned inputs. Rebuilding it yields the same system. For now, one template serves the whole server; each bot's declared packages come on top of it.
_Avoid_: Image (for templates), VM template, flake

**Declared packages**:
The nixpkgs packages a bot keeps in its workspace, by name, resolved in the template's pinned nixpkgs. The server stores the list, and the workspace installs it again whenever it gets a fresh system. A change that fails to build changes nothing.
_Avoid_: Installed tools, package manifest, environment

**Credential**:
A secret value the owner gives one bot for a list of hosts. The bot's commands and its jobs use it through a placeholder, so the value never enters the workspace.
_Avoid_: Secret, API key, environment variable (in product language)

**GitHub App**:
A GitHub identity the owner creates in Crumble on one GitHub account and assigns to bots. In that account's repositories, the bots' coding jobs commit, push, and open pull requests as its `slug[bot]` user, through the `GH_TOKEN` credential, or as the owner when the owner signed in through it. A bot uses at most one per account.
_Avoid_: GitHub integration, machine user, bot account

**Machine account**:
A GitHub user the owner creates for bots and adds to Crumble with a personal access token. Bots assigned to it act as it on GitHub wherever none of their GitHub Apps does, and commit as it by default, with commits signed by its signing key. A bot uses at most one.
_Avoid_: Machine user, service account, bot user

**Login**:
A username and password, with an optional one-time code, that a bot's desktop jobs can fill into web pages on given hosts. Unlike a credential's, the value enters the workspace, in the page it is filled into; the password never reaches the bot's model or transcript.
_Avoid_: Account, saved password (in product language)

**Password manager**:
A secret store such as 1Password, connected to an account so any secret the owner enters can be read from it instead of stored in Crumble.
_Avoid_: Vault provider, secret store

**Web search provider**:
The service the owner chooses for the account through which every bot searches the web and reads pages.
_Avoid_: Search backend, search engine

**Mixed**:
The default web search provider, which spreads each account's searches across services that are free to use without a key.
_Avoid_: Free tier, keyless provider

**Bot desktop**:
A bot's own graphical desktop, with a browser and apps, inside its workspace. Not the Crumble desktop client.
_Avoid_: Den, bot screen, virtual desktop, computer

**Desktop job**:
Background work a bot hands to a separate agent that operates the bot desktop's windows with mouse and keyboard. The job's answer returns to the bot's chat.
_Avoid_: Den job, computer use session, browser agent

**Taking control**:
The owner operating the bot desktop directly, which pauses desktop work until the owner hands control back.
_Avoid_: Takeover, remote control, screen sharing

**Admin**:
A user authorized through the identity provider's admin group to manage server-wide settings, such as workspace size.
_Avoid_: Owner (each user owns their own bots), superuser, root
