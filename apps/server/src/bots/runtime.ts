import { projectJobPage } from "./job-history";
import {
  BOT_MESSAGE_ENTRY,
  CALL_ENTRY,
  contentText,
  MESSAGE_ENTRY,
} from "../transcript/entries";
import type { CallEventData } from "../transcript/entries";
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
  DocumentReader,
  SubmissionId,
  Tx,
  EnvTarget,
  Extension,
  LiveState,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { Context, Effect, Layer, Predicate } from "effect";
import {
  JOB_KNOWLEDGE_EXTENSION,
  defineJobKind,
  mergeTurnWork,
  modelRef,
} from "../jobs/jobs";
import type { JobKind, TurnWork } from "../jobs/jobs";
import { JOB_KINDS, jobKindTitle } from "../shared/job-kinds";
import type { JobKindName } from "../shared/job-kinds";
import type { Agent } from "../contract/agents";
import {
  formatEntryId,
  localConversationId,
  parseEntryId,
  positiveId,
  submissionIdOf,
} from "../shared/entry-ids";
import { HarnessFiles } from "../shared/harness-files";
import { isCallOnly } from "../shared/chat-only";
import type { defineAnchorTask } from "../shared/anchor-task";
import { ProviderModels } from "../providers/providers";
import { memoryExtension } from "../memory/memory-tool";
import { avatarExtension } from "./avatar-tool";
import type { AvatarStore } from "./avatar-tool";
import type { MemoryStore } from "../memory/memory-tool";
import { SettingsRepository } from "../shared/settings-repository";
import { AgentRepository } from "../bot-store/agent-repository";
import { BotExtensions } from "../bot-ports/bot-extensions";
import { CHAT_STYLE } from "../bot-ports/conversation-kind";
import type {
  BotTool,
  ConversationKind,
  ConversationStyle,
} from "../bot-ports/conversation-kind";
import {
  clockInstructions,
  conversationInstructions,
  jobKnowledge,
} from "./prompts";
import { SkillReads, skillTool } from "../skills/skill-library";
import { BotSkills } from "../skills/skills";
import { skillManageTool } from "../skills/skill-manage";
import { FileStore } from "../files/file-store";
import { Library } from "../files/library";
import { libraryExtension } from "../files/library-tool";
import { modelBlocks, resolveMessageFiles } from "../files/message-files";
import type { MessageFile, ResolvedFile } from "../files/message-files";
import { BOT_TOOL } from "../contract/tools";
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
import { readsImages } from "../shared/attachment-rules";
import { BotWorkspaces } from "../workspaces/workspace";
import { McpServerRepository } from "../integrations/mcp-server-repository";
import { mcpTokenKey } from "../integrations/mcp-oauth";
import { Secrets, secretText } from "../secrets/secrets";
import { AxonAgentRuntime } from "../axon/axon-agent-runtime";
import type { McpServerInput } from "../axon/mcp-guard";

export const OWNER_TIMEZONE = "owner-timezone";

export type RuntimeMode = "axon" | "pi";

export function resolveRuntimeMode(
  env: Record<string, string | undefined> = process.env,
): RuntimeMode {
  const configured = env["CRUMBLE_RUNTIME"]?.trim().toLowerCase();

  if (configured === "axon") {
    return "axon";
  }

  if (configured === "pi") {
    return "pi";
  }

  if (env["CRUMBLE_AXON_BIN"]?.trim()) {
    return "axon";
  }

  return "pi";
}

export type RuntimeCallbacks = MemoryStore &
  AvatarStore & {
    models: Models;
    currentAgent: (agent: Agent) => Agent | null;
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
    jobExtensions: (
      agent: Agent,
    ) => Array<Extension> | Promise<Array<Extension>>;
    conversationKinds: () => Array<ConversationKind>;
    env: (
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
  memory: BotTool;
  avatar: BotTool;
  skill: BotTool;
  skillManage: BotTool;
  library: BotTool;
  memoryExtension: Extension;
  skillExtension: Extension;
  libraryExtension: Extension;
  kinds: Array<ConversationKind>;
  jobKnowledgeExtension: Extension;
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

const JOB_READERS: Record<JobKindName, JobKind> = {
  coding: defineJobKind(JOB_KINDS.coding),
  desktop: defineJobKind(JOB_KINDS.desktop),
};

const isJobKind = (kind: string): kind is JobKindName =>
  Object.hasOwn(JOB_READERS, kind);

function numericId(value: string): SubmissionId {
  const id = positiveId(value);

  if (id === undefined) {
    throw new Error("Invalid durable record ID");
  }

  return submissionIdOf(id);
}

async function styleOf(
  kinds: Array<ConversationKind>,
  reader: DocumentReader,
  conversationId: ConversationId,
  context: PiContext,
): Promise<ConversationStyle> {
  for (const kind of kinds) {
    const style = await kind.recognize(reader, conversationId, context);

    if (style) {
      return style;
    }
  }

  return CHAT_STYLE;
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

async function ensureAgentModels(models: Models, agent: Agent) {
  await ensureModel(models, agent);

  if (agent.desktopModel) {
    await ensureModel(models, agent.desktopModel);
  }
}

class PiAgentRuntime {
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

  private async extensionsOf(agent: Agent) {
    const next = await this.callbacks.extensions(agent);

    const installed = [...next, ...(await this.callbacks.jobExtensions(agent))];

    return { next, installed };
  }

  private libraryTools(agent: Agent) {
    return libraryExtension({
      agent,
      library: this.callbacks.library,
      libraries: () => [{ kind: "bot", agentId: agent.id }],
      workspace:
        agent.tools.includes(BOT_TOOL.coding) ||
        agent.tools.includes(BOT_TOOL.desktop),
    });
  }

  private toolExtensions(agent: Agent, snapshots: Map<ConversationId, Agent>) {
    const { tool: memory, extension: memoryTools } = memoryExtension(
      agent,
      this.callbacks,
      this.callbacks.currentAgent,
      (conversationId) => snapshots.get(conversationId) ?? agent,
    );

    const { tool: avatar, extension: avatarTools } = avatarExtension(
      agent,
      this.callbacks,
      this.callbacks.currentAgent,
      (conversationId) => snapshots.get(conversationId) ?? agent,
    );
    const { skill, skillManage } = this.skillTools(agent);

    const registry = createRegistry();

    const skillExtension = defineExtension({
      name: "skills",
      tools: [skill, skillManage],
    });

    registry.install(avatarTools);
    registry.install(memoryTools);
    registry.install(skillExtension);
    const library = this.libraryTools(agent);
    const libraryTool = library.tools?.[0];

    if (!libraryTool) {
      throw new Error("Library tool is missing");
    }
    registry.install(library);

    return {
      memory,
      avatar,
      skill,
      skillManage,
      memoryExtension: memoryTools,
      skillExtension,
      library: libraryTool,
      libraryExtension: library,
      registry,
    };
  }

  private jobKnowledgeExtensionOf(
    skill: BotTool,
    choices: HarnessRecord["choices"],
  ) {
    return defineExtension({
      name: JOB_KNOWLEDGE_EXTENSION,
      tools: [skill, ...(this.libraryTools(choices.agent).tools ?? [])],
      sections: [
        {
          key: "bot_knowledge",
          render: async () => {
            const current = choices.agent;

            return jobKnowledge(
              current.instructions,
              await this.availableSkills(current),
              current.memory,
            );
          },
        },
      ],
    });
  }

  private openHarness(
    storage: Parameters<typeof Harness.open>[0],
    parts: Pick<HarnessRecord, "registry" | "kinds" | "choices">,
  ) {
    const { registry, kinds, choices } = parts;
    const configuredModels = inferenceModels(this.callbacks.models, choices);

    return Harness.open(
      storage,
      {
        models: configuredModels,
        registry,
        env: async (target, context) =>
          (await styleOf(kinds, target.read, target.conversationId, context))
            .noEnvironment
            ? undefined
            : this.callbacks.env(choices.agent, target, context),
      },
      BACKGROUND_CONTEXT,
    );
  }

  private async openRecord(
    agent: Agent,
    storage: Parameters<typeof Harness.open>[0],
  ): Promise<HarnessRecord> {
    const { models } = this.callbacks;
    const snapshots = new Map<ConversationId, Agent>();
    const tools = this.toolExtensions(agent, snapshots);
    const { registry } = tools;

    const kinds = this.callbacks.conversationKinds();

    for (const kind of kinds) {
      registry.install(kind.extension);
    }
    const choices = { agent };

    const jobKnowledgeExtension = this.jobKnowledgeExtensionOf(
      tools.skill,
      choices,
    );

    registry.install(jobKnowledgeExtension);

    const { installed: extensions } = await this.extensionsOf(agent);

    for (const extension of extensions) {
      registry.install(extension);
    }

    const harness = await this.openHarness(storage, {
      registry,
      kinds,
      choices,
    });

    if (agent.enabled) {
      harness.resume();
    }

    return {
      ...tools,
      snapshots,
      harness,
      models,
      choices,
      jobKnowledgeExtension,
      kinds,
      extensions,
    };
  }

  private async installExtensions(record: HarnessRecord, agent: Agent) {
    const { next, installed } = await this.extensionsOf(agent);

    for (const previous of record.extensions) {
      if (!installed.some((extension) => extension.name === previous.name)) {
        record.registry.uninstall(previous);
      }
    }

    for (const extension of installed) {
      record.registry.install(extension);
    }
    record.extensions = installed;

    return next;
  }

  private async availableSkills(agent: Agent) {
    return Effect.runPromise(this.callbacks.skillLibrary.available(agent));
  }

  private conversationParts(
    record: HarnessRecord,
    agent: Agent,
    skillCount: number,
    offered: Array<Extension>,
  ) {
    return {
      memory: agent.tools.includes(BOT_TOOL.memory) ? [record.memory] : [],
      avatar: record.avatar,
      skill: skillCount > 0 ? [record.skill] : [],
      skillManage: record.skillManage,
      library: record.library,
      memoryExtension: record.memoryExtension,
      skillExtension: record.skillExtension,
      libraryExtension: record.libraryExtension,
      offered,
    };
  }

  private async styleFor(
    record: HarnessRecord,
    agent: Agent,
    localId: ConversationId,
  ) {
    const style = await styleOf(
      record.kinds,
      record.harness,
      localId,
      BACKGROUND_CONTEXT,
    );

    const model = style.model?.(agent);

    if (model) {
      await ensureModel(record.models, model);
    }

    return { style, model };
  }

  private async configure(
    record: HarnessRecord,
    agent: Agent,
    conversationId: string,
  ) {
    record.choices.agent = agent;

    await ensureAgentModels(record.models, agent);
    const offered = await this.installExtensions(record, agent);

    const localId = localConversationId(agent.id, conversationId);
    const { style, model } = await this.styleFor(record, agent, localId);
    const skills = await this.availableSkills(agent);

    const parts = this.conversationParts(record, agent, skills.length, offered);

    const tools = style.tools(parts);

    const conversation = await record.harness.conversation(
      localId,
      BACKGROUND_CONTEXT,
    );

    if (!conversation) {
      throw new Error("Conversation not found");
    }
    record.snapshots.set(localId, agent);
    const clock = clockInstructions(this.callbacks.ownerTimezone);

    await conversation.configure(
      {
        model: modelRef(model ?? agent),
        thinkingLevel: agent.inference?.thinkingLevel ?? "off",
        extensions: style.extensions?.(parts) ?? {
          remove: [record.jobKnowledgeExtension, ...offered.filter(isCallOnly)],
        },
        instructions: conversationInstructions(
          agent,
          skills,
          agent.memory,
          style.prompt ?? {},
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

  async openAnchored(
    agent: Agent,
    anchor: ReturnType<typeof defineAnchorTask>,
    init: (tx: Tx, id: ConversationId) => Promise<void>,
  ): Promise<string> {
    const record = await this.open(agent);
    const root = await record.harness.root(BACKGROUND_CONTEXT);

    const id = await root.commit(async (tx) => {
      const taskId = await tx.createTask(anchor, null, {
        ownership: { kind: "conversation" },
        background: true,
      });

      const child = await tx.createConversation({
        ownership: { kind: "task", taskId },
      });

      await init(tx, child.id);

      return child.id;
    }, BACKGROUND_CONTEXT);

    const reference = formatEntryId(agent.id, Number(id));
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

  async recordCallEvent(
    agent: Agent,
    conversationId: string,
    event: CallEventData,
    requestId: string,
  ) {
    await this.record(agent, conversationId, requestId, {
      kind: CALL_ENTRY,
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

  async jobs(agent: Agent, kind: JobKindName) {
    const { harness } = await this.open(agent);
    const root = await harness.root(BACKGROUND_CONTEXT);

    return (await JOB_READERS[kind].list(harness, root.id)).map((job) => ({
      name: job.name,
      conversationId: formatEntryId(agent.id, Number(job.conversationId)),
      status: job.status,
      ...(job.model && { model: job.model }),
      ...(job.usage && { usage: job.usage }),
      ...(job.question && { question: job.question }),
    }));
  }

  async jobNeed(agent: Agent) {
    const { harness } = await this.open(agent);
    const root = await harness.root(BACKGROUND_CONTEXT);

    const found = await Promise.all(
      Object.values(JOB_READERS).map((kind) => kind.activity(harness, root.id)),
    );

    return found.includes("question")
      ? ("question" as const)
      : found.find((need) => need === "working");
  }

  async answerJob(
    agent: Agent,
    kind: string,
    answer: { name: string; questionId: string; text: string; by?: string },
  ) {
    if (!isJobKind(kind)) {
      return false;
    }
    const { harness } = await this.open(agent);
    const root = await harness.root(BACKGROUND_CONTEXT);

    return JOB_READERS[kind].answer(harness, root.id, {
      agentId: agent.id,
      ...answer,
    });
  }

  async turnWork(
    agent: Agent,
    submissionId: string,
  ): Promise<TurnWork | undefined> {
    const { harness } = await this.open(agent);
    const root = await harness.root(BACKGROUND_CONTEXT);

    return mergeTurnWork(
      (
        await Promise.all(
          Object.values(JOB_READERS).map((kind) =>
            kind.turnWork(harness, root.id, submissionId),
          ),
        )
      ).filter((work) => work !== undefined),
    );
  }

  async jobHistory(
    agent: Agent,
    kind: JobKindName,
    name: string,
    options: HistoryOptions = {},
  ) {
    const { harness } = await this.open(agent);
    const root = await harness.root(BACKGROUND_CONTEXT);

    const job = (await JOB_READERS[kind].list(harness, root.id)).find(
      (each) => each.name === name,
    );

    if (!job) {
      throw new NotFound({
        message: `${jobKindTitle(JOB_KINDS[kind])} not found`,
      });
    }

    const page = await this.visible(
      harness,
      options,
      () =>
        readConversationTranscript(
          harness,
          agent.id,
          job.conversationId,
          options,
        ),
      false,
    );

    return projectJobPage(page, options.before, (before) =>
      this.visible(
        harness,
        {},
        () =>
          readConversationTranscript(harness, agent.id, job.conversationId, {
            limit: 200,
            before,
          }),
        false,
      ),
    );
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

const piAgentCores = new WeakMap<AgentRuntime, PiAgentRuntime>();

function coreOf(runtime: AgentRuntime): PiAgentRuntime {
  const core = piAgentCores.get(runtime);

  if (!core) {
    throw new Error("AgentRuntime is not initialized");
  }

  return core;
}

export class AgentRuntime {
  constructor(dataDir: string, callbacks: RuntimeCallbacks) {
    piAgentCores.set(this, new PiAgentRuntime(dataDir, callbacks));
  }

  validateFiles(agentId: string, ids: ReadonlyArray<string>) {
    return coreOf(this).validateFiles(agentId, ids);
  }

  resolveFiles(agentId: string, ids: ReadonlyArray<string>) {
    return coreOf(this).resolveFiles(agentId, ids);
  }

  documents(agent: Agent) {
    return coreOf(this).documents(agent);
  }

  usage(agent: Agent) {
    return coreOf(this).usage(agent);
  }

  openChat(agent: Agent) {
    return coreOf(this).openChat(agent);
  }

  openAnchored(
    agent: Agent,
    anchor: ReturnType<typeof defineAnchorTask>,
    init: (tx: Tx, id: ConversationId) => Promise<void>,
  ) {
    return coreOf(this).openAnchored(agent, anchor, init);
  }

  contextWindow(agent: Agent, choice: Pick<Agent, "provider" | "model">) {
    return coreOf(this).contextWindow(agent, choice);
  }

  settledTurn(agent: Agent, conversationId: string, submissionId: string) {
    return coreOf(this).settledTurn(agent, conversationId, submissionId);
  }

  acceptsImages(agent: Agent) {
    return coreOf(this).acceptsImages(agent);
  }

  complete(
    agent: Agent,
    systemPrompt: string,
    text: string,
    signal?: AbortSignal,
  ) {
    return coreOf(this).complete(agent, systemPrompt, text, signal);
  }

  compact(agent: Agent, conversationId: string) {
    return coreOf(this).compact(agent, conversationId);
  }

  prepareInput(agent: Agent, text: string, replyTo: string | undefined) {
    return coreOf(this).prepareInput(agent, text, replyTo);
  }

  submit(
    agent: Agent,
    conversationId: string,
    text: string,
    requestId?: string,
    options?: {
      input?: PreparedInput | undefined;
      origin?: InputOrigin;
      files?: Array<ResolvedFile> | undefined;
    },
  ) {
    return coreOf(this).submit(agent, conversationId, text, requestId, options);
  }

  recordBotMessage(
    agent: Agent,
    conversationId: string,
    event: BotMessageEvent,
    requestId: string,
  ) {
    return coreOf(this).recordBotMessage(
      agent,
      conversationId,
      event,
      requestId,
    );
  }

  recordCallEvent(
    agent: Agent,
    conversationId: string,
    event: CallEventData,
    requestId: string,
  ) {
    return coreOf(this).recordCallEvent(
      agent,
      conversationId,
      event,
      requestId,
    );
  }

  attachment(agent: Agent, entryId: string, index: number) {
    return coreOf(this).attachment(agent, entryId, index);
  }

  wait(
    submissionId: string,
    agent: Agent,
    context: PiContext = BACKGROUND_CONTEXT,
  ) {
    return coreOf(this).wait(submissionId, agent, context);
  }

  snapshot(agent: Agent, conversationId: string, options?: SnapshotOptions) {
    return coreOf(this).snapshot(agent, conversationId, options);
  }

  history(agent: Agent, options?: HistoryOptions) {
    return coreOf(this).history(agent, options);
  }

  jobs(agent: Agent, kind: JobKindName) {
    return coreOf(this).jobs(agent, kind);
  }

  jobNeed(agent: Agent) {
    return coreOf(this).jobNeed(agent);
  }

  answerJob(
    agent: Agent,
    kind: string,
    answer: { name: string; questionId: string; text: string; by?: string },
  ) {
    return coreOf(this).answerJob(agent, kind, answer);
  }

  turnWork(agent: Agent, submissionId: string) {
    return coreOf(this).turnWork(agent, submissionId);
  }

  jobHistory(
    agent: Agent,
    kind: JobKindName,
    name: string,
    options?: HistoryOptions,
  ) {
    return coreOf(this).jobHistory(agent, kind, name, options);
  }

  conversationHistory(
    agent: Agent,
    conversationId: string,
    options?: HistoryOptions,
  ) {
    return coreOf(this).conversationHistory(agent, conversationId, options);
  }

  response(agent: Agent, conversationId: string, submissionId: string) {
    return coreOf(this).response(agent, conversationId, submissionId);
  }

  watch(
    agent: Agent,
    conversationId: string,
    callback: RuntimeWatch,
    options?: SnapshotOptions,
  ) {
    return coreOf(this).watch(agent, conversationId, callback, options);
  }

  abort(agent: Agent, conversationId: string) {
    return coreOf(this).abort(agent, conversationId);
  }

  deleteAgent(agentId: string) {
    return coreOf(this).deleteAgent(agentId);
  }

  close() {
    return coreOf(this).close();
  }
}

export class BotRuntime extends Context.Service<BotRuntime, AgentRuntime>()(
  "crumble/bots/BotRuntime",
) {
  static layer(
    dataDir: string,
    options: Pick<
      RuntimeCallbacks,
      "jobExtensions" | "conversationKinds" | "env"
    >,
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
        const workspaces = yield* BotWorkspaces;
        const mcpRepo = yield* McpServerRepository;
        const secrets = yield* Secrets;
        const readSecret = secretText(secrets);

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
          readMemory: (agentId) =>
            Effect.runPromise(
              agents
                .get(agentId)
                .pipe(Effect.map((agent) => agent?.memory ?? "")),
            ),
          writeAvatar: async (agentId, avatar, expectedProfileRevision) => {
            const result = await Effect.runPromise(
              agents.update(agentId, { avatar }, expectedProfileRevision).pipe(
                Effect.match({
                  onFailure: (error) => ({ error }),
                  onSuccess: (agent) => ({ agent }),
                }),
              ),
            );
            if ("error" in result) {
              throw result.error;
            }
            return result.agent;
          },
          writeMemory: async (agentId, content, expectedProfileRevision) => {
            const result = await Effect.runPromise(
              agents.setMemory(agentId, content, expectedProfileRevision).pipe(
                Effect.match({
                  onFailure: (error) => ({ error }),
                  onSuccess: () => ({}),
                }),
              ),
            );
            if ("error" in result) {
              throw result.error;
            }
          },
        };

        const mode = resolveRuntimeMode(process.env);

        return yield* Effect.acquireRelease(
          Effect.sync((): AgentRuntime => {
            if (mode === "axon") {
              return new AxonAgentRuntime(dataDir, callbacks, {
                axonBin: process.env["CRUMBLE_AXON_BIN"]?.trim() || undefined,
                workspaces,
                mcpServers: async (agent) => {
                  const allRegistered = await Effect.runPromise(mcpRepo.list);
                  const trustedUrls = allRegistered
                    .filter((server) => server.enabled)
                    .map((server) => server.url);
                  const servers: Array<McpServerInput> = [];

                  for (const serverId of agent.mcpServers) {
                    const server = await Effect.runPromise(
                      mcpRepo.usable(agent.id, serverId),
                    );
                    if (!server) {
                      continue;
                    }
                    const token = await Effect.runPromise(
                      readSecret(mcpTokenKey(server.id)),
                    );
                    const entry: McpServerInput = {
                      name: server.name,
                      url: server.url,
                    };
                    if (token) {
                      entry.token = token;
                    }
                    servers.push(entry);
                  }

                  return { servers, trustedUrls };
                },
              });
            }

            return new AgentRuntime(dataDir, callbacks);
          }),
          (runtime) => Effect.promise(() => runtime.close()),
        );
      }),
    );
  }
}
