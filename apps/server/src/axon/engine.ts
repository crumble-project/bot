import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
  Conversation,
  EntryRecord,
  SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import { Predicate } from "effect";
import { z } from "zod";
import { errorText } from "../shared/errors";
import {
  AXON_REPLY_ENTRY,
  axonReplyData,
  MESSAGE_ENTRY,
} from "../transcript/entries";
import { axonReplyText } from "../transcript/transcript";
import { HISTORY_KIND, renderHistory } from "./history-sync";
import type { PiContextEntry } from "./history-sync";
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

export type AxonOptions = {
  bin: string;
  agents: ReadonlySet<string>;
  settings: AxonSettings;
  guest?: (agentId: string) => Promise<AxonGuestGrant | undefined>;
  scriptedModel?: (agentId: string) => JsonValue | undefined;
  start?: typeof startAxon;
};

export const AXON_BIN_ENV = "CRUMBLE_AXON_BIN";
export const AXON_AGENTS_ENV = "CRUMBLE_AXON_AGENTS";

export function axonFromEnv(env: Record<string, string | undefined>) {
  const bin = env[AXON_BIN_ENV]?.trim();
  const agents = new Set(
    (env[AXON_AGENTS_ENV] ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );

  return bin && agents.size ? { bin, agents } : undefined;
}

export type AxonHost = {
  agentId: string;
  conversation: Conversation;
  model: { provider: string; model: string };
  config: () => Promise<JsonObject>;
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
};

type Live = {
  aborted: boolean;
  prompted?: boolean;
  process?: AxonProcess | undefined;
  operation?: string | undefined;
};

const savedSession = z.object({
  sessionId: z.string(),
  syncedThrough: z.number().nullable(),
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
  has_more: z.boolean(),
});

const promptReply = z.object({
  operation_id: z.string().optional(),
  duplicate: z.boolean().optional(),
  entry_id: z.string().optional(),
});

const operationReply = z.object({ operation_id: z.string() });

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
  conversation: Conversation,
  matches: (entry: EntryRecord) => boolean,
) {
  let cursor: Parameters<Conversation["entries"]>[2];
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
  conversation: Conversation,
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
  conversation: Conversation,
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
    [lead, note].filter(Boolean).join("\n\n"),
  );
}

const UNKNOWN_OUTCOME =
  "[The outcome of this request is unknown: it was sent to Axon, which is no longer enabled, before it finished. Tools may have run. Inspect the current state before repeating any action.]";

export async function markAxonUnknown(
  conversation: Conversation,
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
        return entries;
      }
      entries.push(entry);
    }

    const last = page.entries.at(-1);

    if (!page.has_more || !last) {
      return entries;
    }
    after = last.id;
  }
}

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
  private closed = false;

  constructor(
    private readonly dataDir: string,
    private readonly options: AxonOptions,
  ) {}

  enabledFor(agentId: string) {
    return this.options.agents.has(agentId);
  }

  busy(agentId: string) {
    return this.live.has(agentId) || this.queues.has(agentId);
  }

  get scriptedModel() {
    return this.options.scriptedModel;
  }

  async submit(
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
    void this.schedule(
      id,
      host,
      (await this.settled(host, requestId)) ?? {
        type: "turn",
        turn: turnOf(requestId, content),
      },
    );

    return id;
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

    const epoch = this.epoch(host.agentId);
    const previous = this.queues.get(host.agentId) ?? Promise.resolve();

    const run = previous.then(async () => {
      const next =
        typeof recovered === "function" ? await recovered() : recovered;

      if (next.type === "settled") {
        return next.record;
      }

      return this.run(host, next.turn, epoch !== this.epoch(host.agentId));
    });

    const tail = run.catch(() => {});
    this.queues.set(host.agentId, tail);
    void tail.then(() => {
      if (this.queues.get(host.agentId) === tail) {
        this.queues.delete(host.agentId);
      }
    });
    this.turns.set(id, run);

    return run;
  }

  private async run(host: AxonHost, turn: Turn, aborted: boolean) {
    if (this.closed) {
      throw new Error("Runtime is closed");
    }

    const live: Live = { aborted };
    this.live.set(host.agentId, live);

    try {
      const result = live.aborted
        ? stopped()
        : await this.converse(host, turn, live);

      return await this.publish(host, turn, result);
    } finally {
      if (this.live.get(host.agentId) === live) {
        this.live.delete(host.agentId);
      }
    }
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
    const home = join(storage, "home");
    const axonHome = join(storage, "axon-home");

    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(axonHome, { recursive: true, mode: 0o700 });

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
        env: { PATH: "/usr/bin:/bin", HOME: home, AXON_HOME: axonHome },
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
    const sync = renderHistory(
      await piContext(host.conversation),
      session?.syncedThrough ?? undefined,
      { requestId: turn.requestId, resumed: session !== undefined },
    );

    if (sync.text) {
      await axon.request("append_entry", {
        kind: HISTORY_KIND,
        text: sync.text,
        key: `pi-sync:${sync.through}`,
      });
    }

    await axon.request("set_tools", {
      builtins: guest ? GUEST_BUILTINS : [],
      tools: [],
    });

    await this.options.settings.set(axonSessionKey(host.agentId), {
      sessionId: axon.sessionId,
      syncedThrough: sync.through ?? null,
    });

    if (live.aborted) {
      return stopped();
    }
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

      const summary = summarize(await turnHistory(axon, userEntry));
      const outcome: Outcome =
        finished?.outcome ??
        (summary.stop === "aborted" || axon.state["aborted"] === true
          ? "aborted"
          : summary.stop === "error" || !summary.stop
            ? "failed"
            : "completed");

      return {
        outcome,
        error:
          finished && finished.error !== null
            ? errorText(finished.error)
            : undefined,
        text: summary.text,
        tools: summary.tools,
        entryIds: summary.entryIds,
      };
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
