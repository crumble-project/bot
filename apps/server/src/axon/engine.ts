import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
  Cursor,
  EntryRecord,
  SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import { Predicate } from "effect";
import { z } from "zod";
import type { ChatEntries } from "../chat-log/chat-entries";
import { errorText } from "../shared/errors";
import {
  AXON_REPLY_ENTRY,
  axonReplyData,
  MESSAGE_ENTRY,
} from "../transcript/entries";
import { axonReplyText } from "../transcript/transcript";
import { ASIDE_TOOLS } from "./client-tools";
import type {
  AxonToolContent,
  AxonToolDeclaration,
  AxonToolset,
} from "./client-tools";
import {
  HISTORY_KIND,
  renderHistory,
  unconfirmedAxonInputs,
} from "./history-sync";
import type { CurrentTurn, PiContextEntry } from "./history-sync";
import { startAxon } from "./rpc";
import type {
  AxonNotification,
  AxonProcess,
  JsonObject,
  OperationFinished,
} from "./rpc";

const PREFIX = "axon:";
const PAGE_BYTES = 262_144;
const SCAN_LIMIT = 2000;
const GUEST_BUILTINS = ["read", "write", "edit", "bash"];

export const isAxonSubmission = (id: string) => id.startsWith(PREFIX);
export const axonSessionKey = (agentId: string) => `${PREFIX}${agentId}`;
const submissionOf = (requestId: string) => `${PREFIX}${requestId}`;
const requestOf = (submissionId: string) => submissionId.slice(PREFIX.length);
const replyRequest = (requestId: string) => `axon-reply:${requestId}`;

export type AxonSettings = {
  get: (key: string) => Promise<JsonValue | undefined>;
  set: (key: string, value: JsonValue) => Promise<void>;
};

export type AxonGuestGrant = { command: Array<string>; revoke(): void };

// A turn runs in the bot's session; an aside is a separate, read-only
// execution that answers one message while the turn is blocked on a tool.
export type AxonExecution = "turn" | "aside";

export type AxonOptions = {
  bin: string;
  // When set, only these bots may run on Axon; empty means none.
  agents?: ReadonlySet<string> | undefined;
  // Bots that stay on Pi although they could run on Axon. Wins over `agents`.
  piAgents?: ReadonlySet<string>;
  settings: AxonSettings;
  guest?: (agentId: string) => Promise<AxonGuestGrant | undefined>;
  scriptedModel?: (
    agentId: string,
    execution: AxonExecution,
  ) => JsonValue | undefined;
  start?: typeof startAxon;
  // Off unless set: a text message sent while the turn waits for a tool is
  // first offered to an aside instead of being steered into the turn.
  asides?: boolean;
  // How long an aside may run before its process is killed and its message
  // goes to the turn instead. Defaults to ASIDE_DEADLINE_MS.
  asideDeadlineMs?: number;
};

export const ASIDE_DEADLINE_MS = 60_000;

export const AXON_BIN_ENV = "CRUMBLE_AXON_BIN";
export const AXON_AGENTS_ENV = "CRUMBLE_AXON_AGENTS";
export const PI_AGENTS_ENV = "CRUMBLE_PI_AGENTS";

const idsOf = (value: string) =>
  new Set(
    value
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );

// Without a binary every bot runs on Pi. With one, every bot with a Soma
// model runs on Axon, unless CRUMBLE_AXON_AGENTS is set (even empty), which
// limits Axon to the bots it lists. CRUMBLE_PI_AGENTS keeps bots on Pi.
export function axonFromEnv(env: Record<string, string | undefined>) {
  const bin = env[AXON_BIN_ENV]?.trim();
  const agents = env[AXON_AGENTS_ENV];

  return bin
    ? {
        bin,
        agents: agents === undefined ? undefined : idsOf(agents),
        piAgents: idsOf(env[PI_AGENTS_ENV] ?? ""),
        asides: true,
      }
    : undefined;
}

export type AxonHost = {
  agentId: string;
  conversation: ChatEntries;
  model: { provider: string; model: string };
  config: (execution?: AxonExecution) => Promise<JsonObject>;
  tools?: () => Promise<AxonToolset | undefined>;
  // The input came from the owner, so its turn may get owner-only tools. An
  // input steers only into a turn of the same kind: owner-only tools never
  // act on an event's text, and an owner's message keeps them.
  owner?: boolean | undefined;
};

export type AxonActivity = {
  text: string;
  tools: Array<{ name: string; args: unknown }>;
  struggling: boolean;
};

type Activity = {
  text: string;
  tools: Map<string, { name: string; args: unknown }>;
  struggling: boolean;
};

type UserContent = UserMessage["content"];
type StoredContent = NonNullable<EntryRecord["model"]>[number]["content"];

type Turn = { requestId: string; text: string; images: Array<AxonImage> };
type Recovered =
  | { type: "turn"; turn: Turn }
  | { type: "settled"; record: SettledSubmissionRecord };
type AxonImage = { name: string; data: string };

type Outcome = OperationFinished["outcome"];

type ToolRun = { name: string; isError: boolean; args: string };

type Conversed = {
  outcome: Outcome;
  error: string | undefined;
  text: string;
  tools: Array<ToolRun>;
  entryIds: Array<string>;
  steered?: Map<Steer, Conversed>;
};

type Steer = {
  turn: Turn;
  sent: Promise<boolean>;
  resolve(
    record: SettledSubmissionRecord | Promise<SettledSubmissionRecord>,
  ): void;
  reject(error: unknown): void;
};

type Ran = {
  settled: Promise<SettledSubmissionRecord> | SettledSubmissionRecord;
  leftovers: Array<Steer>;
};

type Live = {
  aborted: boolean;
  owner: boolean;
  prompted?: boolean;
  process?: AxonProcess | undefined;
  operation?: string | undefined;
  closed?: boolean;
  steers: Array<Steer>;
  delivered: Map<string, string>;
  calls: Map<string, { controller: AbortController; callId: string }>;
  // Tools of the turn between tool_start and tool_end, builtins included.
  running: Set<string>;
};

const RETURN_TOOL: AxonToolDeclaration = {
  name: "return_to_main",
  description:
    "Pass the owner's message to your work in progress instead of answering it here. Call it first, alone and without a reply, unless the message is a question that stands on its own.",
  parameters: { type: "object", properties: {} },
  read_only: true,
};

const ASIDE_INSTRUCTIONS = [
  "The owner sent this message while you are still working on an earlier request. You see only this message: not the conversation and not the work in progress.",
  `Answer it here only if it is a question that stands on its own, which you can answer from what you know or with the reading tools you have. Otherwise call ${RETURN_TOOL.name}: when the message corrects, changes, stops, continues, or adds to the work in progress; when it asks you to do or change anything; when it refers to earlier messages or the ongoing work; or when you are unsure.`,
  "Do not mention this split or the work in progress in your answer.",
].join("\n\n");

const hostPrompt = z.looseObject({ system: z.string() });

const failure = (text: string) => ({
  content: [{ type: "text", text }] satisfies AxonToolContent,
  is_error: true,
});

const savedSession = z.object({
  sessionId: z.string(),
  syncedThrough: z.number().nullable(),
  // A history copy up to this Pi entry was sent under the key
  // pi-sync:<syncing> and may not have reached Axon.
  syncing: z.number().optional(),
});

const historyMessage = z.object({
  role: z.string(),
  blocks: z
    .array(
      z.looseObject({
        type: z.string(),
        text: z.string().optional(),
        call_id: z.string().optional(),
        name: z.string().optional(),
        args: z.json().optional(),
      }),
    )
    .nullable()
    .optional(),
  call_id: z.string().optional(),
  tool_name: z.string().optional(),
  is_error: z.boolean().optional(),
  stop_reason: z.string().optional(),
});

const historyEntry = z.looseObject({
  id: z.string(),
  kind: z.string(),
  message: historyMessage.optional(),
});

const historyPage = z.looseObject({
  entries: z.array(historyEntry),
  start: z.number().optional(),
  has_more: z.boolean(),
});

const promptReply = z.object({
  operation_id: z.string().optional(),
  duplicate: z.boolean().optional(),
  entry_id: z.string().optional(),
});

const operationReply = z.object({ operation_id: z.string() });

const rootEvent = z.looseObject({
  type: z.literal("event"),
  source: z.literal("root"),
  kind: z.string(),
  data: z.unknown(),
});

const deltaData = z.looseObject({ kind: z.string(), text: z.string() });

const toolData = z.looseObject({
  call: z
    .looseObject({ call_id: z.string(), name: z.string(), args: z.unknown() })
    .nullable(),
  message: z.looseObject({ is_error: z.boolean().optional() }).nullish(),
});

const deliveredData = z.looseObject({
  entry_id: z.string().nullable(),
  metadata: z.looseObject({ requestId: z.string() }).nullish(),
});

const clientToolCall = z.looseObject({
  type: z.literal("client_tool_call"),
  operation_id: z.string(),
  id: z.string(),
  call_id: z.string(),
  name: z.string(),
  arguments: z.unknown(),
});

const clientToolCancelled = z.looseObject({
  type: z.literal("client_tool_cancelled"),
  id: z.string(),
});

const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function turnOf(requestId: string, content: StoredContent): Turn {
  if (!Array.isArray(content)) {
    return { requestId, text: content, images: [] };
  }

  const text = content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n");

  const images = content.flatMap((block, index) =>
    block.type === "image"
      ? [
          {
            name: `image-${index + 1}.${block.mimeType.split("/")[1] ?? "png"}`,
            data: block.data,
          },
        ]
      : [],
  );

  return { requestId, text, images };
}

async function findEntry(
  conversation: ChatEntries,
  matches: (entry: EntryRecord) => boolean,
) {
  let cursor: Cursor | undefined;
  let seen = 0;

  do {
    const page = await conversation.entries(
      { order: "descending" },
      200,
      cursor,
      BACKGROUND_CONTEXT,
    );
    const found = page.items.find(matches);

    if (found) {
      return found;
    }
    seen += page.items.length;
    cursor = page.next;
  } while (cursor && seen < SCAN_LIMIT);

  return undefined;
}

const requestIdOf = (entry: EntryRecord) =>
  Predicate.hasProperty(entry.data, "requestId")
    ? entry.data.requestId
    : undefined;

const isTurnInput = (requestId: string) => (entry: EntryRecord) =>
  entry.kind === MESSAGE_ENTRY &&
  requestIdOf(entry) === requestId &&
  Predicate.hasProperty(entry.data, "engine") &&
  entry.data.engine === "axon";

const isReplyTo = (requestId: string) => (entry: EntryRecord) =>
  entry.kind === AXON_REPLY_ENTRY && requestIdOf(entry) === requestId;

export async function axonReply(
  conversation: ChatEntries,
  submissionId: string,
): Promise<Array<string>> {
  const entry = await findEntry(
    conversation,
    isReplyTo(requestOf(submissionId)),
  );
  const reply = entry && axonReplyText(entry);

  return reply ? [reply.text] : [];
}

async function piContext(
  conversation: ChatEntries,
): Promise<Array<PiContextEntry>> {
  const view = await conversation.context(BACKGROUND_CONTEXT);

  return view.entries.map((entry, index) => ({
    id: Number(entry.id),
    kind: entry.kind,
    data: entry.data,
    messages: view.contributions[index] ?? [],
  }));
}

const stopped = (): Conversed => ({
  outcome: "aborted",
  error: undefined,
  text: "",
  tools: [],
  entryIds: [],
});

function describeTool(tool: ToolRun) {
  return `${tool.name}(${tool.args})${tool.isError ? " [failed]" : ""}`;
}

function assistantMessage(
  model: AxonHost["model"],
  text: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "axon",
    provider: model.provider,
    model: model.model,
    usage: ZERO_USAGE,
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function replyMessage(
  host: AxonHost,
  outcome: Outcome,
  text: string,
  tools: Array<ToolRun>,
): AssistantMessage {
  const lead =
    outcome === "completed"
      ? text
      : `[This turn was ${outcome === "aborted" ? "stopped" : "cut short by an error"} before a reply.]`;

  const note = tools.length
    ? `Already executed in this turn (do not repeat): ${tools.map(describeTool).join("; ")}`
    : "";

  return assistantMessage(
    host.model,
    [lead, note].filter(Boolean).join("\n\n") || "[No reply text.]",
  );
}

const UNKNOWN_OUTCOME =
  "[The outcome of this request is unknown: it was sent to Axon, which is no longer enabled, before it finished. Tools may have run. Inspect the current state before repeating any action.]";

export async function markAxonUnknown(
  conversation: ChatEntries,
  submissionId: string,
  model: AxonHost["model"],
) {
  const requestId = requestOf(submissionId);

  if (
    (await findEntry(conversation, isReplyTo(requestId))) ||
    !(await findEntry(conversation, isTurnInput(requestId)))
  ) {
    return;
  }

  const submission = await conversation.submit(
    {
      type: "write",
      requestId: replyRequest(requestId),
      entry: {
        kind: AXON_REPLY_ENTRY,
        data: {
          text: "",
          requestId,
          outcome: "failed",
          tools: [],
          axonEntryIds: [],
          timestamp: Date.now(),
          error: "unknown",
        },
        model: [assistantMessage(model, UNKNOWN_OUTCOME)],
      },
    },
    BACKGROUND_CONTEXT,
  );
  await submission.wait(BACKGROUND_CONTEXT);
}

function settledOf(
  host: AxonHost,
  entry: EntryRecord,
  submission: SettledSubmissionRecord,
): SettledSubmissionRecord {
  const data = axonReplyData.safeParse(entry.data).data;

  if (data?.outcome === "completed") {
    return submission;
  }

  return {
    id: submission.id,
    conversationId: host.conversation.id,
    type: "write",
    status: "unanswered",
    reason: data?.outcome ?? "failed",
    detail:
      data?.outcome === "aborted"
        ? "The turn was stopped"
        : "Axon could not finish this turn",
  };
}

function summarize(
  entries: Array<z.infer<typeof historyEntry>>,
): Omit<Conversed, "outcome" | "error"> & { stop: string | undefined } {
  const calls = new Map<string, { name: string; args: string }>();
  const tools: Array<ToolRun> = [];
  const texts: Array<string> = [];
  let stop: string | undefined;

  for (const entry of entries) {
    const message = entry.message;

    if (message?.role === "assistant") {
      const blocks = message.blocks ?? [];

      for (const block of blocks) {
        if (block.type === "text" && block.text?.trim()) {
          texts.push(block.text);
        }
      }

      for (const block of blocks) {
        if (block.type === "tool_call" && block.call_id) {
          calls.set(block.call_id, {
            name: block.name ?? "tool",
            args: JSON.stringify(block.args ?? {}).slice(0, 300),
          });
        }
      }

      stop = message.stop_reason;
    }

    if (message?.role === "tool") {
      const call = message.call_id ? calls.get(message.call_id) : undefined;

      tools.push({
        name: message.tool_name ?? call?.name ?? "tool",
        args: call?.args ?? "",
        isError: message.is_error ?? false,
      });
    }
  }

  return {
    text: texts.join("\n\n"),
    tools,
    entryIds: entries.map((entry) => entry.id),
    stop,
  };
}

async function turnHistory(axon: AxonProcess, userEntryId: string) {
  const entries: Array<z.infer<typeof historyEntry>> = [];
  let after = userEntryId;

  for (;;) {
    const page = historyPage.parse(
      await axon.request("history_page", {
        after_id: after,
        max_bytes: PAGE_BYTES,
      }),
    );

    for (const entry of page.entries) {
      if (entry.kind === "client" && entry["client_kind"] === HISTORY_KIND) {
        continue;
      }

      if (entry.message?.role === "user" || entry.kind === "client") {
        return { entries, cut: true };
      }
      entries.push(entry);
    }

    const last = page.entries.at(-1);

    if (!page.has_more || !last) {
      return { entries, cut: false };
    }
    after = last.id;
  }
}

const syncThrough = (entry: z.infer<typeof historyEntry>) =>
  entry.kind === "client" &&
  entry["client_kind"] === HISTORY_KIND &&
  Predicate.hasProperty(entry["data"], "through") &&
  Predicate.isNumber(entry["data"].through)
    ? entry["data"].through
    : undefined;

// Which of the given requests the session already holds as input, read from
// the requestId metadata of its user entries, newest first. Inputs written to
// Pi after a history copy reach Axon after it, so the scan stops at a copy
// older than every candidate.
async function inputsInAxon(
  axon: AxonProcess,
  candidates: Array<{ id: number; requestId: string }>,
) {
  const wanted = new Set(candidates.map((candidate) => candidate.requestId));
  const found = new Set<string>();

  if (!wanted.size) {
    return found;
  }

  const oldest = Math.min(...candidates.map((candidate) => candidate.id));
  let before: number | undefined;
  let seen = 0;

  for (;;) {
    const page = historyPage.parse(
      await axon.request("history_page", {
        ...(before !== undefined && { before }),
        max_bytes: PAGE_BYTES,
      }),
    );

    for (const entry of page.entries.toReversed()) {
      const metadata = entry["metadata"];

      if (
        entry.message?.role === "user" &&
        Predicate.hasProperty(metadata, "requestId") &&
        Predicate.isString(metadata.requestId) &&
        wanted.has(metadata.requestId)
      ) {
        found.add(metadata.requestId);
      }

      const through = syncThrough(entry);

      if (through !== undefined && through < oldest) {
        return found;
      }
    }

    seen += page.entries.length;

    if (
      found.size === wanted.size ||
      !page.has_more ||
      page.start === undefined ||
      seen >= SCAN_LIMIT
    ) {
      return found;
    }
    before = page.start;
  }
}

async function segment(
  axon: AxonProcess,
  userEntryId: string,
  finished: OperationFinished | undefined,
): Promise<Conversed> {
  const { entries, cut } = await turnHistory(axon, userEntryId);
  const summary = summarize(entries);
  const ended: Outcome =
    summary.stop === "aborted" || (!cut && axon.state["aborted"] === true)
      ? "aborted"
      : summary.stop === "error" || (!cut && !summary.stop)
        ? "failed"
        : "completed";
  const last = !cut && finished;

  return {
    outcome: last ? finished.outcome : ended,
    error:
      last && finished.error !== null ? errorText(finished.error) : undefined,
    text: summary.text,
    tools: summary.tools,
    entryIds: summary.entryIds,
  };
}

const isTextOnly = (turn: Turn) => !turn.images.length && !!turn.text.trim();

function committedEntry(axon: AxonProcess) {
  let entryId: string | undefined;
  const stop = axon.onNotification((notification: AxonNotification) => {
    const data = notification["data"];

    if (
      notification.type === "event" &&
      notification["kind"] === "committed" &&
      Predicate.hasProperty(data, "entry_id") &&
      Predicate.isString(data.entry_id) &&
      entryId === undefined
    ) {
      entryId = data.entry_id;
    }
  });

  return { current: () => entryId, stop };
}

// The private home directories of an Axon process under `storage`, and the
// environment that points it at them.
async function processEnv(storage: string) {
  const home = join(storage, "home");
  const axonHome = join(storage, "axon-home");

  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(axonHome, { recursive: true, mode: 0o700 });

  return { PATH: "/usr/bin:/bin", HOME: home, AXON_HOME: axonHome };
}

async function hasSessionLog(storage: string, sessionId: string) {
  const suffix = `_${sessionId}.jsonl`;
  const names = await readdir(join(storage, "sessions"), {
    recursive: true,
  }).catch((error: unknown) => {
    if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
      return [];
    }

    throw error;
  });

  return names.some((name) => name.endsWith(suffix));
}

export class AxonEngine {
  private readonly turns = new Map<string, Promise<SettledSubmissionRecord>>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly live = new Map<string, Live>();
  private readonly epochs = new Map<string, number>();
  private readonly scheduled = new Map<string, number>();
  private readonly submitting = new Map<string, number>();
  private readonly activities = new Map<string, Activity>();
  private readonly listeners = new Map<string, Set<() => void>>();
  // Per bot, the last aside in line: asides run one at a time, in the
  // order their messages arrived, so steers keep that order too.
  private readonly asides = new Map<string, Promise<unknown>>();
  private readonly asideProcesses = new Map<string, Set<AxonProcess>>();
  private closed = false;

  constructor(
    private readonly dataDir: string,
    private readonly options: AxonOptions,
  ) {}

  keepsOnPi(agentId: string) {
    const { agents, piAgents } = this.options;

    return (
      piAgents?.has(agentId) === true ||
      (agents !== undefined && !agents.has(agentId))
    );
  }

  busy(agentId: string) {
    return (
      this.live.has(agentId) ||
      this.queues.has(agentId) ||
      this.asides.has(agentId)
    );
  }

  get scriptedModel() {
    return this.options.scriptedModel;
  }

  activity(agentId: string): AxonActivity | undefined {
    const activity = this.activities.get(agentId);

    return (
      activity && {
        text: activity.text,
        tools: [...activity.tools.values()],
        struggling: activity.struggling,
      }
    );
  }

  subscribe(agentId: string, listener: () => void) {
    const listeners = this.listeners.get(agentId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(agentId, listeners);

    return () => {
      listeners.delete(listener);

      if (!listeners.size && this.listeners.get(agentId) === listeners) {
        this.listeners.delete(agentId);
      }
    };
  }

  private changed(agentId: string) {
    for (const listener of this.listeners.get(agentId) ?? []) {
      try {
        listener();
      } catch {}
    }
  }

  async submit(
    host: AxonHost,
    requestId: string,
    content: UserContent,
    data: Record<string, JsonValue>,
  ) {
    const agentId = host.agentId;
    this.submitting.set(agentId, (this.submitting.get(agentId) ?? 0) + 1);
    this.begin(agentId);

    try {
      return await this.accept(host, requestId, content, data);
    } finally {
      this.submitting.set(agentId, (this.submitting.get(agentId) ?? 1) - 1);
      this.end(agentId);
    }
  }

  private begin(agentId: string) {
    if (!this.activities.has(agentId)) {
      this.activities.set(agentId, {
        text: "",
        tools: new Map(),
        struggling: false,
      });
      this.changed(agentId);
    }
  }

  private end(agentId: string) {
    if (
      this.queues.has(agentId) ||
      this.submitting.get(agentId) ||
      this.asides.has(agentId)
    ) {
      return;
    }
    this.submitting.delete(agentId);
    this.scheduled.delete(agentId);

    if (this.activities.delete(agentId)) {
      this.changed(agentId);
    }
  }

  private async accept(
    host: AxonHost,
    requestId: string,
    content: UserContent,
    data: Record<string, JsonValue>,
  ) {
    const write = await host.conversation.submit(
      {
        type: "write",
        requestId,
        entry: {
          kind: MESSAGE_ENTRY,
          data: { ...data, engine: "axon" },
          model: [{ role: "user", content, timestamp: Date.now() }],
        },
      },
      BACKGROUND_CONTEXT,
    );
    const written = await write.wait(BACKGROUND_CONTEXT);

    if (written.status !== "done") {
      throw new Error(
        "The message could not be saved to the chat, so Axon did not run it",
      );
    }

    const id = submissionOf(requestId);

    if (this.turns.has(id)) {
      return id;
    }

    const settled = await this.settled(host, requestId);
    const turn = turnOf(requestId, content);

    if (!settled && this.asideFits(host.agentId, turn)) {
      this.turns.set(id, this.aside(host, turn));
      return id;
    }

    const steered = settled ? undefined : await this.steer(host, turn);

    if (steered) {
      this.turns.set(id, steered.published);
    } else {
      void this.schedule(id, host, settled ?? { type: "turn", turn });
    }

    return id;
  }

  private async steer(host: AxonHost, turn: Turn) {
    const live = this.live.get(host.agentId);
    const operation = live?.operation;

    if (
      !live?.process ||
      !operation ||
      live.aborted ||
      live.closed ||
      live.owner !== (host.owner === true) ||
      !isTextOnly(turn) ||
      this.scheduled.get(host.agentId) !== 1
    ) {
      return undefined;
    }

    const {
      promise: published,
      resolve,
      reject,
    } = Promise.withResolvers<SettledSubmissionRecord>();
    void published.catch(() => {});

    const sent = live.process
      .request("steer", {
        operation_id: operation,
        text: turn.text,
        key: turn.requestId,
        metadata: { requestId: turn.requestId },
      })
      .then(
        () => true,
        () => false,
      );
    live.steers.push({ turn, sent, resolve, reject });

    return (await sent) ? { published } : undefined;
  }

  wait(submissionId: string, host: AxonHost) {
    const running = this.turns.get(submissionId);

    if (running) {
      void running
        .finally(() => this.turns.delete(submissionId))
        .catch(() => {});

      return running;
    }

    return this.schedule(submissionId, host, () =>
      this.recover(submissionId, host),
    );
  }

  private async settled(
    host: AxonHost,
    requestId: string,
  ): Promise<Recovered | undefined> {
    const published = await findEntry(host.conversation, isReplyTo(requestId));

    if (published) {
      const submission = await host.conversation.submit(
        {
          type: "write",
          requestId: replyRequest(requestId),
          entry: { kind: published.kind },
        },
        BACKGROUND_CONTEXT,
      );

      return {
        type: "settled",
        record: settledOf(
          host,
          published,
          await submission.wait(BACKGROUND_CONTEXT),
        ),
      };
    }

    return undefined;
  }

  private async recover(
    submissionId: string,
    host: AxonHost,
  ): Promise<Recovered> {
    const requestId = requestOf(submissionId);
    const settled = await this.settled(host, requestId);

    if (settled) {
      return settled;
    }

    const input = await findEntry(host.conversation, isTurnInput(requestId));
    const content = input?.model?.[0]?.content;

    if (content === undefined) {
      throw new Error(
        "The message of this Axon turn is missing from the chat, so the turn can't be recovered",
      );
    }

    return { type: "turn", turn: turnOf(requestId, content) };
  }

  async abort(agentId: string) {
    this.epochs.set(agentId, this.epoch(agentId) + 1);

    for (const process of this.asideProcesses.get(agentId) ?? []) {
      process.kill();
    }

    const live = this.live.get(agentId);

    if (!live) {
      return;
    }
    live.aborted = true;

    if (live.process && !live.prompted) {
      live.process.kill();
      return;
    }

    if (live.process && live.operation) {
      await live.process
        .request("abort", { operation_id: live.operation })
        .catch(() => {});
    }
  }

  async close() {
    this.closed = true;

    for (const live of this.live.values()) {
      live.aborted = true;
      live.process?.kill();
    }

    for (const processes of this.asideProcesses.values()) {
      for (const process of processes) {
        process.kill();
      }
    }
  }

  // The turn waits for a tool: a model step or a steer would wait for it too.
  private blocked(agentId: string) {
    const live = this.live.get(agentId);

    return (
      !!live?.process &&
      !!live.operation &&
      !live.aborted &&
      !live.closed &&
      this.scheduled.get(agentId) === 1 &&
      (live.calls.size > 0 || live.running.size > 0)
    );
  }

  // A message waits behind an aside in line, even when the turn is no
  // longer blocked, so it can't overtake that aside's steer. That holds for
  // a message with images too, which waits in line but never reaches an
  // aside.
  private asideFits(agentId: string, turn: Turn) {
    return (
      this.options.asides === true &&
      !this.closed &&
      (this.asides.has(agentId) || (isTextOnly(turn) && this.blocked(agentId)))
    );
  }

  private aside(host: AxonHost, turn: Turn) {
    const agentId = host.agentId;
    const epoch = this.epoch(agentId);
    const previous = this.asides.get(agentId) ?? Promise.resolve();
    const routed = previous.then(() => this.route(host, turn, epoch));
    const settled = routed.then((each) => each.settled);
    // The next message in line goes once this one is handed off, not once
    // the turn it was steered or queued into has ended.
    const tail = routed.catch(() => {});
    this.asides.set(agentId, tail);
    void tail.then(() => {
      if (this.asides.get(agentId) === tail) {
        this.asides.delete(agentId);
        this.end(agentId);
      }
    });

    return settled;
  }

  // Publishes the aside's answer, or hands the message to the turn as a
  // steer, or queues it when the turn has ended. Anything but an answer
  // falls back to the path the message would have taken without asides.
  // A message with images only waits its place in line.
  private async route(
    host: AxonHost,
    turn: Turn,
    epoch: number,
  ): Promise<{ settled: Promise<SettledSubmissionRecord> }> {
    const agentId = host.agentId;
    const answer =
      isTextOnly(turn) && this.blocked(agentId)
        ? await this.runAside(host, turn, epoch).catch(() => undefined)
        : undefined;

    const aborted = epoch !== this.epoch(agentId);

    if (aborted || answer) {
      const published = this.publish(
        host,
        turn,
        aborted || !answer ? stopped() : answer,
      );
      await published;

      return { settled: published };
    }

    const steered = await this.steer(host, turn);

    if (steered) {
      return { settled: steered.published };
    }

    const id = submissionOf(turn.requestId);
    this.turns.delete(id);

    return { settled: this.schedule(id, host, { type: "turn", turn }) };
  }

  // Runs the message in a fresh session of its own, removed afterwards: no
  // guest, no builtins, no chat history, and only the read-only tools of
  // ASIDE_TOOLS. Returns its answer, or undefined when the message belongs
  // to the turn. Past the deadline the process is killed, which fails the
  // aside before it publishes anything, so the message falls back once.
  private async runAside(
    host: AxonHost,
    turn: Turn,
    epoch: number,
  ): Promise<Conversed | undefined> {
    const agentId = host.agentId;
    const toolset = await host.tools?.();
    const offered = (toolset?.declarations ?? []).filter(
      (declaration) =>
        declaration.read_only && ASIDE_TOOLS.has(declaration.name),
    );
    const config = await host.config("aside");
    const prompt = hostPrompt.parse(config["host"]);
    const storage = join(this.storage(agentId), "asides", randomUUID());

    try {
      const axon = await (this.options.start ?? startAxon)({
        bin: this.options.bin,
        storageDir: storage,
        env: await processEnv(storage),
        cwd: storage,
        config: {
          ...config,
          host: {
            ...prompt,
            system: `${prompt.system}\n\n${ASIDE_INSTRUCTIONS}`,
          },
        },
      });
      const processes = this.asideProcesses.get(agentId) ?? new Set();
      processes.add(axon);
      this.asideProcesses.set(agentId, processes);
      const deadline = setTimeout(
        () => axon.kill(),
        this.options.asideDeadlineMs ?? ASIDE_DEADLINE_MS,
      );

      try {
        return epoch === this.epoch(agentId) && !this.closed
          ? await this.ask(axon, turn, offered, toolset)
          : undefined;
      } finally {
        clearTimeout(deadline);
        processes.delete(axon);

        if (!processes.size) {
          this.asideProcesses.delete(agentId);
        }
        await axon.shutdown().catch(() => axon.kill());
      }
    } finally {
      await rm(storage, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async ask(
    axon: AxonProcess,
    turn: Turn,
    offered: Array<AxonToolDeclaration>,
    toolset: AxonToolset | undefined,
  ): Promise<Conversed | undefined> {
    const allowed = new Set(offered.map((declaration) => declaration.name));
    const calls = new Map<string, AbortController>();
    let returned = false;
    const watching = axon.onNotification((notification) => {
      const cancelled = clientToolCancelled.safeParse(notification).data;

      if (cancelled) {
        calls.get(cancelled.id)?.abort();
        return;
      }

      const call = clientToolCall.safeParse(notification).data;

      if (!call) {
        return;
      }

      if (call.name === RETURN_TOOL.name) {
        returned = true;
        void axon
          .request("abort", { operation_id: call.operation_id })
          .catch(() => {});
        return;
      }

      const controller = new AbortController();
      calls.set(call.id, controller);
      const result =
        toolset && allowed.has(call.name)
          ? toolset
              .call(
                call.name,
                call.arguments ?? {},
                controller.signal,
                call.call_id,
              )
              .catch((error: unknown) => failure(errorText(error)))
          : Promise.resolve(failure(`Tool ${call.name} is not available.`));

      void result
        .then((settled) =>
          controller.signal.aborted
            ? undefined
            : axon.request("client_tool_result", {
                operation_id: call.operation_id,
                id: call.id,
                content: settled.content,
                is_error: settled.is_error,
              }),
        )
        .catch(() => {})
        .finally(() => calls.delete(call.id));
    });
    const committed = committedEntry(axon);

    try {
      await axon.request("set_tools", {
        builtins: [],
        tools: [...offered, RETURN_TOOL],
      });
      const reply = promptReply.parse(
        await axon.request("prompt", { text: turn.text, key: turn.requestId }),
      );
      const finished = reply.operation_id
        ? await axon.finished(reply.operation_id)
        : undefined;
      const entry = reply.entry_id ?? committed.current();

      if (returned || finished?.outcome !== "completed" || !entry) {
        return undefined;
      }

      const answer = await segment(axon, entry, finished);

      // No Axon entry IDs: the aside's session is gone, and the bot's
      // session learns of the answer from Pi on its next turn.
      return answer.outcome === "completed" && answer.text.trim()
        ? { ...answer, entryIds: [] }
        : undefined;
    } finally {
      committed.stop();
      watching();

      for (const controller of calls.values()) {
        controller.abort();
      }
    }
  }

  private epoch(agentId: string) {
    return this.epochs.get(agentId) ?? 0;
  }

  private schedule(
    id: string,
    host: AxonHost,
    recovered: Recovered | (() => Promise<Recovered>),
  ) {
    const existing = this.turns.get(id);

    if (existing) {
      return existing;
    }

    const agentId = host.agentId;
    const epoch = this.epoch(agentId);
    const previous = this.queues.get(agentId) ?? Promise.resolve();
    this.scheduled.set(agentId, (this.scheduled.get(agentId) ?? 0) + 1);
    this.begin(agentId);

    const work = previous.then(async (): Promise<Ran> => {
      const next =
        typeof recovered === "function" ? await recovered() : recovered;

      if (next.type === "settled") {
        return { settled: next.record, leftovers: [] };
      }

      return this.run(host, next.turn, epoch !== this.epoch(host.agentId));
    });
    const run = work.then((ran) => ran.settled);

    // Steers left undelivered run before any later queued turn, in the order
    // they were accepted.
    const tail = work
      .then((ran) => this.runLeftovers(host, ran.leftovers, epoch))
      .catch(() => {});
    this.queues.set(agentId, tail);
    void tail.then(() => {
      this.scheduled.set(agentId, (this.scheduled.get(agentId) ?? 1) - 1);

      if (this.queues.get(agentId) === tail) {
        this.queues.delete(agentId);
        this.end(agentId);
      }
    });
    this.turns.set(id, run);

    return run;
  }

  private async runLeftovers(
    host: AxonHost,
    leftovers: Array<Steer>,
    epoch: number,
  ) {
    const pending = [...leftovers];

    for (let steer = pending.shift(); steer; steer = pending.shift()) {
      const work = this.run(
        host,
        steer.turn,
        epoch !== this.epoch(host.agentId),
      );
      steer.resolve(work.then((ran) => ran.settled));
      const ran = await work.catch(() => undefined);
      pending.push(...(ran?.leftovers ?? []));
    }
  }

  private async run(
    host: AxonHost,
    turn: Turn,
    aborted: boolean,
  ): Promise<Ran> {
    if (this.closed) {
      throw new Error("Runtime is closed");
    }

    const live: Live = {
      aborted,
      owner: host.owner === true,
      steers: [],
      delivered: new Map(),
      calls: new Map(),
      running: new Set(),
    };
    this.live.set(host.agentId, live);
    this.reset(host.agentId, true);

    let result: Conversed;

    try {
      result = live.aborted ? stopped() : await this.converse(host, turn, live);
    } catch (error) {
      for (const steer of live.steers) {
        steer.reject(error);
      }

      throw error;
    } finally {
      live.closed = true;

      if (this.live.get(host.agentId) === live) {
        this.live.delete(host.agentId);
      }
    }

    // Each reply is published and settled on its own: one failed write
    // must not fail a reply that is already saved, nor the steers after it.
    const settled = this.publish(host, turn, result);
    await settled.catch(() => {});
    const leftovers: Array<Steer> = [];

    for (const steer of live.steers) {
      if (!(await steer.sent)) {
        continue;
      }
      const delivered = result.steered?.get(steer);

      if (!delivered && result.outcome === "completed") {
        leftovers.push(steer);
        continue;
      }

      const published = this.publish(
        host,
        steer.turn,
        delivered ?? {
          ...stopped(),
          outcome: result.outcome,
          error: result.error,
        },
      );
      await published.then(
        (record) => steer.resolve(record),
        (error: unknown) => steer.reject(error),
      );
    }

    return { settled, leftovers };
  }

  private reset(agentId: string, text: boolean) {
    const activity = this.activities.get(agentId);

    if (!activity) {
      return;
    }

    if (text) {
      activity.text = "";
    }
    activity.tools.clear();
    activity.struggling = false;
    this.changed(agentId);
  }

  private observe(live: Live, agentId: string, notification: unknown) {
    const activity = this.activities.get(agentId);
    const event = rootEvent.safeParse(notification).data;

    if (event?.kind === "tool_start" || event?.kind === "tool_end") {
      const callId = toolData.safeParse(event.data).data?.call?.call_id;

      if (callId !== undefined && event.kind === "tool_start") {
        live.running.add(callId);
      } else if (callId !== undefined) {
        live.running.delete(callId);
      }
    }

    if (!activity || !event) {
      return;
    }

    if (event.kind === "delta") {
      const delta = deltaData.safeParse(event.data).data;

      if (delta?.kind !== "text") {
        return;
      }
      activity.text += delta.text;
      activity.struggling = false;
    } else if (event.kind === "assistant" || event.kind === "retry") {
      activity.text = "";
    } else if (event.kind === "tool_start" || event.kind === "tool_end") {
      const tool = toolData.safeParse(event.data).data;

      if (!tool?.call) {
        return;
      }

      if (event.kind === "tool_start") {
        activity.tools.set(tool.call.call_id, {
          name: tool.call.name,
          args: tool.call.args,
        });
        activity.struggling = false;
      } else {
        activity.tools.delete(tool.call.call_id);
        activity.struggling ||= tool.message?.is_error === true;
      }
    } else if (event.kind === "delivered") {
      const delivered = deliveredData.safeParse(event.data).data;

      if (delivered?.entry_id && delivered.metadata) {
        live.delivered.set(delivered.metadata.requestId, delivered.entry_id);
      }

      return;
    } else {
      return;
    }

    this.changed(agentId);
  }

  private callClientTool(
    axon: AxonProcess,
    live: Live,
    agentId: string,
    toolset: AxonToolset | undefined,
    notification: unknown,
  ) {
    const cancelled = clientToolCancelled.safeParse(notification).data;

    if (cancelled) {
      const call = live.calls.get(cancelled.id);

      if (!call) {
        return;
      }

      // The call is over for the turn even if the tool ignores the abort,
      // so the turn no longer counts as waiting for it.
      live.calls.delete(cancelled.id);
      live.running.delete(call.callId);

      if (this.activities.get(agentId)?.tools.delete(call.callId)) {
        this.changed(agentId);
      }
      call.controller.abort();
      return;
    }

    const call = clientToolCall.safeParse(notification).data;

    if (!call || !toolset) {
      return;
    }

    const controller = new AbortController();
    live.calls.set(call.id, { controller, callId: call.call_id });
    const activity = this.activities.get(agentId);
    activity?.tools.set(call.call_id, {
      name: call.name,
      args: call.arguments,
    });
    this.changed(agentId);

    void toolset
      .call(call.name, call.arguments ?? {}, controller.signal, call.call_id)
      .catch((error: unknown) => ({
        content: [{ type: "text" as const, text: errorText(error) }],
        is_error: true,
      }))
      .then((result) =>
        controller.signal.aborted
          ? undefined
          : axon.request("client_tool_result", {
              operation_id: call.operation_id,
              id: call.id,
              content: result.content,
              is_error: result.is_error,
            }),
      )
      .catch(() => {})
      .finally(() => {
        live.calls.delete(call.id);
      });
  }

  private storage(agentId: string) {
    return join(this.dataDir, "axon", agentId);
  }

  private async open(
    host: AxonHost,
    resume: string | undefined,
    guest: AxonGuestGrant | undefined,
  ) {
    const storage = this.storage(host.agentId);
    const env = await processEnv(storage);
    const config = {
      ...(await host.config()),
      ...(guest && { guest: { command: guest.command } }),
    };
    const start = this.options.start ?? startAxon;

    try {
      const axon = await start({
        bin: this.options.bin,
        storageDir: storage,
        ...(resume !== undefined && { resume }),
        env,
        cwd: storage,
        config,
      });

      if (resume !== undefined && axon.sessionId !== resume) {
        axon.kill();
        throw new Error(`Axon opened session ${axon.sessionId}`);
      }

      return axon;
    } catch (error) {
      if (resume === undefined) {
        throw error;
      }

      throw new Error(
        `Axon could not resume this bot's saved session ${resume}: ${errorText(error)}. The turn was not run, and no new session was started.`,
        { cause: error },
      );
    }
  }

  private async converse(
    host: AxonHost,
    turn: Turn,
    live: Live,
  ): Promise<Conversed> {
    const key = axonSessionKey(host.agentId);
    const stored = await this.options.settings.get(key);
    const saved = savedSession.safeParse(stored);

    if (!saved.success && stored !== undefined) {
      throw new Error(
        `The saved Axon session of this bot is unreadable (settings key ${key}). The turn was not run.`,
      );
    }

    const session =
      saved.data &&
      (await hasSessionLog(this.storage(host.agentId), saved.data.sessionId))
        ? saved.data
        : undefined;
    const guest = await this.options.guest?.(host.agentId);

    try {
      const axon = await this.open(host, session?.sessionId, guest);
      live.process = axon;

      try {
        return await this.drive(axon, host, turn, live, session, guest);
      } catch (error) {
        if (live.aborted && !live.prompted) {
          return stopped();
        }

        throw error;
      } finally {
        live.process = undefined;
        live.closed = true;

        for (const call of live.calls.values()) {
          call.controller.abort();
        }
        this.reset(host.agentId, false);
        await axon.shutdown().catch(() => axon.kill());
      }
    } finally {
      guest?.revoke();
    }
  }

  private async drive(
    axon: AxonProcess,
    host: AxonHost,
    turn: Turn,
    live: Live,
    session: z.infer<typeof savedSession> | undefined,
    guest: AxonGuestGrant | undefined,
  ): Promise<Conversed> {
    const sync = await this.syncHistory(axon, host, turn, session);

    const toolset = await host.tools?.();
    const watching = axon.onNotification((notification) => {
      this.observe(live, host.agentId, notification);
      this.callClientTool(axon, live, host.agentId, toolset, notification);
    });

    try {
      await axon.request("set_tools", {
        builtins: guest ? GUEST_BUILTINS : [],
        tools: toolset?.declarations ?? [],
      });

      await this.options.settings.set(axonSessionKey(host.agentId), {
        sessionId: axon.sessionId,
        syncedThrough: sync.through ?? null,
      });

      return live.aborted ? stopped() : await this.prompt(axon, turn, live);
    } finally {
      watching();
    }
  }

  // Copies the Pi entries Axon has not seen into its session. The copy is
  // keyed by the Pi entry it reaches, and a resumed session records that key
  // before sending it, so a crash before the cursor is saved repeats that
  // copy under the same key, which Axon answers as a duplicate.
  private async syncHistory(
    axon: AxonProcess,
    host: AxonHost,
    turn: Turn,
    session: z.infer<typeof savedSession> | undefined,
  ) {
    const entries = await piContext(host.conversation);
    let after = session?.syncedThrough ?? undefined;
    const base = { requestId: turn.requestId, resumed: session !== undefined };
    const current: CurrentTurn = {
      ...base,
      inAxon: await inputsInAxon(
        axon,
        unconfirmedAxonInputs(entries, { after }, base),
      ),
    };
    const append = (text: string, through: number) =>
      axon.request("append_entry", {
        kind: HISTORY_KIND,
        text,
        data: { through },
        key: `pi-sync:${through}`,
      });

    if (
      session?.syncing !== undefined &&
      (after === undefined || session.syncing > after)
    ) {
      const retry = renderHistory(
        entries,
        { after, upTo: session.syncing },
        current,
      );

      if (retry.text) {
        await append(retry.text, session.syncing);
      }
      after = session.syncing;
    }

    const sync = renderHistory(entries, { after }, current);

    if (sync.text && sync.through !== undefined) {
      if (session) {
        await this.options.settings.set(axonSessionKey(host.agentId), {
          sessionId: session.sessionId,
          syncedThrough: after ?? null,
          syncing: sync.through,
        });
      }
      await append(sync.text, sync.through);
    }

    return sync;
  }

  private async prompt(
    axon: AxonProcess,
    turn: Turn,
    live: Live,
  ): Promise<Conversed> {
    live.prompted = true;
    const committed = committedEntry(axon);

    try {
      const reply = promptReply.parse(
        await axon.request("prompt", {
          text: turn.text,
          ...(turn.images.length && { images: turn.images }),
          key: turn.requestId,
        }),
      );

      let operation = reply.operation_id;

      if (reply.duplicate && axon.state["interrupted"] === true) {
        operation = operationReply.parse(
          await axon.request("continue", {}),
        ).operation_id;
      }
      live.operation = operation;

      if (live.aborted && operation) {
        await axon
          .request("abort", { operation_id: operation })
          .catch(() => {});
      }

      const finished = operation ? await axon.finished(operation) : undefined;
      live.closed = true;
      const userEntry = reply.entry_id ?? committed.current();

      if (!userEntry) {
        return {
          outcome: finished?.outcome === "aborted" ? "aborted" : "failed",
          error: finished
            ? errorText(finished.error)
            : "Axon did not save the message",
          text: "",
          tools: [],
          entryIds: [],
        };
      }

      const steered = new Map<Steer, Conversed>();

      for (const steer of live.steers) {
        const entryId = live.delivered.get(steer.turn.requestId);

        if ((await steer.sent) && entryId) {
          const own = await segment(axon, entryId, finished);
          steered.set(steer, { ...own, entryIds: [entryId, ...own.entryIds] });
        }
      }

      return { ...(await segment(axon, userEntry, finished)), steered };
    } finally {
      committed.stop();
    }
  }

  private async publish(host: AxonHost, turn: Turn, result: Conversed) {
    const completed = result.outcome === "completed";

    const entry = {
      kind: AXON_REPLY_ENTRY,
      data: {
        text: completed ? result.text : "",
        requestId: turn.requestId,
        outcome: result.outcome,
        tools: result.tools.map(({ name, isError }) => ({ name, isError })),
        axonEntryIds: result.entryIds,
        timestamp: Date.now(),
        ...(result.error !== undefined && { error: result.error }),
      },
      model: [replyMessage(host, result.outcome, result.text, result.tools)],
    };

    const submission = await host.conversation.submit(
      { type: "write", requestId: replyRequest(turn.requestId), entry },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);

    if (completed) {
      return settled;
    }

    return {
      id: settled.id,
      conversationId: host.conversation.id,
      type: "write" as const,
      status: "unanswered" as const,
      reason: result.outcome,
      detail:
        result.error ??
        (result.outcome === "aborted"
          ? "The turn was stopped"
          : "Axon could not finish this turn"),
    };
  }
}
