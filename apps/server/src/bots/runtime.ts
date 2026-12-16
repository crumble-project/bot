import {
  BOT_MESSAGE_ENTRY,
  contentText,
  MESSAGE_ENTRY,
} from "../transcript/entries";
import { isOwnerOrigin } from "../transcript/origins";
import type { InputOrigin } from "../transcript/origins";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context as PiContext } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import {
  Harness,
  createRegistry,
  defineExtension,
  watchEvents,
} from "@earendil-works/pi-durable";
import type {
  ConversationId,
  SubmissionId,
  Extension,
  LiveState,
  UsageState,
} from "@earendil-works/pi-durable";
import { join } from "node:path";
import type { ChatEntries } from "../chat-log/chat-entries";
import { ChatLogFiles } from "../chat-log/chat-log";
import type { ChatLog } from "../chat-log/chat-log";
import { exportToPi, importFromPi } from "../chat-log/pi-migration";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { Context, Effect, Layer, Predicate } from "effect";
import type { Agent } from "../contract/agents";
import {
  formatEntryId,
  localConversationId,
  parseEntryId,
  positiveId,
  submissionIdOf,
} from "../shared/entry-ids";
import { HarnessFiles } from "../shared/harness-files";
import { ProviderModels } from "../providers/providers";
import { profileFileTools } from "./profile-file-tools";
import type { ProfileFiles } from "./profile-file-tools";
import { SettingsRepository } from "../shared/settings-repository";
import { AgentRepository } from "../bot-store/agent-repository";
import {
  LearnedChangeRepository,
  learnedProfileWriter,
} from "../bot-store/learned-changes";
import { BotExtensions } from "../bot-ports/bot-extensions";
import {
  clockInstructions,
  conversationInstructions,
  conversationPromptParts,
} from "./prompts";
import { AxonEngine, axonReply, isAxonSubmission } from "../axon/engine";
import type { AxonExecution, AxonHost, AxonOptions } from "../axon/engine";
import {
  OWNER_ONLY_TOOLS,
  axonDeliver,
  axonToolset,
} from "../axon/client-tools";
import type { AxonDelivery, AxonToolset } from "../axon/client-tools";
import { activityWorking } from "./working";
import type { Working } from "./working";
import type { JsonObject } from "../axon/rpc";
import { SOMA_PROVIDER } from "../providers/soma/adapter";
import { SOMA_URL_ENV } from "../providers/soma/client";
import type { defineTool } from "@earendil-works/pi-durable";
import { FileStore } from "../files/file-store";
import { Library } from "../files/library";
import type { AttachmentEnvironment } from "../files/workspace-attachments";
import { modelBlocks, resolveMessageFiles } from "../files/message-files";
import type { MessageFile, ResolvedFile } from "../files/message-files";
import {
  prepareReply,
  readAttachment,
  readResponse,
  readTranscript,
} from "../transcript/transcript";
import type {
  BotMessageEvent,
  PageOptions,
  TranscriptMessage,
} from "../transcript/transcript";
import { InvalidInput, Unavailable, errorText } from "../shared/errors";
import { retireLegacyJobs } from "./legacy-jobs";
import { readsImages } from "../shared/attachment-rules";
type BotTool = ReturnType<typeof defineTool>;

export const OWNER_TIMEZONE = "owner-timezone";

export type RuntimeCallbacks = ProfileFiles & {
  workspaceAvailable?: boolean;
  models: Models;
  ownerTimezone: () => string | undefined;
  validateFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void, InvalidInput>;
  resolveFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
    environment?: AttachmentEnvironment,
  ) => Effect.Effect<Array<ResolvedFile>, Unavailable>;
  existingFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<Set<string>>;
  extensions: (agent: Agent) => Array<Extension> | Promise<Array<Extension>>;
  axon?: AxonOptions | undefined;
  axonTools?: (agent: Agent) => Promise<AxonToolset | undefined>;
  env?: (
    agent: Agent,
  ) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
};

export type RuntimeSnapshot = {
  conversationId: string;
  messages: Array<TranscriptMessage>;
  live: ReturnType<typeof publicLive>;
  partial: string;
  usage: JsonValue | undefined;
  hasMore: boolean;
  oldestEntryId: string | null;
  status: "idle" | "running";
  working?: Working;
  updatedAt: number;
};

export type SnapshotOptions = {
  limit?: number | undefined;
  partial?: boolean | undefined;
};

export type RuntimeWatch = (snapshot: RuntimeSnapshot) => void | Promise<void>;

type HarnessRecord = {
  harness: Harness;
  choices: { agent: Agent };
  snapshots: Map<ConversationId, Agent>;
  files: Array<BotTool>;
  registry: ReturnType<typeof createRegistry>;
  extensions: Array<Extension>;
};

function publicLive(live: LiveState | undefined) {
  if (!live) {
    return live;
  }

  if (!live.generation) {
    return live;
  }
  const { message: _message, ...generation } = live.generation;

  return { ...live, generation };
}

type InferenceOptions = { temperature?: number; maxTokens?: number };

function inferenceOptions(inference: Agent["inference"]): InferenceOptions {
  const options: InferenceOptions = {};

  if (inference?.temperature !== undefined) {
    options.temperature = inference.temperature;
  }

  if (inference?.maxOutputTokens !== undefined) {
    options.maxTokens = inference.maxOutputTokens;
  }

  return options;
}

type EntryMetadata = {
  requestId?: string;
  origin?: InputOrigin;
  files?: Array<MessageFile>;
};

function entryMetadata(
  requestId: string | undefined,
  origin: InputOrigin | undefined,
  files: Array<MessageFile>,
) {
  const metadata: EntryMetadata = {};

  if (requestId) {
    metadata.requestId = requestId;
  }

  if (origin) {
    metadata.origin = origin;
  }

  if (files.length) {
    metadata.files = files;
  }

  return metadata;
}

export type PreparedInput = {
  modelContent: string;
  data: Record<string, JsonValue>;
};

type HistoryOptions = PageOptions & {
  includeActiveAssistant?: boolean | undefined;
};

function hideIncompleteAssistant(messages: Array<TranscriptMessage>) {
  return messages.filter(
    (message) =>
      message.role !== "assistant" ||
      (message.stopReason !== "aborted" && message.stopReason !== "error"),
  );
}

async function visibleMessages(
  harness: Harness,
  chat: ConversationId,
  messages: Array<TranscriptMessage>,
) {
  const { submissions } = await harness.inspect(BACKGROUND_CONTEXT);

  const cutoffs = submissions.flatMap((submission) =>
    submission.type === "input" &&
    submission.status === "placed" &&
    submission.conversationId === chat
      ? [Number(submission.entry)]
      : [],
  );

  const finished = hideIncompleteAssistant(messages);

  if (!cutoffs.length) {
    return finished;
  }
  const cutoff = Math.min(...cutoffs);

  return finished.filter((message) => {
    const entry = parseEntryId(message.entryId);

    return (
      message.role !== "assistant" ||
      (Number.isSafeInteger(entry) ? entry : -1) <= cutoff
    );
  });
}

function numericId(value: string): SubmissionId {
  const id = positiveId(value);

  if (id === undefined) {
    throw new Error("Invalid durable record ID");
  }

  return submissionIdOf(id);
}

async function ensureModel(
  models: Models,
  choice: Pick<Agent, "provider" | "model">,
) {
  if (!models.getModel(choice.provider, choice.model)) {
    await models.refresh({ providers: [choice.provider] });
  }
}

type ModelBlocks = ReturnType<typeof modelBlocks>;

export const unreadableImages = (agent: Pick<Agent, "name" | "model">) =>
  `${agent.name}'s model (${agent.model}) can't read images. Choose a model that accepts images in ${agent.name}'s profile.`;

function assertImageSupport(
  agent: Agent,
  model: { input?: ReadonlyArray<string> } | undefined,
  blocks: ModelBlocks,
) {
  if (blocks.some((item) => item.type === "image") && !readsImages(model)) {
    throw new InvalidInput({ message: unreadableImages(agent) });
  }
}

function inputContent(text: string, blocks: ModelBlocks) {
  if (!blocks.length) {
    return text;
  }

  return [...(text.trim() ? [{ type: "text" as const, text }] : []), ...blocks];
}

function inferenceModels(models: Models, choices: { agent: Agent }) {
  return new Proxy(models, {
    get(target, property) {
      if (property === "streamSimple") {
        return (...args: Parameters<Models["streamSimple"]>) => {
          const inference = choices.agent.inference;

          return target.streamSimple(args[0], args[1], {
            ...args[2],
            ...inferenceOptions(inference),
          });
        };
      }

      if (!Predicate.hasProperty(target, property)) {
        return undefined;
      }

      const value = target[property];

      if (!Predicate.isFunction(value)) {
        return value;
      }

      const bound: unknown = value.bind(target);

      return bound;
    },
  });
}

function modelToolsOf(tools: Array<BotTool>) {
  if (!tools.some((tool) => tool.name === CODEMODE_TOOL_NAME)) {
    return tools;
  }

  return tools.filter(
    (tool) => tool.callers !== undefined && !tool.callers.includes("tools"),
  );
}

export const AXON_DISABLED =
  "This message was sent to Axon, but Axon is not enabled on this server. It was not run on Pi. Set CRUMBLE_AXON_BIN again, or send the message again.";

const movedToPi = (agent: Pick<Agent, "name">) =>
  `This message was sent to Axon, but ${agent.name} now runs on Pi. It was not run again. Remove ${agent.name} from CRUMBLE_PI_AGENTS and keep a Soma model to run it on Axon, or send the message again.`;

const movedToAxon = (agent: Pick<Agent, "name">) =>
  `This message was sent to Pi, but ${agent.name} now runs on Axon. It was not run again. Send the message again.`;

const stillOnPi = (agent: Pick<Agent, "name">) =>
  new Unavailable({
    message: `${agent.name} is still answering on Pi. Send the message again when it finishes.`,
  });

// Pi has unfinished work in any of its conversations, side conversations
// included: a queued or placed submission, or a live task such as a run.
async function piBusy(pi: Harness) {
  const { tasks, submissions } = await pi.inspect(BACKGROUND_CONTEXT);

  return tasks.length > 0 || submissions.length > 0;
}

const axonRequestOf = (submissionId: string) =>
  submissionId.slice(submissionId.indexOf(":") + 1);

type Side =
  | { engine: "pi"; record: HarnessRecord; chat: ChatEntries }
  | { engine: "axon"; axon: AxonEngine; chat: ChatEntries };

type Engine = Side["engine"];

// What a watch listens to; started after its first snapshot.
type WatchSources = { start(): void; stop(): Promise<void> };

type OpenedLog = {
  log: ChatLog;
  // The log for Axon turns and readers: a write calls the listeners once it
  // is saved.
  chat: ChatEntries;
  listeners: Set<() => void>;
  changed: () => void;
};

function observed(log: ChatLog): OpenedLog {
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {}
    }
  };

  return {
    log,
    listeners,
    changed,
    chat: {
      get id() {
        return log.id;
      },
      entries: (query, limit, cursor, context) =>
        log.entries(query, limit, cursor, context),
      context: (context) => log.context(context),
      submit: async (write, context) => {
        const written = await log.submit(write, context);

        return {
          id: written.id,
          wait: async (each) => {
            const settled = await written.wait(each);
            changed();
            return settled;
          },
        };
      },
    },
  };
}

function assertRoot(chat: ChatEntries, agentId: string, reference: string) {
  if (localConversationId(agentId, reference) !== chat.id) {
    throw new Error("Conversation not found");
  }
}

export class AgentRuntime {
  private readonly records: HarnessFiles<HarnessRecord>;
  private readonly logFiles: ChatLogFiles;
  private readonly logs = new Map<string, Promise<OpenedLog>>();
  // The engine each bot last ran on in this process. Pi's harness is open
  // only while it is "pi".
  private readonly engines = new Map<string, Engine>();
  private readonly entering = new Map<string, Promise<unknown>>();
  private readonly axon: AxonEngine | undefined;
  constructor(
    dataDir: string,
    private readonly callbacks: RuntimeCallbacks,
  ) {
    this.records = new HarnessFiles(dataDir, "Runtime is closed");
    this.logFiles = new ChatLogFiles(join(dataDir, "chat-log"));
    this.axon = callbacks.axon && new AxonEngine(dataDir, callbacks.axon);
  }

  validateFiles(agentId: string, ids: ReadonlyArray<string>) {
    return this.callbacks.validateFiles(agentId, ids);
  }

  resolveFiles(agent: Agent, ids: ReadonlyArray<string>) {
    return Effect.gen({ self: this }, function* () {
      const environment = yield* Effect.tryPromise({
        try: async () => {
          const env = await this.callbacks.env?.(agent);
          return env ? { env, context: BACKGROUND_CONTEXT } : undefined;
        },
        catch: (error) =>
          new Unavailable({
            message: `Could not start workspace for attachments: ${errorText(error)}. Retry the message.`,
          }),
      });
      return yield* this.callbacks.resolveFiles(agent.id, ids, environment);
    });
  }

  private async currentFiles(
    agentId: string,
    messages: Array<TranscriptMessage>,
  ) {
    const ids = messages.flatMap((message) =>
      (message.files ?? [])
        .filter((file) => !("deleted" in file))
        .map((file) => file.id),
    );

    if (!ids.length) {
      return messages;
    }

    const existing = await Effect.runPromise(
      this.callbacks.existingFiles(agentId, ids),
    );

    return messages.map((message) =>
      message.files
        ? {
            ...message,
            files: message.files.map((file) =>
              "deleted" in file || existing.has(file.id)
                ? file
                : { id: file.id, deleted: true as const },
            ),
          }
        : message,
    );
  }

  private engineOf(agent: Agent): Engine {
    const axon = this.axon;

    return axon &&
      !axon.keepsOnPi(agent.id) &&
      (agent.provider === SOMA_PROVIDER ||
        axon.scriptedModel?.(agent.id, "turn") !== undefined)
      ? "axon"
      : "pi";
  }

  // The bot's chat on the engine it runs on now. Calls for one bot take
  // turns here, so an engine change moves the chat once.
  private side(agent: Agent): Promise<Side> {
    const engine = this.engineOf(agent);
    const run = (this.entering.get(agent.id) ?? Promise.resolve()).then(() =>
      this.enter(agent, engine),
    );
    const tail = run.catch(() => {});
    this.entering.set(agent.id, tail);
    void tail.then(() => {
      if (this.entering.get(agent.id) === tail) {
        this.entering.delete(agent.id);
      }
    });

    return run;
  }

  private async enter(agent: Agent, engine: Engine): Promise<Side> {
    const previous = this.engines.get(agent.id);

    if (previous !== engine) {
      if (previous === "axon" && this.axon?.busy(agent.id)) {
        throw new Unavailable({
          message: `${agent.name} is still answering on Axon. Send the message again when it finishes.`,
        });
      }

      if (previous === "pi") {
        await this.leavePi(agent);
      }

      if (engine === "axon") {
        await this.importPi(agent, previous === undefined);
      }
    }

    if (engine === "axon" && this.axon) {
      const { chat } = await this.chatLog(agent.id);
      this.engines.set(agent.id, engine);

      return { engine, axon: this.axon, chat };
    }

    const record = await this.open(agent);
    this.engines.set(agent.id, "pi");

    return {
      engine: "pi",
      record,
      chat: await record.harness.root(BACKGROUND_CONTEXT),
    };
  }

  private async leavePi(agent: Agent) {
    const { harness } = await this.open(agent);

    if (await piBusy(harness)) {
      throw stillOnPi(agent);
    }

    this.engines.delete(agent.id);
    await this.records.release(agent.id);
  }

  // Pi's file, opened without scheduling, so none of its work runs.
  private readPi<T>(agentId: string, read: (pi: Harness) => Promise<T>) {
    return this.records.peek(agentId, async (storage) => {
      const pi = await Harness.open(
        storage,
        { models: this.callbacks.models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );

      try {
        return await read(pi);
      } finally {
        await pi.close(BACKGROUND_CONTEXT);
      }
    });
  }

  // `closed`: Pi's file was not opened in this process, so its unfinished
  // work, if any, waits for Pi to run it. That work is not moved: Pi opens
  // and finishes it, and the bot moves to Axon on a later call.
  private async importPi(agent: Agent, closed: boolean) {
    const opened = await this.chatLog(agent.id);
    const imported = await this.readPi(agent.id, async (pi) =>
      closed && (await piBusy(pi)) ? "busy" : importFromPi(opened.log, pi),
    );

    if (imported === "busy") {
      await this.open(agent);
      this.engines.set(agent.id, "pi");
      throw stillOnPi(agent);
    }

    if (imported?.imported) {
      opened.changed();
    }
  }

  private chatLog(agentId: string) {
    const existing = this.logs.get(agentId);

    if (existing) {
      return existing;
    }
    const opening = this.logFiles.open(agentId).then(observed);
    this.logs.set(agentId, opening);
    opening.catch(() => {
      if (this.logs.get(agentId) === opening) {
        this.logs.delete(agentId);
      }
    });

    return opening;
  }

  private open(agent: Agent) {
    return this.records.get(agent.id, (storage) =>
      this.openRecord(agent, storage),
    );
  }

  // The bot's root chat on the engine it runs on now: Pi's root conversation
  // or the chat log.
  async chat(agent: Agent): Promise<ChatEntries> {
    return (await this.side(agent)).chat;
  }

  async documents(agent: Agent) {
    const side = await this.side(agent);

    if (side.engine !== "pi") {
      throw new Unavailable({ message: `${agent.name} runs on Axon.` });
    }

    return side.record.harness;
  }

  async usage(agent: Agent): Promise<UsageState> {
    const side = await this.side(agent);

    return side.engine === "pi"
      ? side.record.harness.usage(BACKGROUND_CONTEXT)
      : { models: {}, tools: {} };
  }

  private toolExtensions(agent: Agent, snapshots: Map<ConversationId, Agent>) {
    const files = profileFileTools(
      agent,
      this.callbacks,
      (id) => snapshots.get(id) ?? agent,
    );
    const registry = createRegistry();

    registry.install(defineExtension({ name: "profile-files", tools: files }));
    return {
      files,
      registry,
    };
  }

  private async openRecord(
    agent: Agent,
    storage: Parameters<typeof Harness.open>[0],
  ): Promise<HarnessRecord> {
    const { models } = this.callbacks;
    const snapshots = new Map<ConversationId, Agent>();
    const tools = this.toolExtensions(agent, snapshots);
    const { registry } = tools;

    const choices = { agent };
    const extensions = await this.callbacks.extensions(agent);

    for (const extension of extensions) {
      registry.install(extension);
    }

    await ensureModel(models, agent);

    const harness = await Harness.open(
      storage,
      {
        models: inferenceModels(models, choices),
        registry,
        env: () => this.callbacks.env?.(choices.agent),
      },
      BACKGROUND_CONTEXT,
    );

    try {
      await harness.root(BACKGROUND_CONTEXT);
      // Scheduling stays paused until the old jobs are stopped, or they would run again.
      await retireLegacyJobs(harness);

      // Before Pi runs anything, it gets the turns the bot had on Axon.
      if (await this.logFiles.exists(agent.id)) {
        const { log } = await this.chatLog(agent.id);
        await exportToPi(log, harness, {
          provider: agent.provider,
          model: agent.model,
        });
      }
    } catch (error) {
      await harness.close(BACKGROUND_CONTEXT).catch(() => {});
      throw error;
    }

    harness.resume();

    return {
      ...tools,
      snapshots,
      harness,
      choices,
      extensions,
    };
  }

  private async installExtensions(record: HarnessRecord, agent: Agent) {
    const installed = await this.callbacks.extensions(agent);

    for (const previous of record.extensions) {
      if (!installed.some((extension) => extension.name === previous.name)) {
        record.registry.uninstall(previous);
      }
    }

    for (const extension of installed) {
      record.registry.install(extension);
    }
    record.extensions = installed;

    return installed;
  }

  private async configure(
    record: HarnessRecord,
    agent: Agent,
    conversationId: string,
  ) {
    record.choices.agent = agent;

    await ensureModel(this.callbacks.models, agent);
    const offered = await this.installExtensions(record, agent);

    const localId = localConversationId(agent.id, conversationId);

    // A Pi conversation has one tool set for every input, owner's or not, so
    // owner-only tools run on Axon, which builds the tool set per turn.
    const tools = [
      ...record.files,
      ...offered
        .flatMap((extension) => extension.tools ?? [])
        .filter((tool) => !OWNER_ONLY_TOOLS.has(tool.name)),
    ];

    const conversation = await record.harness.conversation(
      localId,
      BACKGROUND_CONTEXT,
    );

    if (!conversation) {
      throw new Error("Conversation not found");
    }
    record.snapshots.set(localId, { ...agent });
    const clock = clockInstructions(this.callbacks.ownerTimezone);

    await conversation.configure(
      {
        model: { provider: agent.provider, modelId: agent.model },
        thinkingLevel: agent.inference?.thinkingLevel ?? "off",

        instructions: conversationInstructions(agent, agent.memory, clock),
        tools,
        modelTools: modelToolsOf(tools),
      },
      BACKGROUND_CONTEXT,
    );

    return conversation;
  }

  async openChat(agent: Agent): Promise<string> {
    const side = await this.side(agent);
    const reference = formatEntryId(agent.id, Number(side.chat.id));

    if (side.engine === "pi") {
      await this.configure(side.record, agent, reference);
    }

    return reference;
  }

  async contextWindow(choice: Pick<Agent, "provider" | "model">) {
    const { models } = this.callbacks;
    await ensureModel(models, choice);

    return models.getModel(choice.provider, choice.model)?.contextWindow;
  }

  async acceptsImages(agent: Agent) {
    const { models } = this.callbacks;
    await ensureModel(models, agent);

    return readsImages(models.getModel(agent.provider, agent.model));
  }

  async complete(
    agent: Agent,
    systemPrompt: string,
    text: string,
    signal?: AbortSignal,
  ) {
    const { models } = this.callbacks;
    await ensureModel(models, agent);
    const model = models.getModel(agent.provider, agent.model);

    if (!model) {
      throw new Error(`${agent.model} is not available`);
    }

    const options: InferenceOptions & { signal?: AbortSignal } =
      inferenceOptions(agent.inference);

    if (signal) {
      options.signal = signal;
    }

    return models.completeSimple(
      model,
      {
        systemPrompt,
        messages: [{ role: "user", content: text, timestamp: Date.now() }],
      },
      options,
    );
  }

  async compact(agent: Agent, conversationId: string): Promise<string> {
    const side = await this.side(agent);

    if (side.engine !== "pi") {
      throw new Unavailable({
        message: `${agent.name} runs on Axon, which compacts its own session.`,
      });
    }
    const conversation = await this.configure(
      side.record,
      agent,
      conversationId,
    );

    return String(await conversation.compact(undefined, BACKGROUND_CONTEXT));
  }

  async prepareInput(
    agent: Agent,
    text: string,
    replyTo: string | undefined,
  ): Promise<PreparedInput> {
    if (!replyTo) {
      return { modelContent: text, data: { text } };
    }

    return prepareReply((await this.side(agent)).chat, agent.id, replyTo, text);
  }

  async submit(
    agent: Agent,
    conversationId: string,
    text: string,
    requestId?: string,
    options: {
      input?: PreparedInput | undefined;
      origin?: InputOrigin;
      files?: Array<ResolvedFile> | undefined;
    } = {},
  ): Promise<string> {
    const side = await this.side(agent);
    const { models } = this.callbacks;
    const files = options.files ?? [];
    const blocks = modelBlocks(files);
    const prepared = options.input ?? { modelContent: text, data: { text } };
    const content = inputContent(prepared.modelContent, blocks);
    const data = {
      ...prepared.data,
      ...entryMetadata(
        requestId,
        options.origin,
        files.map((item) => item.file),
      ),
    };

    if (side.engine === "axon") {
      assertRoot(side.chat, agent.id, conversationId);
      await ensureModel(models, agent);
      assertImageSupport(
        agent,
        models.getModel(agent.provider, agent.model),
        blocks,
      );

      return this.submitAxon(side, agent, requestId, {
        owner: isOwnerOrigin(options.origin),
        content,
        data,
      });
    }

    const conversation = await this.configure(
      side.record,
      agent,
      conversationId,
    );
    assertImageSupport(
      agent,
      models.getModel(agent.provider, agent.model),
      blocks,
    );

    const draft = {
      type: "input" as const,
      content,
      entry: { kind: MESSAGE_ENTRY, data },
    };

    const submission = await conversation.submit(
      requestId === undefined ? draft : { ...draft, requestId },
      BACKGROUND_CONTEXT,
    );

    return String(submission.id);
  }

  private async submitAxon(
    side: Extract<Side, { engine: "axon" }>,
    agent: Agent,
    requestId: string | undefined,
    input: {
      owner: boolean;
      content: ReturnType<typeof inputContent>;
      data: Record<string, JsonValue>;
    },
  ) {
    if (requestId === undefined) {
      throw new Error("An Axon turn needs a request ID");
    }

    const host = this.axonHost(agent, side.chat, requestId, input.owner);
    await host.config();

    return side.axon.submit(host, requestId, input.content, input.data);
  }

  // owner: the turn's input came from the owner. A host without a known
  // origin, such as one that recovers a turn after a restart, is not.
  private axonHost(
    agent: Agent,
    chat: ChatEntries,
    requestId: string,
    owner = false,
  ): AxonHost {
    const tools = this.callbacks.axonTools;
    const model = { provider: agent.provider, model: agent.model };

    return {
      agentId: agent.id,
      conversation: chat,
      model,
      owner,
      config: (execution) => this.axonConfig(agent, execution),
      tools: () =>
        tools
          ? tools(agent)
          : this.axonTools(
              agent,
              chat.id,
              axonDeliver(chat, model, requestId),
              owner,
            ),
    };
  }

  private async axonTools(
    agent: Agent,
    conversationId: ConversationId,
    deliver: (delivery: AxonDelivery) => Promise<void>,
    owner: boolean,
  ): Promise<AxonToolset> {
    const installed = await this.callbacks.extensions(agent);
    const env = await this.callbacks.env?.(agent);

    return axonToolset(
      [
        ...profileFileTools(agent, this.callbacks),
        ...installed.flatMap((extension) => extension.tools ?? []),
      ],
      { conversationId, env, deliver, owner },
    );
  }

  private async axonConfig(
    agent: Agent,
    execution: AxonExecution = "turn",
  ): Promise<JsonObject> {
    const clock = clockInstructions(this.callbacks.ownerTimezone);
    const host = conversationPromptParts(agent, agent.memory, clock);
    const scripted = this.axon?.scriptedModel?.(agent.id, execution);

    if (scripted !== undefined) {
      return { host, scripted_model: scripted };
    }

    if (agent.provider !== SOMA_PROVIDER) {
      throw new Unavailable({
        message: `${agent.name} uses the ${agent.provider} provider, and Axon runs only Soma models. Switch ${agent.name} to a Soma model, or list it in CRUMBLE_PI_AGENTS to keep it on Pi.`,
      });
    }

    const auth = await this.callbacks.models.getAuth(SOMA_PROVIDER);
    const endpoint = auth?.auth.baseUrl ?? auth?.env?.[SOMA_URL_ENV];
    const token = auth?.auth.apiKey;

    if (!endpoint || !token) {
      throw new Unavailable({
        message: `Soma is not connected, so ${agent.name} can't run on Axon. Connect Soma in provider settings.`,
      });
    }

    return {
      host,
      soma: { endpoint, token },
      models: [agent.model],
      default_model: agent.model,
      default_thinking: agent.inference?.thinkingLevel ?? "off",
    };
  }

  async recordBotMessage(
    agent: Agent,
    conversationId: string,
    event: BotMessageEvent,
    requestId: string,
  ) {
    const side = await this.side(agent);
    const entry = {
      kind: BOT_MESSAGE_ENTRY,
      data: { ...event, timestamp: Date.now() },
    };
    const chat =
      side.engine === "pi"
        ? await side.record.harness.conversation(
            localConversationId(agent.id, conversationId),
            BACKGROUND_CONTEXT,
          )
        : side.chat;

    if (!chat) {
      throw new Error("Conversation not found");
    }

    if (side.engine === "axon") {
      assertRoot(chat, agent.id, conversationId);
    }
    const written = await chat.submit(
      { type: "write", requestId, entry },
      BACKGROUND_CONTEXT,
    );
    await written.wait(BACKGROUND_CONTEXT);
  }

  async attachment(agent: Agent, entryId: string, index: number) {
    return readAttachment(
      (await this.side(agent)).chat,
      agent.id,
      entryId,
      index,
    );
  }

  async wait(
    submissionId: string,
    agent: Agent,
    context: PiContext = BACKGROUND_CONTEXT,
  ) {
    // On Pi, entering the chat gave Pi every Axon turn, an unfinished one
    // with a note that its outcome is unknown, so a refusal reruns nothing.
    const side = await this.side(agent);

    if (isAxonSubmission(submissionId)) {
      if (side.engine !== "axon") {
        throw new Unavailable({
          message: this.axon ? movedToPi(agent) : AXON_DISABLED,
        });
      }

      return side.axon.wait(
        submissionId,
        this.axonHost(agent, side.chat, axonRequestOf(submissionId)),
      );
    }

    if (side.engine !== "pi") {
      throw new Unavailable({ message: movedToAxon(agent) });
    }

    const submission = await side.record.harness.submission(
      numericId(submissionId),
      context,
    );

    if (!submission) {
      throw new Error("Submission not found");
    }

    return submission.wait(context);
  }

  async snapshot(
    agent: Agent,
    conversationId: string,
    options: SnapshotOptions = {},
  ): Promise<RuntimeSnapshot> {
    const side = await this.side(agent);
    const transcript = await readTranscript(side.chat, agent.id, options);

    if (side.engine === "axon") {
      assertRoot(side.chat, agent.id, conversationId);
      const activity = side.axon.activity(agent.id);
      const messages = hideIncompleteAssistant(transcript.messages);

      return {
        conversationId,
        ...transcript,
        messages: await this.currentFiles(agent.id, messages),
        live: undefined,
        partial: options.partial && activity ? activity.text : "",
        usage: undefined,
        status: activity ? "running" : "idle",
        ...(activity && { working: activityWorking(activity) }),
        updatedAt: Date.now(),
      };
    }

    const { harness } = side.record;
    const conversation = await harness.conversation(
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const view = await conversation.viewState(BACKGROUND_CONTEXT);

    try {
      const live = view.value.docs["pi.live"] as LiveState | undefined;
      const messages = await visibleMessages(
        harness,
        conversation.id,
        transcript.messages,
      );

      return {
        conversationId,
        ...transcript,
        messages: await this.currentFiles(agent.id, messages),
        live: publicLive(live),
        partial: options.partial
          ? contentText(live?.generation?.message?.content)
          : "",
        usage: view.value.docs["pi.usage"],
        status: live?.run ? "running" : "idle",
        updatedAt: Date.now(),
      };
    } finally {
      view.dispose();
    }
  }

  async history(agent: Agent, options: HistoryOptions = {}) {
    const side = await this.side(agent);
    const page = await readTranscript(side.chat, agent.id, options);
    const messages = options.includeActiveAssistant
      ? page.messages
      : side.engine === "pi"
        ? await visibleMessages(
            side.record.harness,
            side.chat.id,
            page.messages,
          )
        : hideIncompleteAssistant(page.messages);

    return {
      ...page,
      messages: await this.currentFiles(agent.id, messages),
    };
  }

  async response(
    agent: Agent,
    conversationId: string,
    submissionId: string,
  ): Promise<Array<string>> {
    const side = await this.side(agent);

    if (isAxonSubmission(submissionId)) {
      return axonReply(side.chat, submissionId);
    }

    const id = numericId(submissionId);
    const answered = async (harness: Harness) =>
      (
        await (
          await harness.submission(id, BACKGROUND_CONTEXT)
        )?.status(BACKGROUND_CONTEXT)
      )?.entry;

    if (side.engine === "axon") {
      // A Pi turn from before the move: the log has its entries, Pi knows
      // which one answered it.
      const entry = await this.readPi(agent.id, answered);

      return entry ? readResponse(side.chat, entry) : [];
    }

    const entry = await answered(side.record.harness);
    const conversation = await side.record.harness.conversation(
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    return entry && conversation ? readResponse(conversation, entry) : [];
  }

  async watch(
    agent: Agent,
    conversationId: string,
    callback: RuntimeWatch,
    options: SnapshotOptions = {},
  ): Promise<() => Promise<void>> {
    const side = await this.side(agent);
    const send = async () =>
      callback(await this.snapshot(agent, conversationId, options));
    let stopped = false;
    // Every snapshot, from Pi's event stream, from Axon, or from a log write,
    // goes through one queue: a snapshot is read only after the previous
    // callback finished, so an older one can never arrive last. Requests made
    // while one waits share it, since it reads the state after all of them.
    let tail: Promise<void> = Promise.resolve();
    let queued: Promise<void> | undefined;

    const refresh = () => {
      if (!queued) {
        const next = tail.then(() => {
          queued = undefined;
          return stopped ? undefined : send();
        });
        queued = next;
        tail = next.catch(() => {});
      }

      return queued;
    };
    const kick = () => {
      void refresh().catch(() => {});
    };
    let sources: WatchSources;

    if (side.engine === "axon") {
      assertRoot(side.chat, agent.id, conversationId);
      const { listeners } = await this.chatLog(agent.id);
      const engine = side.axon.subscribe(agent.id, kick);
      listeners.add(kick);
      sources = {
        start: () => {},
        stop: async () => {
          engine();
          listeners.delete(kick);
        },
      };
    } else {
      const stream = await watchEvents(
        side.record.harness,
        localConversationId(agent.id, conversationId),
        BACKGROUND_CONTEXT,
      );
      // The stream waits for each delivery, so its flow control still holds.
      sources = {
        start: () => stream.start(refresh),
        stop: async () => {
          await stream.stop();
        },
      };
    }

    const stop = async () => {
      stopped = true;
      await sources.stop();
    };

    try {
      await refresh();
      sources.start();

      return stop;
    } catch (error) {
      await stop();
      throw error;
    }
  }

  // Never moves the chat to another engine: a stop must reach a turn that
  // still runs on the engine the bot is leaving.
  async abort(agent: Agent, conversationId: string): Promise<void> {
    const localId = localConversationId(agent.id, conversationId);

    if (this.engines.get(agent.id) === "pi") {
      const { harness } = await this.open(agent);
      const conversation = await harness.conversation(
        localId,
        BACKGROUND_CONTEXT,
      );
      await conversation?.abort(BACKGROUND_CONTEXT);
    }

    if (
      this.axon?.busy(agent.id) &&
      localId === (await this.chatLog(agent.id)).chat.id
    ) {
      await this.axon.abort(agent.id);
    }
  }

  async deleteAgent(agentId: string) {
    this.engines.delete(agentId);
    this.logs.delete(agentId);
    await this.records.delete(agentId);
    await this.logFiles.delete(agentId);
  }

  async close() {
    await this.axon?.close();
    await this.records.close();
    await this.logFiles.close();
  }
}

export type AgentRuntimeService = Pick<AgentRuntime, keyof AgentRuntime>;

export class BotRuntime extends Context.Service<
  BotRuntime,
  AgentRuntimeService
>()("crumble/bots/BotRuntime") {
  static layer(
    dataDir: string,
    options: Pick<RuntimeCallbacks, "env" | "workspaceAvailable"> & {
      axon?: Omit<AxonOptions, "settings"> | undefined;
    } = {},
  ) {
    return Layer.effect(
      BotRuntime,
      Effect.gen(function* () {
        const agents = yield* AgentRepository;
        const writeProfile = learnedProfileWriter(
          agents,
          yield* LearnedChangeRepository,
        );
        const settings = yield* SettingsRepository;
        const extensions = yield* BotExtensions;
        const models = yield* ProviderModels;
        const library = yield* Library;
        const fileStore = yield* FileStore;
        const { axon, ...rest } = options;
        const callbacks: RuntimeCallbacks = {
          ...rest,
          axon: axon && {
            ...axon,
            settings: {
              get: (key) => Effect.runPromise(settings.get(key)),
              set: (key, value) => Effect.runPromise(settings.set(key, value)),
            },
          },
          models,
          validateFiles: (agentId, ids) =>
            library.validate({ kind: "bot", agentId }, ids),
          resolveFiles: (agentId, ids, environment) =>
            resolveMessageFiles(
              library,
              fileStore,
              { kind: "bot", agentId },
              ids,
              environment,
            ),
          existingFiles: (agentId, ids) =>
            library
              .entries({ kind: "bot", agentId }, ids)
              .pipe(Effect.map((entries) => new Set(entries.keys()))),
          currentAgent: (agent) => Effect.runSync(agents.get(agent.id)),
          ownerTimezone: () => {
            const timezone = Effect.runSync(settings.get(OWNER_TIMEZONE));

            return Predicate.isString(timezone) ? timezone : undefined;
          },
          extensions: (agent) => extensions.forAgent(agent),
          readProfileFile: (id, path) =>
            Effect.runSync(agents.readProfileFile(id, path)),
          writeProfile: async (id, patch, revision, by) => {
            const result = await Effect.runPromise(
              writeProfile(id, patch, revision, by).pipe(Effect.result),
            );
            if (result._tag === "Failure") {
              throw result.failure;
            }
            return result.success;
          },
        };

        return yield* Effect.acquireRelease(
          Effect.sync(() => new AgentRuntime(dataDir, callbacks)),
          (runtime) => Effect.promise(() => runtime.close()),
        );
      }),
    );
  }
}
