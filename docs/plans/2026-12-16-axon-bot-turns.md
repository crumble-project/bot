# Opt-in Axon bot turns (vertical slice)

> Historical plan. The Axon-only cutover superseded the Pi fallback, per-bot opt-in, dual-store synchronization, and rollback design. See [current configuration and migration](../../apps/docs/content/self-hosting/configuration.md#run-bots-on-axon).

Run an opted-in bot's chat turns on Axon through `axon rpc stdio` host mode, while Pi stays the default engine and the store of record for the chat.

## Decisions

- **Pi's per-bot SQLite stays the only chat transcript.** Crumble writes every Axon-era user input and published reply into the bot's Pi root conversation with `conversation.submit({type:"write", ...})`. The UI, history search, message gateway, and rollback keep reading Pi. Nothing is imported from or dropped in either direction. This avoids the #174 failure (history read only from the new store) and the #176 failure (Axon-era chats dropped on rollback).
- **Opt-in is operator configuration, not product state.** `CRUMBLE_AXON_BIN` (path to the `axon` binary) and `CRUMBLE_AXON_AGENTS` (comma-separated bot IDs). Without both, every bot runs on Pi. No API, UI, or migration changes.
- **The engine is chosen per submission and recorded in its ID.** Axon submission IDs start with `axon:`. `wait`, `abort`, and recovery route by the ID, not by the current flag, so flipping the flag never sends an in-flight turn to the other engine.
- **One short-lived Axon process per turn.** Spawn, `hello` (resume the saved session), sync history, `prompt` with `key = requestId`, wait for `operation_finished`, publish, `shutdown`. No idle process, no timers.
- **Publication comes from Axon's durable history**, not from streamed events: `history_page` after the committed user entry. The Pi write uses request ID `axon-reply:<requestId>`, so a retry after a crash cannot publish twice.
- **History sync Pi -> Axon** appends Pi entries that are not Axon-origin as one `append_entry` (`kind: "crumble.history"`, `key: "pi-sync:<lastPiEntryId>"`). The watermark and session ID live in the `settings` table under `axon:<agentId>`. Over 1 MiB, the oldest part is cut with an explicit note to the model.
- **Rollback (Axon -> Pi) needs no conversion.** Published replies carry a Pi assistant `model` message plus a list of tools already executed, so Pi continues with full context and does not repeat external actions. Unsafe cases fail closed: a turn whose submission is `axon:` cannot be resumed by Pi; when Axon is disabled, such executions fail with an explicit error instead of running again.
- **Session loss fails closed.** A saved session ID that Axon cannot resume is an error, never a silent new session. Save the session ID before sending the prompt.
- **Workspace tools:** Axon guest builtins `read`, `write`, `edit`, `bash`, executed by `axon guest` inside the bot's workspace through a Crumble relay that grants one agent per token. Crumble supplies selected native tools through client RPC. See [Live turns, steering, client tools](#live-turns-steering-client-tools).
- **Isolation:** Axon runs with a minimal environment (`PATH`, `HOME`, `AXON_HOME` under its storage). Model credentials go only in `hello`. The guest runs with `env -i` plus the workspace shell environment (placeholder credentials).
- **Unsupported cases fail closed** with an explicit execution error: non-Soma providers (unless a scripted model is injected in tests), missing binary, unresumable session.

## Interfaces

### `apps/server/src/axon/rpc.ts` (worker 1)

```ts
export type AxonLaunch = {
  bin: string;
  storageDir: string; // absolute, existing; sent as config.storage_dir
  resume?: string; // session ID, passed as --resume
  env: Record<string, string>; // the whole child environment
  cwd: string; // launch directory
  config: Record<string, unknown>; // hello config without storage_dir
};
export class AxonRpcError extends Error {
  readonly code: string;
  readonly reason?: string;
}
export type AxonNotification = { type: string; [key: string]: unknown };
export type OperationFinished = {
  operation_id: string;
  outcome: "completed" | "aborted" | "failed";
  error: unknown;
  undelivered_request_ids: Array<number>;
  settled?: unknown;
};
export interface AxonProcess {
  readonly sessionId: string;
  readonly state: Record<string, unknown>; // hello result.state
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T>;
  onNotification(
    listener: (notification: AxonNotification) => void,
  ): () => void;
  finished(operationId: string): Promise<OperationFinished>; // also resolves for finishes seen before the call
  shutdown(): Promise<void>; // shutdown request, then kill after a bounded wait
  kill(): void;
  readonly exited: Promise<number | null>;
}
export function startAxon(launch: AxonLaunch): Promise<AxonProcess>;
```

### `apps/server/src/axon/guest-relay.ts` (worker 2)

```ts
export type GuestStream = {
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  output: AsyncIterable<Uint8Array>;
};
export type OpenGuest = (agentId: string) => Promise<GuestStream>;
export interface GuestRelay {
  grant(agentId: string): { command: Array<string>; revoke(): void }; // argv for hello config.guest.command
  close(): Promise<void>;
}
export function startGuestRelay(open: OpenGuest): Promise<GuestRelay>;
```

`Workspaces.axonGuest(agentId, shellEnv)` returns an `Effect<GuestStream, WorkspaceStreamFailed>` that starts the workspace if needed and runs `axon guest` in `/workspace` with `env -i` and the shell environment.

### `apps/server/src/axon/engine.ts` (worker 3)

Routes from `bots/runtime.ts` for `axon:` submissions and opted-in agents: `submit`, `wait`, `abort`, recovery.

## Remaining gates (not in this slice)

The Axon path still lacks non-Soma providers, specialized jobs, live image steering, and native tools such as `react`, `show`, `mark_question`, credential and login requests, and `delegate`/`ask_bot`. CI needs an Axon binary to run the integration tests.

Manual checks used a disposable Microsandbox VM and DeepSeek through Soma for a two-turn file write and read. A separate live DeepSeek test held a synthetic tool, delivered a correction to the same operation, saw partial text, and verified both words in the saved reply. Desktop control uses a simulated desktop in tests.

## Deviations

### Worker 3 (engine, history sync, transcript, wiring)

- **Aborted and failed turns write a hidden marker.** The plan says they publish nothing visible. They still write `crumble.axon-reply` (request ID `axon-reply:<requestId>`) with `outcome: "aborted" | "failed"` and empty `text`. The transcript and `response()` hide it; its Pi `model` message says the turn stopped and lists tools already executed, so a rollback to Pi doesn't repeat them. Recovery returns this record instead of rerunning.
- **The Pi user write happens in `submit`, before the per-agent queue.** That way the transcript shows the message at once, and recovery can rebuild the turn from Pi. Two quick messages to one bot are stored in Pi as user1, user2, reply1, reply2; Pi would queue the second one behind reply1.
- **The session ID is saved before `prompt`, not at `committed`** (lead fix). Saving it at `committed` left a window in which a crash made recovery start a new session and rerun tools. Now the pointer is durable before Axon can run anything. On recovery, a saved session with no Axon log on disk (`sessions/**/_<id>.jsonl`) provably ran nothing, so the turn starts a new session and seeds the full history. A saved session whose log exists but cannot be resumed fails closed. Test: "a crash right after Axon accepts a turn resumes its session and does not rerun tools"; it fails when the save is moved back to `committed`.
- **Host prompt** uses `conversationPromptParts` (system plus `soul`, `memory`, `clock` sections) instead of the joined `conversationInstructions` string. Axon joins them into the same text.
- **Test seams in `AxonOptions`:** `scriptedModel(agentId)` replaces the Soma config, and `start` wraps `startAxon`, so tests can kill or abort at `tool_start`. Production leaves both unset.
- **`abort(agent)` also cancels turns queued behind the running one.** They publish the aborted marker and never start Axon.
- **Recovery rebuilds the prompt from the Pi user entry:** text blocks joined with blank lines (same as at submit), images named `image-N.<ext>`. `response()` finds the reply by request ID among the newest 2000 Pi entries.
- **The Pi model's image check still runs for Axon submissions**, and an Axon submission without a request ID is refused.
- **`wait()`'s Pi `context` (abort signal) is ignored for Axon turns.** A caller's timeout still returns, but the turn keeps running.
- **`tenant.ts` starts one `GuestRelay` per tenant** when Axon is configured and workspaces exist, and grants the guest per turn through `Workspaces.axonGuest(agentId, credentials.env(agentId))`. Not exercised end to end yet.

### Review fixes

- **History sync seeds Axon-era turns when the Axon session is new.** The plan says to append only entries that are not Axon-origin. A new session (no resumable log) now gets Axon-era inputs and published replies too, except the current turn's input, which goes through `prompt`. A resumed session skips an Axon input only when Axon holds it: its `crumble.axon-reply` has nonempty `axonEntryIds`, or it is the current turn's input. Replies with nonempty `axonEntryIds` are skipped; everything else, such as the input and marker of a queued turn that was stopped before its prompt, is appended. Test: "a fresh Axon session is seeded with the earlier Axon-era turns".
- **Pi submissions are refused while Axon has a live or queued turn for the bot** ("still answering on Axon"), and the Axon user write must settle as `done` before the turn is scheduled. Test: "a Pi message is refused while an Axon turn runs".
- **`submit` returns a published reply instead of running again.** A retried submit whose request ID already has a `crumble.axon-reply` (for example an aborted queued turn) settles with that record and never prompts Axon. Test: "a retried submit of an aborted queued turn does not run it".
- **An abort before `prompt` sends nothing.** The engine checks for an abort right before `prompt` and publishes the aborted marker. An abort that arrives while the Axon process runs but before the prompt is sent kills the process, and the turn publishes the aborted marker. Test: "stopping a turn while Axon starts never sends the prompt" (covers the check; the kill path has no test of its own).
- **Recovery in `wait` runs when the turn reaches the head of the queue**, not eagerly. Test: "recovering a turn queued behind a running one leaves no unhandled rejection".
- **Collecting a turn's Axon history skips `crumble.history` client entries**, so a Pi entry written between a crash and recovery doesn't cut the recovered reply. Test: "a Pi turn between a crash and recovery doesn't hide the recovered reply".
- **The published reply joins every assistant text of the turn**, in order and separated by blank lines, instead of keeping only the last one. Test: "every assistant text of a turn is published in order".
- **`abort` stops the Axon turn only when the conversation is the bot's root chat.** Test: "stopping another conversation of the bot leaves its Axon turn running".
- **Waiting on an `axon:` submission while Axon is disabled writes a hidden warning for Pi** before it fails: a `crumble.axon-reply` with request ID `axon-reply:<requestId>`, `outcome: "failed"`, `error: "unknown"`, and a model message saying that the outcome is unknown, tools may have run, and the state must be checked before an action is repeated. It is written only when the turn's input exists and no reply does, so it appears once. Turns that throw while Axon is enabled get no marker; recovery handles them. Test: "a rollback with an unsettled Axon turn warns Pi that its outcome is unknown".
- **A failed stdin write or flush to Axon fails the process** (`process_exited`) and kills it, instead of leaving the rejection unhandled. No test: Bun's pipe write failure can't be triggered reliably.

### Live turns, steering, client tools

- **Live state.** `AxonEngine` keeps per-bot activity in memory (streamed text, running tool calls by call ID, `struggling` after a failed `tool_end`), exposed by `activity(agentId)` and `subscribe(agentId, listener)`. It exists from the start of `submit` (before the Pi user write, so a watcher never sees an idle chat with an unanswered message) until the per-bot queue is empty, which is after the last reply is published. Text resets on `assistant` and `retry` per the RPC contract, so the finished text shows as `thinking` until the reply is published. Tool calls clear when the process ends. Test: "a watched chat shows the streamed Axon text while it runs, then only the reply".
- **Snapshot and watch.** For the root chat, `AgentRuntime.snapshot` reports `running`, the streamed text as `partial`, and an optional `working` from `activityWorking` (working.ts, same tool-name sets as `workingOf`); `bots-reads` prefers it. `watch` also subscribes to the engine and re-sends snapshots with at most one in flight and one pending rerun, no timers. No contract change.
- **Steering.** A text-only `submit` while the bot's Axon turn has a known operation, is not aborted or finished, and is the only scheduled turn writes the Pi user entry, then sends `steer {operation_id, text, key: requestId, metadata: {requestId}}`. Otherwise, or when `steer` is refused or the process is gone, it queues as before. Requiring the only scheduled turn keeps reply order equal to Pi input order. `delivered` events map `metadata.requestId` to the Axon entry ID. After `operation_finished`, the engine publishes the prompt's reply, then each delivered steer's reply in send order, each from history after its own user entry up to the next user message, with request ID `axon-reply:<requestId>` and the steer's entry ID first in `axonEntryIds`. A reply cut off by a later user message counts as `completed`; the last one takes the operation's outcome. Undelivered steers get the aborted or failed marker, or run as a new turn after a completed operation. An empty completed reply is hidden in the transcript and its Pi model message reads `[No reply text.]`. Tests: "a message sent during a running turn is steered into it and gets its own reply", "a message Axon refuses to steer runs as its own turn afterwards", "stopping a turn settles a steered message that was not delivered yet".
- **Recovery of steered turns** needs no new state: `prompt` with the steer's key returns `duplicate` and its entry ID when Axon saved it. A crash after delivery and before publication recovers in either order of `wait`, publishes each reply once, and reruns no tool (the unfinished client call gets Axon's outcome-unknown error). Tests: "a crash after a steer was delivered recovers both replies once without rerunning tools (prompt first | steer first)". On resume, history sync checks recent Axon request IDs before copying unanswered steers and retries an interrupted copy with the same range key. It favors retaining context if compaction or the 2,000-entry lookup limit hides an older match.
- **Client tools.** `AxonHost.tools?: () => Promise<AxonToolset | undefined>` with a local structural type matching `client-tools.ts`. `drive` sends the declarations in `set_tools.tools`, answers `client_tool_call` with `client_tool_result` (a thrown error becomes an `is_error` result; reply errors such as `stale_tool_call` are ignored), and aborts a call's signal on `client_tool_cancelled` and when the turn ends; a cancelled call sends no result. Running client calls show in the working state. For wiring and tests, `RuntimeCallbacks.axonTools(agent)` supplies the toolset to `axonHost` (not in the task's interface), and is now only a test override. Test: "a client tool runs for the model and shows as searching while it runs".
- **Existing test now takes the steering path.** In engine.test.ts, "a retried submit of an aborted queued turn does not run it" sends its second message while the first turn's tool runs, so that message is now steered, not queued. The test still passes, but the abort of a queued turn behind a running one has no test of its own. engine.test.ts was outside this task's files, so I left it unchanged.
- **Native tools on Axon.** `client-tools.ts` adapts Pi `ToolRegistration`s to Axon client tools behind an allowlist: profile files, history, web search and extract, event payload, bot listing and delegation status, schedule, `request_bot`, and MCP tools. Unsupported `ToolExecutionApi` members throw instead of being faked. By default `AgentRuntime` passes it the bot's profile tools and installed extension tools for the root conversation, with a workspace grant for `send_file` when available. `computer_use` operates the bot desktop. Successful file and screenshot deliveries use `crumble.axon-tool` entries keyed by request and call ID. The upload and chat write are not atomic: verify a file in the library before retrying an uncertain delivery. `engine.ts` imports `AxonToolset` from it instead of keeping a local type. Tests: `client-tools.test.ts`, and "the model reads the bot's memory through Crumble's own profile tool", which fails when the default wiring is removed.
