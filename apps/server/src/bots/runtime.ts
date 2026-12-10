import {
  BOT_MESSAGE_ENTRY,
  contentText,
  MESSAGE_ENTRY,
} from "../transcript/entries";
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
  EnvTarget,
  Extension,
  LiveState,
} from "@earendil-works/pi-durable";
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
import { BotExtensions } from "../bot-ports/bot-extensions";
import { clockInstructions, conversationInstructions } from "./prompts";
import type { defineTool } from "@earendil-works/pi-durable";
import { SkillReads, skillTool } from "../skills/skill-library";
import { BotSkills } from "../skills/skills";
import { skillManageTool } from "../skills/skill-manage";
import { FileStore } from "../files/file-store";
import { Library } from "../files/library";
import { libraryExtension } from "../files/library-tool";
import { modelBlocks, resolveMessageFiles } from "../files/message-files";
import type { MessageFile, ResolvedFile } from "../files/message-files";
import {
  prepareReply,
  readAttachment,
  readResponse,
  readConversationTranscript,
  readTranscript,
} from "../transcript/transcript";
import type {
  BotMessageEvent,
  PageOptions,
  TranscriptMessage,
  TranscriptPage,
} from "../transcript/transcript";
import { InvalidInput, NotFound } from "../shared/errors";
import { listJobs } from "../jobs/jobs";
import type { JobKindName } from "../shared/job-kinds";
import { JOB_KINDS, jobKindTitle } from "../shared/job-kinds";
import { JOB_ONLY_TOOLS } from "../contract/tools";
import { projectJobPage } from "./job-history";
import { readsImages } from "../shared/attachment-rules";
type BotTool = ReturnType<typeof defineTool>;

export const OWNER_TIMEZONE = "owner-timezone";

export type RuntimeCallbacks = ProfileFiles & {
  workspaceAvailable?: boolean;
  models: Models;
  ownerTimezone: () => string | undefined;
  skillLibrary: BotSkills["Service"];
  library: Library["Service"];
  validateFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void, InvalidInput>;
  resolveFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<Array<ResolvedFile>>;
  existingFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<Set<string>>;
  extensions: (agent: Agent) => Array<Extension> | Promise<Array<Extension>>;
  env?: (
    agent: Agent,
    target: EnvTarget,
    context: PiContext,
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
  updatedAt: number;
};

export type SnapshotOptions = {
  limit?: number | undefined;
  partial?: boolean | undefined;
  own?: boolean | undefined;
};

export type RuntimeWatch = (snapshot: RuntimeSnapshot) => void | Promise<void>;

type HarnessRecord = {
  harness: Harness;
  models: Models;
  choices: { agent: Agent };
  snapshots: Map<ConversationId, Agent>;
  files: Array<BotTool>;
  skill: BotTool;
  skillManage: BotTool;
  library: BotTool;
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

export class AgentRuntime {
  private readonly skillReads = new SkillReads();
  private readonly records: HarnessFiles<HarnessRecord>;
  constructor(
    dataDir: string,
    private readonly callbacks: RuntimeCallbacks,
  ) {
    this.records = new HarnessFiles(dataDir, "Runtime is closed");
  }

  validateFiles(agentId: string, ids: ReadonlyArray<string>) {
    return this.callbacks.validateFiles(agentId, ids);
  }

  resolveFiles(agentId: string, ids: ReadonlyArray<string>) {
    return this.callbacks.resolveFiles(agentId, ids);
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

  private open(agent: Agent) {
    return this.records.get(agent.id, (storage) =>
      this.openRecord(agent, storage),
    );
  }

  async documents(agent: Agent) {
    return (await this.open(agent)).harness;
  }

  async usage(agent: Agent) {
    return (await this.open(agent)).harness.usage(BACKGROUND_CONTEXT);
  }

  private skillTools(agent: Agent) {
    const currentAgent = () => {
      const current = this.callbacks.currentAgent(agent);

      if (!current?.enabled) {
        throw new Error("Skill access is disabled for this bot");
      }

      return current;
    };

    const library = this.callbacks.skillLibrary;

    const skill = skillTool({
      skills: async () => Effect.runPromise(library.available(currentAgent())),
      used: async (loaded, runKey) => {
        this.skillReads.mark(runKey, loaded.id);
        await Effect.runPromise(library.used(loaded));
      },
    });

    const skillManage = skillManageTool({
      library,
      reads: this.skillReads,
      agent: currentAgent,
    });

    return { skill, skillManage };
  }

  private libraryTools(agent: Agent) {
    return libraryExtension({
      agent,
      library: this.callbacks.library,
      libraries: () => [{ kind: "bot", agentId: agent.id }],
      workspace: this.callbacks.workspaceAvailable === true,
    });
  }

  private toolExtensions(agent: Agent, snapshots: Map<ConversationId, Agent>) {
    const files = profileFileTools(
      agent,
      this.callbacks,
      (id) => snapshots.get(id) ?? agent,
    );
    const { skill, skillManage } = this.skillTools(agent);

    const registry = createRegistry();

    const skillExtension = defineExtension({
      name: "skills",
      tools: [skill, skillManage],
    });

    registry.install(defineExtension({ name: "profile-files", tools: files }));
    registry.install(skillExtension);
    const library = this.libraryTools(agent);
    const libraryTool = library.tools?.[0];

    if (!libraryTool) {
      throw new Error("Library tool is missing");
    }
    registry.install(library);

    return {
      files,
      skill,
      skillManage,
      library: libraryTool,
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

    if (agent.enabled) {
      await ensureModel(models, agent);
    }

    const harness = await Harness.open(
      storage,
      {
        models: inferenceModels(models, choices),
        registry,
        env: (target, context) =>
          this.callbacks.env?.(choices.agent, target, context),
      },
      BACKGROUND_CONTEXT,
    );

    await harness.root(BACKGROUND_CONTEXT);

    if (agent.enabled) {
      harness.resume();
    }

    return {
      ...tools,
      snapshots,
      harness,
      models,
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

  private async availableSkills(agent: Agent) {
    return Effect.runPromise(this.callbacks.skillLibrary.available(agent));
  }

  private async configure(
    record: HarnessRecord,
    agent: Agent,
    conversationId: string,
  ) {
    record.choices.agent = agent;

    await ensureModel(record.models, agent);
    const offered = await this.installExtensions(record, agent);

    const localId = localConversationId(agent.id, conversationId);
    const skills = await this.availableSkills(agent);

    const tools = [
      ...record.files,
      ...(skills.length ? [record.skill] : []),
      record.skillManage,
      record.library,
      ...offered
        .flatMap((extension) => extension.tools ?? [])
        .filter((tool) => !JOB_ONLY_TOOLS.has(tool.name)),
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

        instructions: conversationInstructions(
          agent,
          skills,
          agent.memory,
          clock,
        ),
        tools,
        modelTools: modelToolsOf(tools),
      },
      BACKGROUND_CONTEXT,
    );

    return conversation;
  }

  async openChat(agent: Agent): Promise<string> {
    const record = await this.open(agent);
    const root = await record.harness.root(BACKGROUND_CONTEXT);
    const reference = formatEntryId(agent.id, Number(root.id));
    await this.configure(record, agent, reference);

    return reference;
  }

  async contextWindow(agent: Agent, choice: Pick<Agent, "provider" | "model">) {
    const { models } = await this.open(agent);
    await ensureModel(models, choice);

    return models.getModel(choice.provider, choice.model)?.contextWindow;
  }

  async settledTurn(
    agent: Agent,
    conversationId: string,
    submissionId: string,
  ) {
    const { harness } = await this.open(agent);

    const submission = await harness.submission(
      numericId(submissionId),
      BACKGROUND_CONTEXT,
    );

    const status = await submission?.status(BACKGROUND_CONTEXT);

    const conversation = await harness.conversation(
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    if (!status?.entry || !conversation) {
      return;
    }

    return { conversation, entry: status.entry };
  }

  async acceptsImages(agent: Agent) {
    const { models } = await this.open(agent);
    await ensureModel(models, agent);

    return readsImages(models.getModel(agent.provider, agent.model));
  }

  async complete(
    agent: Agent,
    systemPrompt: string,
    text: string,
    signal?: AbortSignal,
  ) {
    const { models } = await this.open(agent);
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
    const conversation = await this.configure(
      await this.open(agent),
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
    const { harness } = await this.open(agent);

    return prepareReply(harness, agent.id, replyTo, text);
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
    const record = await this.open(agent);
    const files = options.files ?? [];
    const blocks = modelBlocks(files);
    const prepared = options.input ?? { modelContent: text, data: { text } };
    const conversation = await this.configure(record, agent, conversationId);
    const model = record.models.getModel(agent.provider, agent.model);

    assertImageSupport(agent, model, blocks);

    const draft = {
      type: "input" as const,
      content: inputContent(prepared.modelContent, blocks),
      entry: {
        kind: MESSAGE_ENTRY,
        data: {
          ...prepared.data,
          ...entryMetadata(
            requestId,
            options.origin,
            files.map((item) => item.file),
          ),
        },
      },
    };

    const submission = await conversation.submit(
      requestId === undefined ? draft : { ...draft, requestId },
      BACKGROUND_CONTEXT,
    );

    return String(submission.id);
  }

  async recordBotMessage(
    agent: Agent,
    conversationId: string,
    event: BotMessageEvent,
    requestId: string,
  ) {
    await this.record(agent, conversationId, requestId, {
      kind: BOT_MESSAGE_ENTRY,
      data: { ...event, timestamp: Date.now() },
    });
  }

  private async record(
    agent: Agent,
    conversationId: string,
    requestId: string,
    entry: { kind: string; data: JsonValue },
  ) {
    const conversation = await (
      await this.open(agent)
    ).harness.conversation(
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    if (!conversation) {
      throw new Error("Conversation not found");
    }
    await conversation.submit(
      { type: "write", requestId, entry },
      BACKGROUND_CONTEXT,
    );
  }

  async attachment(agent: Agent, entryId: string, index: number) {
    const { harness } = await this.open(agent);

    return readAttachment(harness, agent.id, entryId, index);
  }

  async wait(
    submissionId: string,
    agent: Agent,
    context: PiContext = BACKGROUND_CONTEXT,
  ) {
    const submission = await (
      await this.open(agent)
    ).harness.submission(numericId(submissionId), context);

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
    const { harness } = await this.open(agent);

    const conversation = await harness.conversation(
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    if (!conversation) {
      throw new Error("Conversation not found");
    }

    const transcript = options.own
      ? await readConversationTranscript(
          harness,
          agent.id,
          conversation.id,
          options,
        )
      : await readTranscript(harness, agent.id, options);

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
    const { harness } = await this.open(agent);

    const page = await this.visible(harness, options, () =>
      readTranscript(harness, agent.id, options),
    );

    return {
      ...page,
      messages: await this.currentFiles(agent.id, page.messages),
    };
  }

  async conversationHistory(
    agent: Agent,
    conversationId: string,
    options: HistoryOptions = {},
  ) {
    const { harness } = await this.open(agent);

    return this.visible(
      harness,
      options,
      () =>
        readConversationTranscript(
          harness,
          agent.id,
          localConversationId(agent.id, conversationId),
          options,
        ),
      false,
    );
  }

  private async visible(
    harness: Harness,
    options: HistoryOptions,
    read: () => Promise<TranscriptPage>,
    hideActive = true,
  ) {
    const transcript = await read();

    if (options.includeActiveAssistant) {
      return transcript;
    }

    if (!hideActive) {
      return {
        ...transcript,
        messages: hideIncompleteAssistant(transcript.messages),
      };
    }

    const chat = await harness.root(BACKGROUND_CONTEXT);

    return {
      ...transcript,
      messages: await visibleMessages(harness, chat.id, transcript.messages),
    };
  }

  async response(
    agent: Agent,
    conversationId: string,
    submissionId: string,
  ): Promise<Array<string>> {
    const turn = await this.settledTurn(agent, conversationId, submissionId);

    if (!turn) {
      return [];
    }

    return readResponse(turn.conversation, turn.entry);
  }

  async watch(
    agent: Agent,
    conversationId: string,
    callback: RuntimeWatch,
    options: SnapshotOptions = {},
  ): Promise<() => Promise<void>> {
    const stream = await watchEvents(
      (await this.open(agent)).harness,
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    try {
      await callback(await this.snapshot(agent, conversationId, options));
      stream.start(async () =>
        callback(await this.snapshot(agent, conversationId, options)),
      );

      return async () => {
        await stream.stop();
      };
    } catch (error) {
      await stream.stop();
      throw error;
    }
  }

  async jobs(agent: Agent, kind: JobKindName) {
    const { harness } = await this.open(agent);

    return (await listJobs(harness, kind)).map((job) => ({
      ...job,
      conversationId: formatEntryId(agent.id, Number(job.conversationId)),
    }));
  }

  private async job(agent: Agent, kind: JobKindName, name: string) {
    const { harness } = await this.open(agent);

    const job = (await listJobs(harness, kind)).find(
      (each) => each.name === name,
    );

    if (!job) {
      throw new NotFound({
        message: `${jobKindTitle(JOB_KINDS[kind])} not found`,
      });
    }

    return { harness, job };
  }

  async jobHistory(
    agent: Agent,
    kind: JobKindName,
    name: string,
    options: HistoryOptions = {},
  ) {
    const { harness, job } = await this.job(agent, kind, name);

    const read = (page: PageOptions) =>
      this.visible(
        harness,
        options,
        () =>
          readConversationTranscript(
            harness,
            agent.id,
            job.conversationId,
            page,
          ),
        false,
      );

    return projectJobPage(await read(options), options.before, (before) =>
      read({ limit: 200, before }),
    );
  }

  async stopJob(agent: Agent, kind: JobKindName, name: string): Promise<void> {
    const { harness, job } = await this.job(agent, kind, name);

    await (
      await harness.conversation(job.conversationId, BACKGROUND_CONTEXT)
    )?.abort(BACKGROUND_CONTEXT);
  }

  async abort(agent: Agent, conversationId: string): Promise<void> {
    const conversation = await (
      await this.open(agent)
    ).harness.conversation(
      localConversationId(agent.id, conversationId),
      BACKGROUND_CONTEXT,
    );

    await conversation?.abort(BACKGROUND_CONTEXT);
  }

  deleteAgent(agentId: string) {
    return this.records.delete(agentId);
  }

  close() {
    return this.records.close();
  }
}

export type AgentRuntimeService = Pick<AgentRuntime, keyof AgentRuntime>;

export class BotRuntime extends Context.Service<
  BotRuntime,
  AgentRuntimeService
>()("crumble/bots/BotRuntime") {
  static layer(
    dataDir: string,
    options: Pick<RuntimeCallbacks, "env" | "workspaceAvailable"> = {},
  ) {
    return Layer.effect(
      BotRuntime,
      Effect.gen(function* () {
        const agents = yield* AgentRepository;
        const settings = yield* SettingsRepository;
        const extensions = yield* BotExtensions;
        const models = yield* ProviderModels;
        const skillLibrary = yield* BotSkills;
        const library = yield* Library;
        const fileStore = yield* FileStore;
        const callbacks: RuntimeCallbacks = {
          ...options,
          models,
          skillLibrary,
          library,
          validateFiles: (agentId, ids) =>
            library.validate({ kind: "bot", agentId }, ids),
          resolveFiles: (agentId, ids) =>
            resolveMessageFiles(
              library,
              fileStore,
              { kind: "bot", agentId },
              ids,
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
          writeProfile: async (id, patch, revision) => {
            const result = await Effect.runPromise(
              agents.update(id, patch, revision).pipe(Effect.result),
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
