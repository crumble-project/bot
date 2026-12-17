import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  Cursor,
  EntryRecord,
  SettledWrite,
  SubmissionId,
} from "../chat-log/records";
import { Predicate } from "effect";
import { z } from "zod";
import type { ChatEntries } from "../chat-log/chat-entries";
import { entryIdOf } from "../shared/entry-ids";
import { errorText } from "../shared/errors";
import {
  AXON_REPLY_ENTRY,
  axonReplyData,
  contentText,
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
import type { CurrentTurn, ChatContextEntry } from "./history-sync";
import { startAxon } from "./rpc";
import { recordUsage } from "./usage-ledger";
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

// How a turn ended: its reply was published, or it was stopped or failed.
export type SettledTurn =
  | SettledWrite
  | {
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly type: "write";
      readonly status: "unanswered";
      readonly reason: string;
      readonly detail: string;
    };

export type AxonOptions = {
  bin: string;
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

// Without a binary no bot can run; with one, every bot with a Soma model runs
// on Axon.
export function axonFromEnv(env: Record<string, string | undefined>) {
  const bin = env[AXON_BIN_ENV]?.trim();

  return bin ? { bin, asides: true } : undefined;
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
  | { type: "settled"; record: SettledTurn };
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
  ticket: number;
  sent: Promise<boolean>;
  resolve(record: SettledTurn | Promise<SettledTurn>): void;
  reject(error: unknown): void;
};

type Ran = {
  settled: Promise<SettledTurn> | SettledTurn;
  leftovers: Array<Steer>;
};

// A submission admitted to the engine. Its ticket is taken before the
// submission's first await, so a stop requested any time after that covers
// it.
export type AxonAdmission = {
  readonly agentId: string;
  readonly ticket: number;
  released: boolean;
};

type Live = {
  // The request that started the turn.
  turn: Turn;
  aborted: boolean;
  ticket: number;
  owner: boolean;
  prompted?: boolean;
  process?: AxonProcess | undefined;
  operation?: string | undefined;
  closed?: boolean;
  // The saved session of the turn's process, once saved, and its last write.
  saved?: SavedSession;
  saving?: Promise<void>;
  steers: Array<Steer>;
  delivered: Map<string, string>;
  calls: Map<string, { controller: AbortController; callId: string }>;
  // Tools of the turn between tool_start and tool_end, builtins included.
  running: Set<string>;
};

const RETURN_TOOL: AxonToolDeclaration = {
  name: "return_to_main",
  description:
    "Pass the owner's message to your work in progress instead of answering it here. Call it first, alone and without a reply, unless the message is clearly a standalone question unrelated to the work in progress.",
  parameters: { type: "object", properties: {} },
  read_only: true,
};

const ASIDE_INSTRUCTIONS = [
  "The owner sent this message while you are still working on an earlier request. Below, inside <aside_background>, are that request and the last chat messages before it. They are background for one decision only: whether this message belongs to the work in progress. Do not answer or act on them. You do not see the work in progress itself.",
  `Call ${RETURN_TOOL.name} unless the message is clearly a standalone question, unrelated to the request in progress, that you can answer by yourself from what you know or with the reading tools you have. Call it when the message corrects, changes, stops, continues, or adds to the request in progress, even as an afterthought; when it asks you to do or change anything; when it refers to the request or earlier messages; and whenever you are unsure. A message you pass on still reaches the work; a correction you answer here never does.`,
  "Do not mention this split or the work in progress in your answer.",
].join("\n\n");

// The aside's background: the running request cut to ASIDE_REQUEST_CHARS,
// and the last ASIDE_EARLIER_MESSAGES owner and bot chat messages before it,
// each cut to ASIDE_MESSAGE_CHARS.
const ASIDE_REQUEST_CHARS = 2000;
const ASIDE_EARLIER_MESSAGES = 4;
const ASIDE_MESSAGE_CHARS = 500;

const hostPrompt = z.looseObject({ system: z.string() });

const failure = (text: string) => ({
  content: [{ type: "text", text }] satisfies AxonToolContent,
  is_error: true,
});

const dispatchMarker = z.object({
  requestId: z.string(),
  sessionId: z.string(),
});
type DispatchMarker = z.infer<typeof dispatchMarker>;

const savedSession = z.object({
  sessionId: z.string(),
  syncedThrough: z.number().nullable(),
  // A history copy up to this chat entry was sent under the key
  // pi-sync:<syncing> and may not have reached Axon.
  syncing: z.number().optional(),
  // The turns sent to Axon whose replies are not published yet, each
  // recorded with its session before it was sent. Such a turn runs again only
  // in that session while its log exists; anywhere else it may repeat work.
  // A bare request ID is the earlier form, sent to `sessionId`.
  dispatched: z.array(z.union([z.string(), dispatchMarker])).optional(),
});
// What a turn saves of its session before it prompts.
type SavedSession = {
  sessionId: string;
  syncedThrough: number | null;
  dispatched?: Array<DispatchMarker>;
};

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

const cut = (text: string, chars: number) =>
  text.length > chars ? `${text.slice(0, chars)} [cut]` : text;

// An owner message or a bot reply as one line of the aside's background.
// A reply gives only its text, never the tools its turn ran.
function chatLine(entry: EntryRecord) {
  if (entry.kind === AXON_REPLY_ENTRY) {
    const reply = axonReplyText(entry);

    return reply && `Bot: ${cut(reply.text.trim(), ASIDE_MESSAGE_CHARS)}`;
  }

  const origin = Predicate.hasProperty(entry.data, "origin")
    ? entry.data.origin
    : undefined;
  const owner =
    origin === undefined ||
    (Predicate.hasProperty(origin, "kind") && origin.kind === "owner");
  const text =
    Predicate.hasProperty(entry.data, "text") &&
    Predicate.isString(entry.data.text)
      ? entry.data.text
      : contentText(entry.model?.[0]?.content);

  return entry.kind === MESSAGE_ENTRY && owner && text.trim()
    ? `Owner: ${cut(text.trim(), ASIDE_MESSAGE_CHARS)}`
    : undefined;
}

// The running request and the chat messages just before it, oldest first,
// for the aside to tell a standalone question from a follow-up to the work.
async function asideBackground(conversation: ChatEntries, running: Turn) {
  const isRunning = isTurnInput(running.requestId);
  const earlier: Array<string> = [];
  let reached = false;
  let cursor: Cursor | undefined;
  let seen = 0;

  do {
    const page = await conversation.entries(
      { order: "descending" },
      200,
      cursor,
      BACKGROUND_CONTEXT,
    );

    for (const entry of page.items) {
      const line = reached ? chatLine(entry) : undefined;
      reached ||= isRunning(entry);

      if (line) {
        earlier.unshift(line);
      }
    }
    seen += page.items.length;
    cursor = page.next;
  } while (
    cursor &&
    seen < SCAN_LIMIT &&
    earlier.length < ASIDE_EARLIER_MESSAGES
  );

  const request = running.text.trim() || "[No text.]";

  return [
    "<aside_background>",
    "The request in progress:",
    cut(request, ASIDE_REQUEST_CHARS),
    ...(earlier.length
      ? [
          "",
          "The last chat messages before it, oldest first:",
          ...earlier.slice(-ASIDE_EARLIER_MESSAGES),
        ]
      : []),
    "</aside_background>",
  ].join("\n");
}

// Keeps the markers of turns that can still be recovered: their message is in
// the chat and their reply is not. A reply is newer than its message, so
// reading newest first settles a marker at whichever of the two comes first.
async function unpublished(
  conversation: ChatEntries,
  markers: Array<DispatchMarker>,
) {
  const open = new Set(markers.map((marker) => marker.requestId));
  const kept = new Set<string>();
  let cursor: Cursor | undefined;
  let seen = 0;

  while (open.size > 0) {
    const page = await conversation.entries(
      { order: "descending" },
      200,
      cursor,
      BACKGROUND_CONTEXT,
    );

    for (const entry of page.items) {
      const requestId = requestIdOf(entry);

      if (typeof requestId !== "string" || !open.has(requestId)) {
        continue;
      }

      if (isReplyTo(requestId)(entry)) {
        open.delete(requestId);
      } else if (isTurnInput(requestId)(entry)) {
        open.delete(requestId);
        kept.add(requestId);
      }
    }
    seen += page.items.length;
    cursor = page.next;

    if (!cursor || seen >= SCAN_LIMIT) {
      break;
    }
  }

  return markers.filter((marker) => kept.has(marker.requestId));
}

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

// The chat context after the synced entry, or all of it. Only the entries
// after `after` are synced, and a reply that says Axon holds a turn is written
// after that turn's input, so the tail decides the same as the whole.
async function chatContext(
  conversation: ChatEntries,
  after: number | undefined,
): Promise<Array<ChatContextEntry>> {
  const view =
    (after !== undefined &&
      (await conversation.contextAfter(
        entryIdOf(after),
        BACKGROUND_CONTEXT,
      ))) ||
    (await conversation.context(BACKGROUND_CONTEXT));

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

function settledOf(
  host: AxonHost,
  entry: EntryRecord,
  submission: SettledWrite,
): SettledTurn {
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
// the chat after a history copy reach Axon after it, so the scan stops at a
// copy older than every candidate.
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
  private readonly turns = new Map<string, Promise<SettledTurn>>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly live = new Map<string, Live>();
  // Per bot, the last ticket issued to work, and the last ticket a stop
  // covers: work whose ticket a stop covers publishes nothing but a stop.
  private readonly tickets = new Map<string, number>();
  private readonly stoppedThrough = new Map<string, number>();
  // Submissions between their first write and the path they take, by
  // submission ID: a second submit of the same request joins the first.
  private readonly accepting = new Map<string, Promise<string>>();
  private readonly idlers = new Map<string, Array<() => void>>();
  private readonly scheduled = new Map<string, number>();
  private readonly submitting = new Map<string, number>();
  private readonly activities = new Map<string, Activity>();
  private readonly listeners = new Map<string, Set<() => void>>();
  // Per bot, the last aside in line: asides run one at a time, in the
  // order their messages arrived, so steers keep that order too.
  private readonly asides = new Map<string, Promise<unknown>>();
  private readonly asideProcesses = new Map<string, Map<AxonProcess, number>>();
  private closed = false;

  constructor(
    private readonly dataDir: string,
    private readonly options: AxonOptions,
  ) {}

  busy(agentId: string) {
    return (
      this.live.has(agentId) ||
      this.queues.has(agentId) ||
      this.asides.has(agentId) ||
      !!this.submitting.get(agentId)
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

  // Call before anything a submission awaits, and release the admission
  // when the submission never reaches submit.
  admit(agentId: string): AxonAdmission {
    this.submitting.set(agentId, (this.submitting.get(agentId) ?? 0) + 1);
    this.begin(agentId);

    return { agentId, ticket: this.ticket(agentId), released: false };
  }

  release(admission: AxonAdmission) {
    if (admission.released) {
      return;
    }
    admission.released = true;
    const { agentId } = admission;
    this.submitting.set(agentId, (this.submitting.get(agentId) ?? 1) - 1);
    this.end(agentId);
  }

  // The ticket a stop requested now covers: all work admitted so far.
  stopPoint(agentId: string) {
    return this.tickets.get(agentId) ?? 0;
  }

  async submit(
    host: AxonHost,
    requestId: string,
    content: UserContent,
    data: Record<string, JsonValue>,
    admission: AxonAdmission = this.admit(host.agentId),
  ) {
    const id = submissionOf(requestId);

    try {
      const pending = this.accepting.get(id);

      if (pending) {
        return await pending;
      }

      const accepting = this.accept(
        host,
        requestId,
        content,
        data,
        admission.ticket,
      );
      this.accepting.set(id, accepting);

      try {
        return await accepting;
      } finally {
        if (this.accepting.get(id) === accepting) {
          this.accepting.delete(id);
        }
      }
    } finally {
      this.release(admission);
    }
  }

  private ticket(agentId: string) {
    const ticket = this.stopPoint(agentId) + 1;
    this.tickets.set(agentId, ticket);

    return ticket;
  }

  private stopped(agentId: string, ticket: number) {
    return ticket <= (this.stoppedThrough.get(agentId) ?? 0);
  }

  private idle(agentId: string) {
    return (
      !this.queues.has(agentId) &&
      !this.submitting.get(agentId) &&
      !this.asides.has(agentId)
    );
  }

  // Resolves once the bot has no work left: no submission, turn, or aside.
  private settle(agentId: string) {
    if (this.idle(agentId)) {
      return Promise.resolve();
    }

    const { promise, resolve } = Promise.withResolvers<void>();
    this.idlers.set(agentId, [...(this.idlers.get(agentId) ?? []), resolve]);

    return promise;
  }

  // Stops all of the bot's work and waits until none is left, so nothing
  // writes to its chat or storage afterwards.
  async stop(agentId: string) {
    await this.abort(agentId);
    await this.settle(agentId);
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

    const idlers = this.idlers.get(agentId);

    if (idlers) {
      this.idlers.delete(agentId);
      idlers.forEach((resolve) => resolve());
    }
  }

  private async accept(
    host: AxonHost,
    requestId: string,
    content: UserContent,
    data: Record<string, JsonValue>,
    ticket: number,
  ) {
    if (this.closed) {
      throw new Error("Runtime is closed");
    }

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
    await write.wait(BACKGROUND_CONTEXT);

    const id = submissionOf(requestId);

    if (this.turns.has(id)) {
      return id;
    }

    const settled = await this.settled(host, requestId);
    const turn = turnOf(requestId, content);

    // A stopped submission takes the queue, where its turn publishes only
    // the stop.
    const open = !settled && !this.stopped(host.agentId, ticket);

    if (open && this.asideFits(host.agentId, turn)) {
      this.turns.set(id, this.aside(host, turn, ticket));
      return id;
    }

    const steered = open ? await this.steer(host, turn, ticket) : undefined;

    if (steered) {
      this.turns.set(id, steered.published);
    } else {
      void this.schedule(id, host, settled ?? { type: "turn", turn }, ticket);
    }

    return id;
  }

  private async steer(host: AxonHost, turn: Turn, ticket: number) {
    const live = this.live.get(host.agentId);
    const operation = live?.operation;

    if (
      this.stopped(host.agentId, ticket) ||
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
    } = Promise.withResolvers<SettledTurn>();
    void published.catch(() => {});

    const axon = live.process;
    const sent = this.dispatch(host.agentId, live, turn.requestId)
      .then(() =>
        axon.request("steer", {
          operation_id: operation,
          text: turn.text,
          key: turn.requestId,
          metadata: { requestId: turn.requestId },
        }),
      )
      .then(
        () => true,
        () => false,
      );
    live.steers.push({ turn, ticket, sent, resolve, reject });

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

  // Stops the work admitted up to `through`, by default all of it. Work
  // admitted later runs.
  async abort(agentId: string, through = this.stopPoint(agentId)) {
    if (through > (this.stoppedThrough.get(agentId) ?? 0)) {
      this.stoppedThrough.set(agentId, through);
    }

    for (const [process, ticket] of this.asideProcesses.get(agentId) ?? []) {
      if (this.stopped(agentId, ticket)) {
        process.kill();
      }
    }

    const live = this.live.get(agentId);

    if (!live || !this.stopped(agentId, live.ticket)) {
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
      for (const process of processes.keys()) {
        process.kill();
      }
    }

    // Writes under way finish before the caller closes the chats. Work that
    // starts from now on fails before it writes, and a submission still
    // preparing its turn is not waited for.
    await Promise.allSettled([
      ...this.accepting.values(),
      ...this.queues.values(),
      ...this.asides.values(),
    ]);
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

  private aside(host: AxonHost, turn: Turn, ticket: number) {
    const agentId = host.agentId;
    const previous = this.asides.get(agentId) ?? Promise.resolve();
    const routed = previous.then(() => this.route(host, turn, ticket));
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
    ticket: number,
  ): Promise<{ settled: Promise<SettledTurn> }> {
    const agentId = host.agentId;
    const answer =
      isTextOnly(turn) &&
      this.blocked(agentId) &&
      !this.stopped(agentId, ticket)
        ? await this.runAside(host, turn, ticket).catch(() => undefined)
        : undefined;

    const aborted = this.stopped(agentId, ticket);

    if (aborted || answer) {
      const published = this.publish(
        host,
        turn,
        aborted || !answer ? stopped() : answer,
      );
      await published;

      return { settled: published };
    }

    const steered = await this.steer(host, turn, ticket);

    if (steered) {
      return { settled: steered.published };
    }

    const id = submissionOf(turn.requestId);
    this.turns.delete(id);

    return {
      settled: this.schedule(id, host, { type: "turn", turn }, ticket),
    };
  }

  // Runs the message in a fresh session of its own, removed afterwards: no
  // guest, no builtins, no chat history beyond the bounded background of
  // asideBackground, and only the read-only tools of ASIDE_TOOLS. Returns
  // its answer, or undefined when the message belongs to the turn. Past the deadline the process is killed, which fails the
  // aside before it publishes anything, so the message falls back once.
  private async runAside(
    host: AxonHost,
    turn: Turn,
    ticket: number,
  ): Promise<Conversed | undefined> {
    const agentId = host.agentId;
    const toolset = await host.tools?.();
    const offered = (toolset?.declarations ?? []).filter(
      (declaration) =>
        declaration.read_only && ASIDE_TOOLS.has(declaration.name),
    );
    const running = this.live.get(agentId)?.turn;
    const background = running
      ? `\n\n${await asideBackground(host.conversation, running)}`
      : "";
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
            system: `${prompt.system}\n\n${ASIDE_INSTRUCTIONS}${background}`,
          },
        },
      });
      const processes =
        this.asideProcesses.get(agentId) ?? new Map<AxonProcess, number>();
      processes.set(axon, ticket);
      this.asideProcesses.set(agentId, processes);
      const deadline = setTimeout(
        () => axon.kill(),
        this.options.asideDeadlineMs ?? ASIDE_DEADLINE_MS,
      );

      // An aside stopped before it asks used nothing to record.
      const asking = !this.stopped(agentId, ticket) && !this.closed;

      try {
        return asking
          ? await this.ask(axon, turn, offered, toolset)
          : undefined;
      } finally {
        clearTimeout(deadline);
        processes.delete(axon);

        if (!processes.size) {
          this.asideProcesses.delete(agentId);
        }
        if (asking) {
          await recordUsage(this.storage(agentId), axon, host.model, "aside");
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
      // session learns of the answer from the chat on its next turn.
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

  private schedule(
    id: string,
    host: AxonHost,
    recovered: Recovered | (() => Promise<Recovered>),
    ticket = this.ticket(host.agentId),
  ) {
    const existing = this.turns.get(id);

    if (existing) {
      return existing;
    }

    const agentId = host.agentId;
    const previous = this.queues.get(agentId) ?? Promise.resolve();
    this.scheduled.set(agentId, (this.scheduled.get(agentId) ?? 0) + 1);
    this.begin(agentId);

    const work = previous.then(async (): Promise<Ran> => {
      const next =
        typeof recovered === "function" ? await recovered() : recovered;

      if (next.type === "settled") {
        return { settled: next.record, leftovers: [] };
      }

      return this.run(host, next.turn, ticket);
    });
    const run = work.then((ran) => ran.settled);
    // Its waiters see a failure; a turn nobody waits for has no one to tell.
    void run.catch(() => {});

    // Steers left undelivered run before any later queued turn, in the order
    // they were accepted.
    const tail = work
      .then((ran) => this.runLeftovers(host, ran.leftovers))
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

  private async runLeftovers(host: AxonHost, leftovers: Array<Steer>) {
    const pending = [...leftovers];

    for (let steer = pending.shift(); steer; steer = pending.shift()) {
      const work = this.run(host, steer.turn, steer.ticket);
      steer.resolve(work.then((ran) => ran.settled));
      const ran = await work.catch(() => undefined);
      pending.push(...(ran?.leftovers ?? []));
    }
  }

  private async run(host: AxonHost, turn: Turn, ticket: number): Promise<Ran> {
    if (this.closed) {
      throw new Error("Runtime is closed");
    }

    const live: Live = {
      turn,
      aborted: this.stopped(host.agentId, ticket),
      ticket,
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

      // A shutdown is not a stop: the turn publishes nothing, so it
      // recovers after the restart.
      if (this.closed) {
        throw new Error("Runtime is closed");
      }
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

    // Every turn carries the markers it did not publish forward, so a later
    // turn or a new session never erases them. Metadata saved before markers
    // existed has none: a turn sent then is resumed only through its log.
    const markers = saved.data
      ? await unpublished(
          host.conversation,
          (saved.data.dispatched ?? []).map((marker) =>
            typeof marker === "string"
              ? { requestId: marker, sessionId: saved.data.sessionId }
              : marker,
          ),
        )
      : [];
    const session =
      saved.data &&
      (await hasSessionLog(this.storage(host.agentId), saved.data.sessionId))
        ? { ...saved.data, dispatched: markers }
        : undefined;

    // A turn already sent to a session runs again only in that session, which
    // answers it from its log. Anywhere else it would repeat its actions.
    const sent = markers.find((marker) => marker.requestId === turn.requestId);

    if (sent && sent.sessionId !== session?.sessionId) {
      throw new Error(
        `This turn was sent to this bot's Axon session ${sent.sessionId}, whose log is missing or no longer current, so it may already have run. The turn was not run again, so none of its actions repeat.`,
      );
    }
    const guest = await this.options.guest?.(host.agentId);

    try {
      const axon = await this.open(host, session?.sessionId, guest);
      live.process = axon;

      try {
        return await this.drive(
          axon,
          host,
          turn,
          live,
          session,
          markers,
          guest,
        );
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
        await recordUsage(
          this.storage(host.agentId),
          axon,
          host.model,
          "session",
        );
        await axon.shutdown().catch(() => axon.kill());
      }
    } finally {
      guest?.revoke();
    }
  }

  // Records in the saved session that the turn is about to reach Axon,
  // before it does. Writes keep their order, and so do the sends after them.
  private dispatch(agentId: string, live: Live, requestId: string) {
    const saved = live.saved;

    if (!saved) {
      return Promise.reject(new Error("The Axon session is not saved"));
    }

    saved.dispatched = [
      ...(saved.dispatched ?? []).filter(
        (marker) => marker.requestId !== requestId,
      ),
      { requestId, sessionId: saved.sessionId },
    ];
    const record = { ...saved };
    const saving = (live.saving ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.options.settings.set(axonSessionKey(agentId), record));
    live.saving = saving;

    return saving;
  }

  private async drive(
    axon: AxonProcess,
    host: AxonHost,
    turn: Turn,
    live: Live,
    session: SavedSession | undefined,
    markers: Array<DispatchMarker>,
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

      live.saved = {
        sessionId: axon.sessionId,
        syncedThrough: sync.through ?? null,
        ...(markers.length > 0 && { dispatched: markers }),
      };

      if (live.aborted) {
        await this.options.settings.set(
          axonSessionKey(host.agentId),
          live.saved,
        );

        return stopped();
      }

      await this.dispatch(host.agentId, live, turn.requestId);

      return await this.prompt(axon, turn, live);
    } finally {
      watching();
    }
  }

  // Copies the chat entries Axon has not seen into its session. The copy is
  // keyed by the chat entry it reaches, and a resumed session records that key
  // before sending it, so a crash before the cursor is saved repeats that
  // copy under the same key, which Axon answers as a duplicate.
  private async syncHistory(
    axon: AxonProcess,
    host: AxonHost,
    turn: Turn,
    session: (SavedSession & { syncing?: number }) | undefined,
  ) {
    let after = session?.syncedThrough ?? undefined;
    const entries = await chatContext(host.conversation, after);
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
          ...(session.dispatched && { dispatched: session.dispatched }),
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

  private async publish(
    host: AxonHost,
    turn: Turn,
    result: Conversed,
  ): Promise<SettledTurn> {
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
