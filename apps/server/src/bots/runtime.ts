import { BOT_MESSAGE_ENTRY } from "../transcript/entries";
import { isOwnerOrigin } from "../transcript/origins";
import type { InputOrigin } from "../transcript/origins";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context as ChordContext } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ChatEntries } from "../chat-log/chat-entries";
import { ChatLogFiles, chatLogStore } from "../chat-log/chat-log";
import type { ChatLog } from "../chat-log/chat-log";
import { importLegacyChat } from "../chat-log/pi-migration";
import type { ConversationId } from "../chat-log/records";
import { Context, Effect, Layer, Predicate } from "effect";
import type { Agent } from "../contract/agents";
import {
  formatEntryId,
  localConversationId,
  positiveId,
} from "../shared/entry-ids";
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
import type { BotToolGroup } from "../bot-ports/bot-tools";
import { clockInstructions, conversationPromptParts } from "./prompts";
import { AxonEngine, axonReply, isAxonSubmission } from "../axon/engine";
import type {
  AxonAdmission,
  AxonExecution,
  AxonHost,
  AxonOptions,
} from "../axon/engine";
import { axonDeliver, axonToolset } from "../axon/client-tools";
import type { AxonDelivery, AxonToolset } from "../axon/client-tools";
import { activityWorking } from "./working";
import type { Working } from "./working";
import type { JsonObject } from "../axon/rpc";
import { SOMA_PROVIDER } from "../providers/soma/adapter";
import { SOMA_URL_ENV } from "../providers/soma/client";
import { FileStore } from "../files/file-store";
import { Library } from "../files/library";
import type { AttachmentEnvironment } from "../files/workspace-attachments";
import { modelBlocks, resolveMessageFiles } from "../files/message-files";
import type { MessageFile, ResolvedFile } from "../files/message-files";
import type { WorkspaceEnv } from "../workspaces/workspace-env";
import {
  prepareReply,
  readAttachment,
  readTranscript,
} from "../transcript/transcript";
import type {
  BotMessageEvent,
  PageOptions,
  TranscriptMessage,
} from "../transcript/transcript";
import { InvalidInput, Unavailable, errorText } from "../shared/errors";
import { readsImages } from "../shared/attachment-rules";
import type { UsageState } from "./usage-summary";
import { readUsage } from "../axon/usage-ledger";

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
  // The tool groups installed for the bot: their tools and prompt sections
  // reach the model on each turn.
  toolGroups: (
    agent: Agent,
  ) => ReadonlyArray<BotToolGroup> | Promise<ReadonlyArray<BotToolGroup>>;
  axon?: AxonOptions | undefined;
  axonTools?: (agent: Agent) => Promise<AxonToolset | undefined>;
  env?: (
    agent: Agent,
  ) => WorkspaceEnv | undefined | Promise<WorkspaceEnv | undefined>;
};

export type RuntimeSnapshot = {
  conversationId: string;
  messages: Array<TranscriptMessage>;
  live: undefined;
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

export const AXON_NOT_CONFIGURED =
  "Axon is not configured on this server, so bots can't answer. Set CRUMBLE_AXON_BIN to the path of the Axon binary and restart the server. Chat history stays readable.";

export const notOnSoma = (agent: Pick<Agent, "name" | "provider">) =>
  `${agent.name} uses the ${agent.provider} provider; Crumble runs bots only on Soma models through Axon. Switch ${agent.name} to a Soma model in its profile.`;

export const LEGACY_SUBMISSION =
  "This message was sent before the chat moved to Axon and was not run again. Send it again if it still needs an answer.";

const legacySubmission = () => new Unavailable({ message: LEGACY_SUBMISSION });

const axonRequestOf = (submissionId: string) =>
  submissionId.slice(submissionId.indexOf(":") + 1);

// The `<key>` sections of the bot's tool groups, rendered for this turn.
async function toolSections(groups: ReadonlyArray<BotToolGroup>) {
  const sections = groups.flatMap((group) => group.sections ?? []);
  const rendered = await Promise.all(
    sections.map(async (section) => ({
      key: section.key,
      text: await section.render(),
    })),
  );

  return rendered.flatMap(({ key, text }) =>
    text?.trim() ? [{ name: key, text: `<${key}>\n${text}\n</${key}>` }] : [],
  );
}

type OpenedLog = {
  log: ChatLog;
  // A write calls the listeners once it is saved.
  chat: ChatEntries;
  listeners: Set<() => void>;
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
    chat: {
      get id() {
        return log.id;
      },
      entries: (query, limit, cursor, context) =>
        log.entries(query, limit, cursor, context),
      context: (context) => log.context(context),
      contextAfter: (after, context) => log.contextAfter(after, context),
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
  private readonly logFiles: ChatLogFiles;
  private readonly logs = new Map<string, Promise<OpenedLog>>();
  private readonly deletions = new Map<string, Promise<void>>();
  private readonly axon: AxonEngine | undefined;
  constructor(
    private readonly dataDir: string,
    private readonly callbacks: RuntimeCallbacks,
  ) {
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

  // The engine that runs the bot's turns, or an explanation of why none can.
  private engine(agent: Agent): AxonEngine {
    const axon = this.axon;

    if (!axon) {
      throw new Unavailable({ message: AXON_NOT_CONFIGURED });
    }

    if (
      agent.provider !== SOMA_PROVIDER &&
      axon.scriptedModel?.(agent.id, "turn") === undefined
    ) {
      throw new Unavailable({ message: notOnSoma(agent) });
    }

    return axon;
  }

  // The bot's chat log. Its first open in this process imports the chat the
  // bot had on Pi, so nobody reads the log before it is complete. A failed
  // import fails the open, and the next open tries again.
  private chatLog(agentId: string) {
    const existing = this.logs.get(agentId);

    if (existing) {
      return existing;
    }
    // An open during a deletion waits for it, so it can't import the legacy
    // chat the deletion is about to remove.
    const deleting = this.deletions.get(agentId);
    const opening = deleting
      ? deleting.catch(() => undefined).then(() => this.openLog(agentId))
      : this.openLog(agentId);
    this.logs.set(agentId, opening);
    opening.catch(() => {
      if (this.logs.get(agentId) === opening) {
        this.logs.delete(agentId);
      }
    });

    return opening;
  }

  private legacyChat(agentId: string) {
    return join(this.dataDir, `${agentId}.sqlite`);
  }

  private async openLog(agentId: string) {
    const log = await this.logFiles.open(agentId);
    const legacy = this.legacyChat(agentId);

    if (existsSync(legacy)) {
      await importLegacyChat(log, legacy);
    }

    return observed(log);
  }

  // The bot's chat.
  async chat(agent: Agent): Promise<ChatEntries> {
    return (await this.chatLog(agent.id)).chat;
  }

  // What Axon reported the bot used, main turns and asides; undefined when
  // it never reported any for a bot that has chatted, as one that only ran
  // on Pi. A bot with no chat entries yet used nothing.
  async usage(agent: Agent): Promise<UsageState | undefined> {
    const recorded = await readUsage(join(this.dataDir, "axon", agent.id));

    if (recorded) {
      return recorded;
    }
    // Not opened when it has no file: reading usage creates no chat.
    if (
      !existsSync(this.legacyChat(agent.id)) &&
      !(await this.logFiles.exists(agent.id))
    ) {
      return { models: {}, tools: {}, complete: true };
    }
    const opened = await this.chatLog(agent.id);

    return chatLogStore(opened.log).maxId() === 0
      ? { models: {}, tools: {}, complete: true }
      : undefined;
  }

  async openChat(agent: Agent): Promise<string> {
    return formatEntryId(agent.id, Number((await this.chat(agent)).id));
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

  async compact(agent: Agent, _conversationId: string): Promise<string> {
    throw new Unavailable({
      message: `${agent.name}'s chat runs on Axon, which compacts its own session.`,
    });
  }

  async prepareInput(
    agent: Agent,
    text: string,
    replyTo: string | undefined,
  ): Promise<PreparedInput> {
    if (!replyTo) {
      return { modelContent: text, data: { text } };
    }

    return prepareReply(await this.chat(agent), agent.id, replyTo, text);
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
    const axon = this.engine(agent);

    if (this.deletions.has(agent.id)) {
      throw new Unavailable({ message: `${agent.name} is being deleted.` });
    }
    // Admitted before the first await: a stop from now on covers this
    // submission, however far its preparation has come.
    const admission = axon.admit(agent.id);

    try {
      return await this.admitted(
        axon,
        admission,
        agent,
        conversationId,
        text,
        requestId,
        options,
      );
    } finally {
      axon.release(admission);
    }
  }

  private async admitted(
    axon: AxonEngine,
    admission: AxonAdmission,
    agent: Agent,
    conversationId: string,
    text: string,
    requestId: string | undefined,
    options: {
      input?: PreparedInput | undefined;
      origin?: InputOrigin;
      files?: Array<ResolvedFile> | undefined;
    },
  ): Promise<string> {
    const chat = await this.chat(agent);
    assertRoot(chat, agent.id, conversationId);

    if (requestId === undefined) {
      throw new Error("An Axon turn needs a request ID");
    }
    const { models } = this.callbacks;
    const files = options.files ?? [];
    const blocks = modelBlocks(files);
    const prepared = options.input ?? { modelContent: text, data: { text } };
    const data = {
      ...prepared.data,
      ...entryMetadata(
        requestId,
        options.origin,
        files.map((item) => item.file),
      ),
    };

    await ensureModel(models, agent);
    assertImageSupport(
      agent,
      models.getModel(agent.provider, agent.model),
      blocks,
    );

    const host = this.axonHost(
      agent,
      chat,
      requestId,
      isOwnerOrigin(options.origin),
    );
    await host.config();

    return axon.submit(
      host,
      requestId,
      inputContent(prepared.modelContent, blocks),
      data,
      admission,
    );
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
    const groups = await this.callbacks.toolGroups(agent);
    const env = await this.callbacks.env?.(agent);

    return axonToolset(
      [
        ...profileFileTools(agent, this.callbacks),
        ...groups.flatMap((group) => group.tools ?? []),
      ],
      { conversationId, env, deliver, owner },
    );
  }

  private async axonConfig(
    agent: Agent,
    execution: AxonExecution = "turn",
  ): Promise<JsonObject> {
    const clock = clockInstructions(this.callbacks.ownerTimezone);
    const parts = conversationPromptParts(agent, agent.memory, clock);
    const host = {
      ...parts,
      sections: [
        ...parts.sections,
        ...(await toolSections(await this.callbacks.toolGroups(agent))),
      ],
    };
    const scripted = this.axon?.scriptedModel?.(agent.id, execution);

    if (scripted !== undefined) {
      return { host, scripted_model: scripted };
    }

    if (agent.provider !== SOMA_PROVIDER) {
      throw new Unavailable({ message: notOnSoma(agent) });
    }

    const auth = await this.callbacks.models.getAuth(SOMA_PROVIDER);
    const endpoint = auth?.auth.baseUrl ?? auth?.env?.[SOMA_URL_ENV];
    const token = auth?.auth.apiKey;

    if (!endpoint || !token) {
      throw new Unavailable({
        message: `Soma is not connected, so ${agent.name} can't answer. Connect Soma in provider settings.`,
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

  // Not a turn: any bot can record one, also without Axon.
  async recordBotMessage(
    agent: Agent,
    conversationId: string,
    event: BotMessageEvent,
    requestId: string,
  ) {
    const chat = await this.chat(agent);
    assertRoot(chat, agent.id, conversationId);
    const written = await chat.submit(
      {
        type: "write",
        requestId,
        entry: {
          kind: BOT_MESSAGE_ENTRY,
          data: { ...event, timestamp: Date.now() },
        },
      },
      BACKGROUND_CONTEXT,
    );
    await written.wait(BACKGROUND_CONTEXT);
  }

  async attachment(agent: Agent, entryId: string, index: number) {
    return readAttachment(await this.chat(agent), agent.id, entryId, index);
  }

  // A caller's `context` only ends its wait: the turn keeps running.
  async wait(
    submissionId: string,
    agent: Agent,
    _context: ChordContext = BACKGROUND_CONTEXT,
  ) {
    if (!isAxonSubmission(submissionId)) {
      if (positiveId(submissionId) !== undefined) {
        throw legacySubmission();
      }

      throw new Error("Submission not found");
    }

    if (!this.axon) {
      throw new Unavailable({ message: AXON_NOT_CONFIGURED });
    }

    return this.axon.wait(
      submissionId,
      this.axonHost(agent, await this.chat(agent), axonRequestOf(submissionId)),
    );
  }

  async snapshot(
    agent: Agent,
    conversationId: string,
    options: SnapshotOptions = {},
  ): Promise<RuntimeSnapshot> {
    const chat = await this.chat(agent);
    assertRoot(chat, agent.id, conversationId);
    const transcript = await readTranscript(chat, agent.id, options);
    const activity = this.axon?.activity(agent.id);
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

  async history(agent: Agent, options: HistoryOptions = {}) {
    const page = await readTranscript(
      await this.chat(agent),
      agent.id,
      options,
    );
    const messages = options.includeActiveAssistant
      ? page.messages
      : hideIncompleteAssistant(page.messages);

    return {
      ...page,
      messages: await this.currentFiles(agent.id, messages),
    };
  }

  async response(
    agent: Agent,
    _conversationId: string,
    submissionId: string,
  ): Promise<Array<string>> {
    if (!isAxonSubmission(submissionId)) {
      throw legacySubmission();
    }

    return axonReply(await this.chat(agent), submissionId);
  }

  async watch(
    agent: Agent,
    conversationId: string,
    callback: RuntimeWatch,
    options: SnapshotOptions = {},
  ): Promise<() => Promise<void>> {
    const opened = await this.chatLog(agent.id);
    assertRoot(opened.chat, agent.id, conversationId);
    const send = async () =>
      callback(await this.snapshot(agent, conversationId, options));
    let stopped = false;
    // Every snapshot, from Axon or from a log write, goes through one queue:
    // a snapshot is read only after the previous callback finished, so an
    // older one can never arrive last. Requests made while one waits share
    // it, since it reads the state after all of them.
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
    const unsubscribe = this.axon?.subscribe(agent.id, kick);
    opened.listeners.add(kick);

    const stop = async () => {
      stopped = true;
      unsubscribe?.();
      opened.listeners.delete(kick);
    };

    try {
      await refresh();

      return stop;
    } catch (error) {
      await stop();
      throw error;
    }
  }

  // The stop covers what was admitted when it was asked for, not what
  // arrives while it checks the conversation.
  async abort(agent: Agent, conversationId: string): Promise<void> {
    const axon = this.axon;

    if (!axon?.busy(agent.id)) {
      return;
    }
    const through = axon.stopPoint(agent.id);

    if (
      localConversationId(agent.id, conversationId) ===
      (await this.chat(agent)).id
    ) {
      await axon.abort(agent.id, through);
    }
  }

  // Rejects submissions from its start, and stops and waits out the bot's
  // work before removing anything, so no write outlives the files.
  async deleteAgent(agentId: string) {
    const deleting = this.removeAgent(agentId);
    this.deletions.set(agentId, deleting);

    try {
      await deleting;
    } finally {
      if (this.deletions.get(agentId) === deleting) {
        this.deletions.delete(agentId);
      }
    }
  }

  // The legacy chat goes before the chat log: a deletion cut short in
  // between must not leave a legacy file that the next open imports again.
  // Its main file goes first, as that is what an open checks for.
  private async removeAgent(agentId: string) {
    const opening = this.logs.get(agentId);
    this.logs.delete(agentId);
    await opening?.catch(() => undefined);
    await this.axon?.stop(agentId);

    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      await rm(`${this.legacyChat(agentId)}${suffix}`, { force: true });
    }
    await this.logFiles.delete(agentId);
    await rm(join(this.dataDir, "axon", agentId), {
      recursive: true,
      force: true,
    });
  }

  async close() {
    await this.axon?.close();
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
          toolGroups: (agent) => extensions.forAgent(agent),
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
