import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { Context as PiContext } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createRegistry } from "@earendil-works/pi-durable";
import type { defineTool } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Extension,
  PromptInput,
  SettledSubmissionRecord,
  TaskId,
  ToolExecutionApi,
  UsageState,
} from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { z } from "zod";
import { projectJobPage } from "../bots/job-history";
import { clockInstructions, conversationPromptParts } from "../bots/prompts";
import type {
  PreparedInput,
  RuntimeCallbacks,
  RuntimeSnapshot,
  RuntimeWatch,
  SnapshotOptions,
} from "../bots/runtime";
import { unreadableImages } from "../bots/runtime";
import type { Agent } from "../contract/agents";
import type { transcriptBlock } from "../contract/api-responses";
import { ASK_OWNER_TOOL_NAME, JOB_FAILURE_EVENT } from "../contract/tools";
import { libraryExtension } from "../files/library-tool";
import { modelBlocks } from "../files/message-files";
import type { MessageFile, ResolvedFile } from "../files/message-files";
import { CODING_JOBS, DESKTOP_JOBS } from "../jobs/job-instructions";
import type { Workspaces } from "../workspaces/workspace";
import type { JobAnswer, JobAsked, TurnWork } from "../jobs/job-types";
import { jobReportRequest } from "../shared/request-ids";
import { clip, MESSAGE_PREVIEW_CHARS } from "../shared/limits";
import { profileFileTools } from "../bots/profile-file-tools";
import { SOMA_TOKEN_ENV, SOMA_URL_ENV } from "../providers/soma/client";
import { readsImages } from "../shared/attachment-rules";
import {
  durableId,
  entryIdOf,
  formatEntryId,
  formatMessageId,
  localConversationId,
  parseEntryRef,
  submissionIdOf,
} from "../shared/entry-ids";
import { InvalidInput, NotFound } from "../shared/errors";
import { JOB_KINDS, jobKindTitle } from "../shared/job-kinds";
import type { JobKindName } from "../shared/job-kinds";
import { SkillReads, skillTool } from "../skills/skill-library";
import type { SkillToolContext } from "../skills/skill-library";
import { skillManageTool } from "../skills/skill-manage";
import {
  ASSISTANT_ENTRY,
  BOT_MESSAGE_ENTRY,
  botMessage,
  JOB_QUESTION_ENTRY,
  MESSAGE_ENTRY,
  messageOrigin,
  USER_ENTRY,
} from "../transcript/entries";
import type { InputOrigin } from "../transcript/origins";
import { jobQuestionMessages } from "../transcript/transcript";
import { replyInput } from "./reply-context";
import type {
  BotMessageEvent,
  PageOptions,
  TranscriptMessage,
  TranscriptPage,
} from "../transcript/transcript";
import { AbortTracker } from "./abort-tracker";
import { SubmissionIndex } from "./submission-index";
import { TurnEnds } from "./turn-end";
import {
  readToolRecord,
  withToolRecords,
  writeToolRecord,
} from "./tool-records";
import type { ToolRecord } from "./tool-records";
import { AxonJobManager } from "./axon-jobs";
import type { AxonJobRecord, AxonJobRunner } from "./axon-jobs";
import { startLocalSomaBridge } from "./local-soma-bridge";
import type { LocalSomaBridge } from "./local-soma-bridge";
import {
  AxonConversationSession,
  GUEST_WORKSPACE_BUILTINS,
  defaultBuiltinsForGuest,
} from "./conversation-session";
import type {
  AxonClientTool,
  AxonGuestInput,
  AxonModelBackend,
} from "./conversation-session";
import type { WorkspaceToolHookTarget } from "./guest-bridge";
import { AxonRpcProtocolError } from "./rpc-client";
import type { McpServerInput } from "./mcp-guard";
import type {
  RpcBlock,
  RpcClientToolResultBlock,
  RpcClientToolResultPayload,
  RpcHistoryEntry,
  RpcImageInput,
  RpcNotification,
  RpcOperationFinishedNotification,
  RpcToolDeclaration,
  RpcUsage,
} from "./rpc-client";
import { prepareConversationStorage } from "./storage";

type BotTool = ReturnType<typeof defineTool>;

type HistoryOptions = PageOptions & {
  includeActiveAssistant?: boolean | undefined;
};

type TranscriptBlock = z.infer<typeof transcriptBlock>;

type InferenceOptions = {
  temperature?: number;
  maxTokens?: number;
};

export type AxonMcpServerConfig = {
  servers: Array<McpServerInput>;
  trustedUrls: Array<string>;
};

export type AxonAgentRuntimeOptions = {
  axonBin?: string | undefined;
  cwd?: string | undefined;
  backend?:
    | AxonModelBackend
    | ((
        agent: Agent,
        models: Models,
      ) => Promise<AxonModelBackend> | AxonModelBackend)
    | undefined;
  workspaces?:
    | (WorkspaceToolHookTarget & { env?: Workspaces["env"] })
    | undefined;
  guest?:
    | AxonGuestInput
    | ((agent: Agent) => AxonGuestInput | undefined)
    | undefined;
  mcpServers?:
    | ((agent: Agent) => Promise<AxonMcpServerConfig> | AxonMcpServerConfig)
    | undefined;
  idleTimeoutMs?: number | undefined;
  shutdownTimeoutMs?: number | undefined;
  helloTimeoutMs?: number | undefined;
  onSyncError?: ((error: unknown) => void) | undefined;
};

type ActiveSessionEntry = {
  conversationId: string;
  agentId: string;
  storageDir: string;
  session: AxonConversationSession;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  activeOperationId: string | null;
  unsubscribe: () => void;
};

type TrackedSubmission = {
  seq: number;
  agentId: string;
  conversationId: string;
  operationId: string | null;
  requestId: string | undefined;
  assistantTexts: Array<string>;
  promise: Promise<SettledSubmissionRecord>;
};

const SESSION_ID_FILE = "session-id";
const MAX_HISTORY_BYTES = 256 * 1024;

const jsonRecordSchema = z.record(z.string(), z.json());
const unknownRecordSchema = z.record(z.string(), z.unknown());

const messageFileSchema: z.ZodType<MessageFile> = z.union([
  z.object({
    id: z.string(),
    deleted: z.literal(true),
  }),
  z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number(),
  }),
]);

const messageMetadataSchema = z
  .object({
    text: z.string().optional(),
    requestId: z.string().optional(),
    timestamp: z.number().optional(),
    replyTo: z.string().optional(),
    replyPreview: z.string().optional(),
    jobFailure: z.string().optional(),
    origin: z.unknown().optional(),
    files: z.array(messageFileSchema).optional(),
  })
  .passthrough();

const toolOutputBlockSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image"),
    data: z.string(),
    mimeType: z.string().optional(),
  }),
]);

const toolOutputResultSchema = z.object({
  output: z.array(z.unknown()),
  isError: z.boolean().optional(),
});

const EXCERPT_MESSAGES = 12;
const EXCERPT_CHARS = 8000;

const askOwnerArgsSchema = z.object({
  question: z.string().min(1).max(4000),
  options: z.array(z.string().min(1).max(200)).min(2).max(6).optional(),
  multiple: z.boolean().optional(),
});

const jobToolArgsSchema = z.object({
  action: z.enum(["start", "send", "stop", "status"]),
  name: z.string().optional(),
  message: z.string().optional(),
});

type MappedRpcBlocks = {
  text: string;
  transcriptBlocks: Array<TranscriptBlock>;
};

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

function supportedThinking(
  model: { reasoning?: boolean } | undefined,
  level: string | undefined,
): string {
  return model?.reasoning === false ? "off" : (level ?? "off");
}

async function ensureModel(
  models: Models,
  choice: Pick<Agent, "provider" | "model">,
): Promise<void> {
  if (!models.getModel(choice.provider, choice.model)) {
    await models.refresh({ providers: [choice.provider] });
  }
}

function assertImageSupport(
  agent: Agent,
  model: { input?: ReadonlyArray<string> } | undefined,
  blocks: ReturnType<typeof modelBlocks>,
): void {
  if (blocks.some((item) => item.type === "image") && !readsImages(model)) {
    throw new InvalidInput({ message: unreadableImages(agent) });
  }
}

function modelUsageOf(usage: RpcUsage): UsageState["models"][string] {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cache_read,
    cacheWrite: usage.cache_write,
    totalTokens:
      usage.input + usage.output + usage.cache_read + usage.cache_write,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: usage.cost,
    },
  };
}

function isGuestBuiltin(name: string): boolean {
  return (GUEST_WORKSPACE_BUILTINS as ReadonlyArray<string>).includes(name);
}

const AXON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
]);

function axonSchema(node: unknown): RpcToolDeclaration["parameters"] {
  const parsed = jsonRecordSchema.safeParse(node);
  if (!parsed.success) {
    return {};
  }
  const {
    type,
    properties,
    items,
    required,
    enum: values,
    ...rest
  } = parsed.data;
  const out: RpcToolDeclaration["parameters"] = { ...rest };
  const named = (Array.isArray(type) ? type : [type]).find(
    (entry) => typeof entry === "string" && AXON_SCHEMA_TYPES.has(entry),
  );
  if (named !== undefined) {
    out["type"] = named;
  }
  const fields = jsonRecordSchema.safeParse(properties);
  if (fields.success) {
    out["properties"] = Object.fromEntries(
      Object.entries(fields.data).map(([key, value]) => [
        key,
        axonSchema(value),
      ]),
    );
  }
  if (items !== undefined) {
    out["items"] = axonSchema(items);
  }
  if (Array.isArray(required)) {
    out["required"] = required.filter((key) => typeof key === "string");
  }
  if (Array.isArray(values)) {
    out["enum"] = values;
  }
  return out;
}

function toJsonParameters(
  parameters: unknown,
): RpcToolDeclaration["parameters"] {
  try {
    const schema = axonSchema(structuredClone(parameters ?? {}));
    if (schema["type"] === "object") {
      return schema;
    }
  } catch {}
  return { type: "object", properties: {} };
}

function mapToolOutput(result: unknown): RpcClientToolResultPayload {
  const parsedResult = toolOutputResultSchema.safeParse(result);
  if (parsedResult.success) {
    const content: Array<RpcClientToolResultBlock> = [];

    for (const block of parsedResult.data.output) {
      const parsedBlock = toolOutputBlockSchema.safeParse(block);
      if (!parsedBlock.success) {
        continue;
      }
      if (parsedBlock.data.type === "text") {
        content.push({ type: "text", text: parsedBlock.data.text });
      } else {
        const ext = parsedBlock.data.mimeType?.includes("png") ? "png" : "jpg";
        content.push({
          type: "image",
          name: `image.${ext}`,
          data: parsedBlock.data.data,
        });
      }
    }

    if (content.length === 0) {
      content.push({ type: "text", text: "" });
    }

    return { content, is_error: Boolean(parsedResult.data.isError) };
  }

  return {
    content: [
      {
        type: "text",
        text:
          typeof result === "string" ? result : JSON.stringify(result ?? ""),
      },
    ],
    is_error: false,
  };
}

function unsupportedToolApi(): never {
  throw new Error("Pi durable tool API method is not supported in Axon mode");
}

function createMinimalToolApi(
  conversationId: ConversationId,
  callId: string,
  models: Models,
  env?: ExecutionEnv,
): ToolExecutionApi<JsonValue> {
  const registry = createRegistry().snapshot();
  return {
    taskId: durableId<TaskId>(0),
    conversationId,
    callId,
    registry,
    models,
    env,
    outputWindow: undefined,
    now: Date.now,
    agent: unsupportedToolApi,
    output: () => {},
    retainedOutput: () => ({ text: "", truncated: false }),
    diagnostic: () => {},
    details: async () => {},
    commit: unsupportedToolApi,
    memo: unsupportedToolApi,
    createTask: unsupportedToolApi,
    getTask: unsupportedToolApi,
    waitForTask: unsupportedToolApi,
    conversation: unsupportedToolApi,
    executeTool: unsupportedToolApi,
    snapshot: unsupportedToolApi,
    snapshotAsOf: unsupportedToolApi,
    watchDoc: unsupportedToolApi,
  };
}

type ToolHooks = {
  endTurn: (conversationId: string, operationId: string) => void;
  record: (
    conversationId: string,
    callId: string,
    record: ToolRecord,
  ) => Promise<void>;
};

function recordOutput(result: unknown): ToolRecord["output"] {
  const parsed = toolOutputResultSchema.safeParse(result);
  const output: ToolRecord["output"] = [];
  for (const block of parsed.data?.output ?? []) {
    const item = toolOutputBlockSchema.safeParse(block).data;
    if (item?.type === "text") {
      output.push(item);
    } else if (item) {
      output.push({
        type: "image",
        data: item.data,
        mimeType: item.mimeType ?? "image/jpeg",
      });
    }
  }
  return output;
}

function hasImage(result: unknown): boolean {
  return recordOutput(result).some((block) => block.type === "image");
}

function adaptBotTool(
  tool: BotTool,
  agentId: string,
  conversationId: string,
  models: Models,
  hooks: ToolHooks,
  env?: ExecutionEnv,
): AxonClientTool {
  const localId = localConversationId(agentId, conversationId);
  return {
    name: tool.name,
    description: tool.description,
    parameters: toJsonParameters(tool.parameters),
    read_only: tool.replay === "safe",
    execute: async (args, context) => {
      try {
        const api = createMinimalToolApi(
          localId,
          context.call.call_id,
          models,
          env,
        );
        const toolContext = withAbortSignal(context.signal, BACKGROUND_CONTEXT);
        const result = await tool.execute(args ?? {}, api, toolContext);
        const mapped = mapToolOutput(result);
        const terminate = result?.control?.terminate === true;
        if (terminate || result?.details !== undefined || hasImage(result)) {
          await hooks.record(conversationId, context.call.call_id, {
            output: recordOutput(result),
            isError: mapped.is_error === true,
            ...(result?.details !== undefined && { details: result.details }),
          });
        }
        if (terminate) {
          hooks.endTurn(conversationId, context.call.operation_id);
        }
        return mapped;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: message }],
          is_error: true,
        };
      }
    },
  };
}

function mapRpcBlocks(blocks: ReadonlyArray<RpcBlock>): MappedRpcBlocks {
  const texts: Array<string> = [];
  const transcriptBlocks: Array<TranscriptBlock> = [];

  for (const block of blocks) {
    if (block.type === "text") {
      texts.push(block.text);
      transcriptBlocks.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      transcriptBlocks.push({ type: "thinking", thinking: block.text });
    } else if (block.type === "image") {
      transcriptBlocks.push({ type: "image", mimeType: block.mime });
    } else if (block.type === "tool_call") {
      const argsParsed = unknownRecordSchema.safeParse(block.args);
      transcriptBlocks.push({
        type: "toolCall",
        id: block.call_id,
        name: block.name,
        arguments: argsParsed.success ? argsParsed.data : {},
      });
    }
  }

  return {
    text: texts.join("\n"),
    transcriptBlocks,
  };
}

function blockHint(blocks: ReadonlyArray<TranscriptBlock>): string {
  return blocks
    .flatMap((block) => {
      if (block.type === "toolCall") {
        return [`Tool call: ${block.name}`];
      }
      return block.type === "thinking" ? ["Thinking"] : [];
    })
    .join("\n");
}

function messageKind(role: string, meta: { text?: string | undefined }) {
  if (role === "assistant") {
    return ASSISTANT_ENTRY;
  }
  if (role === "user") {
    return meta.text === undefined ? USER_ENTRY : MESSAGE_ENTRY;
  }
  return undefined;
}

function mapRpcHistoryEntry(entry: RpcHistoryEntry): TranscriptMessage | null {
  if (entry.kind === "message" && entry.message) {
    const { text, transcriptBlocks } = mapRpcBlocks(entry.message.blocks);
    const meta = messageMetadataSchema.safeParse(entry.metadata);
    const role =
      entry.message.role === "tool" ? "toolResult" : entry.message.role;
    const kind = messageKind(role, meta.success ? meta.data : {});
    const shown =
      role === "user" && meta.success && meta.data.text !== undefined
        ? meta.data.text
        : text || blockHint(transcriptBlocks);
    const message: TranscriptMessage = {
      id: formatMessageId(entry.id, 0),
      entryId: entry.id,
      order: entry.off,
      role,
      content: shown,
      ...(kind !== undefined && { kind }),
      ...(transcriptBlocks.length > 0 && { blocks: transcriptBlocks }),
      ...(entry.message.stop_reason !== undefined && {
        stopReason: entry.message.stop_reason,
      }),
      ...(entry.message.call_id !== undefined && {
        toolCallId: entry.message.call_id,
      }),
      ...(entry.message.tool_name !== undefined && {
        toolName: entry.message.tool_name,
      }),
      ...(entry.message.is_error !== undefined && {
        isError: entry.message.is_error,
      }),
    };

    if (meta.success) {
      if (meta.data.requestId !== undefined) {
        message.requestId = meta.data.requestId;
      }
      if (meta.data.timestamp !== undefined) {
        message.timestamp = meta.data.timestamp;
      }
      if (meta.data.replyTo !== undefined) {
        message.replyTo = meta.data.replyTo;
      }
      if (meta.data.replyPreview !== undefined) {
        message.replyPreview = meta.data.replyPreview;
      }
      if (meta.data.origin !== undefined) {
        const parsedOrigin = messageOrigin.safeParse(meta.data.origin);
        if (parsedOrigin.success) {
          message.origin = parsedOrigin.data;
        }
      }
      if (meta.data.files && meta.data.files.length > 0) {
        message.files = meta.data.files;
      }
      if (meta.data.jobFailure !== undefined && message.origin) {
        return {
          ...message,
          role: "event",
          kind: JOB_FAILURE_EVENT,
          content: meta.data.jobFailure,
        };
      }
    }

    return message;
  }

  if (entry.kind === "compaction") {
    return {
      id: formatMessageId(entry.id, 0),
      entryId: entry.id,
      order: entry.off,
      role: "event",
      kind: "compaction",
      content: "Conversation compacted",
    };
  }

  if (entry.kind === "client" && entry.client_kind === BOT_MESSAGE_ENTRY) {
    const parsed = botMessage.safeParse(entry.data);
    if (!parsed.success) {
      return null;
    }
    return {
      id: formatMessageId(entry.id, 0),
      entryId: entry.id,
      order: entry.off,
      role: "event",
      kind: "bot-message",
      content: parsed.data.content,
      communication: parsed.data.communication,
      ...(parsed.data.timestamp !== undefined && {
        timestamp: parsed.data.timestamp,
      }),
    };
  }

  if (entry.kind === "client" && entry.client_kind === JOB_QUESTION_ENTRY) {
    const question = jobQuestionMessages(entry.id, entry.data)[0];
    return question ? { ...question, order: entry.off } : null;
  }

  return null;
}

function mapEntry(entry: RpcHistoryEntry): Array<TranscriptMessage> {
  const message = mapRpcHistoryEntry(entry);
  return message ? [message] : [];
}

function hideIncompleteAssistant(
  messages: Array<TranscriptMessage>,
): Array<TranscriptMessage> {
  return messages.filter(
    (message) =>
      message.role !== "assistant" ||
      (message.stopReason !== "aborted" && message.stopReason !== "error"),
  );
}

function hideRunningTurn(
  messages: Array<TranscriptMessage>,
): Array<TranscriptMessage> {
  const input = messages.findLastIndex((message) => message.role === "user");
  return messages.filter(
    (message, index) => index <= input || message.role !== "assistant",
  );
}

function inheritTimestamps(
  messages: Array<TranscriptMessage>,
): Array<TranscriptMessage> {
  let turnStart: number | undefined;
  return messages.map((message) => {
    if (message.role === "user" || message.timestamp !== undefined) {
      turnStart = message.timestamp ?? turnStart;
      return message;
    }
    return turnStart === undefined
      ? message
      : { ...message, timestamp: turnStart };
  });
}

function promptWithFiles(
  text: string,
  blocks: ReturnType<typeof modelBlocks>,
): string {
  return [
    ...(text.trim() ? [text] : []),
    ...blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])),
  ].join("\n\n");
}

function toRpcImages(
  blocks: ReturnType<typeof modelBlocks>,
): Array<RpcImageInput> {
  const images: Array<RpcImageInput> = [];
  let index = 0;

  for (const block of blocks) {
    if (block.type === "image") {
      index += 1;
      const ext = block.mimeType.includes("png") ? "png" : "jpg";
      images.push({
        name: `attachment-${index}.${ext}`,
        data: block.data,
      });
    }
  }

  return images;
}

function settlementFromOperation(
  seq: number,
  localId: ConversationId,
  requestId: string | undefined,
  finished: RpcOperationFinishedNotification,
): SettledSubmissionRecord {
  if (finished.outcome === "completed") {
    return {
      id: submissionIdOf(seq),
      conversationId: localId,
      ...(requestId !== undefined && { requestId }),
      type: "input",
      status: "done",
      entry: entryIdOf(seq),
      answer: entryIdOf(seq),
    };
  }

  return {
    id: submissionIdOf(seq),
    conversationId: localId,
    ...(requestId !== undefined && { requestId }),
    type: "input",
    status: "unanswered",
    reason: finished.outcome === "aborted" ? "aborted" : "error",
    ...(finished.error?.message !== undefined && {
      detail: finished.error.message,
    }),
  };
}

function buildEntryMetadata(
  requestId: string | undefined,
  origin: InputOrigin | undefined,
  files: Array<MessageFile>,
  preparedData: Record<string, JsonValue>,
): JsonValue {
  const metadata = {
    timestamp: Date.now(),
    ...(typeof preparedData["text"] === "string" && {
      text: preparedData["text"],
    }),
    ...(requestId !== undefined && { requestId }),
    ...(origin !== undefined && { origin }),
    ...(files.length > 0 && { files }),
    ...(typeof preparedData["replyTo"] === "string" && {
      replyTo: preparedData["replyTo"],
    }),
    ...(typeof preparedData["replyPreview"] === "string" && {
      replyPreview: preparedData["replyPreview"],
    }),
    ...(typeof preparedData["jobFailure"] === "string" && {
      jobFailure: preparedData["jobFailure"],
    }),
  };

  return z.json().parse(metadata);
}

function jobInstructions(job: AxonJobRecord): string {
  const facts = job.kind === "coding" ? CODING_JOBS : DESKTOP_JOBS;
  return [
    facts.instructions,
    job.chat
      ? `The bot's chat with its owner when it started you, latest message last. The bot's message to you is your task; this is its background:\n<recent_chat>\n${job.chat}\n</recent_chat>`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function extensionsSection(sections: ReadonlyArray<{ text: string }>) {
  return {
    name: "extensions",
    text: sections.map((section) => section.text).join("\n\n"),
  };
}

export class AxonAgentRuntime {
  private readonly dataDir: string;
  private readonly axonRootDir: string;
  private readonly callbacks: RuntimeCallbacks;
  private readonly options: AxonAgentRuntimeOptions;
  private readonly skillReads = new SkillReads();
  private readonly abortTracker: AbortTracker;
  private readonly turnEnds = new TurnEnds();
  private readonly jobManager: AxonJobManager;
  private readonly sessions = new Map<string, ActiveSessionEntry>();
  private readonly opening = new Map<string, Promise<ActiveSessionEntry>>();
  private readonly submissions = new Map<string, TrackedSubmission>();
  private readonly nextAnchoredId = new Map<string, number>();
  private readonly submissionIndex: SubmissionIndex;
  private readonly recoveries = new Map<string, Promise<TrackedSubmission>>();
  private lastReportId = 0;
  private readonly answerListeners = new Set<(answer: JobAnswer) => void>();
  private readonly questionListeners = new Set<
    (asked: JobAsked) => Promise<void>
  >();
  private readonly changeListeners = new Set<(agentId: string) => void>();
  private readonly questionHolds = new Map<
    string,
    { release: () => void; timer: ReturnType<typeof setTimeout> }
  >();
  private localBridge: LocalSomaBridge | undefined;
  private closed = false;

  constructor(
    dataDir: string,
    callbacks: RuntimeCallbacks,
    options: AxonAgentRuntimeOptions = {},
  ) {
    this.dataDir = path.resolve(dataDir);
    this.axonRootDir = path.join(this.dataDir, "axon");
    this.callbacks = callbacks;
    this.options = options;
    this.abortTracker = new AbortTracker(this.axonRootDir);
    this.submissionIndex = new SubmissionIndex(this.axonRootDir);
    this.jobManager = new AxonJobManager(this.axonRootDir, {
      changed: (agentId) => {
        for (const listener of this.changeListeners) {
          listener(agentId);
        }
      },
      asked: async (agent, asked) => {
        await this.recordQuestion(agent, asked).catch(() => {});
        if (asked.turn.length > 0) {
          await Promise.allSettled(
            [...this.questionListeners].map((listener) => listener(asked)),
          );
        }
      },
    });
  }

  private readonly toolHooks: ToolHooks = {
    endTurn: (conversationId, operationId) => {
      this.turnEnds.mark(conversationId, operationId);
      void this.sessions
        .get(conversationId)
        ?.session.abort(operationId)
        .catch(() => {});
    },
    record: (conversationId, callId, record) =>
      writeToolRecord(this.storageDirFor(conversationId), callId, record),
  };

  private settlement(
    seq: number,
    conversationId: string,
    localId: ConversationId,
    requestId: string | undefined,
    finished: RpcOperationFinishedNotification,
  ): SettledSubmissionRecord {
    const endedByTool =
      this.turnEnds.consume(conversationId, finished.operation_id) &&
      finished.outcome === "aborted";
    return settlementFromOperation(
      seq,
      localId,
      requestId,
      endedByTool ? { ...finished, outcome: "completed" } : finished,
    );
  }

  validateFiles(agentId: string, ids: ReadonlyArray<string>) {
    return this.callbacks.validateFiles(agentId, ids);
  }

  resolveFiles(agentId: string, ids: ReadonlyArray<string>) {
    return this.callbacks.resolveFiles(agentId, ids);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("Runtime is closed");
    }
  }

  private storageDirFor(conversationId: string): string {
    if (
      !conversationId ||
      conversationId.includes("/") ||
      conversationId.includes("\\") ||
      conversationId.includes("..") ||
      conversationId.includes("\0")
    ) {
      throw new InvalidInput({ message: "Invalid Conversation" });
    }
    const resolved = path.resolve(this.axonRootDir, conversationId);
    if (path.dirname(resolved) !== this.axonRootDir) {
      throw new InvalidInput({ message: "Invalid Conversation" });
    }
    return resolved;
  }

  private async readSavedSessionId(
    storageDir: string,
  ): Promise<string | undefined> {
    const filePath = path.join(storageDir, SESSION_ID_FILE);
    if (!existsSync(filePath)) {
      return undefined;
    }
    const value = (await fs.readFile(filePath, "utf8")).trim();
    return value.length > 0 ? value : undefined;
  }

  private async writeSavedSessionId(
    storageDir: string,
    sessionId: string,
  ): Promise<void> {
    const filePath = path.join(storageDir, SESSION_ID_FILE);
    await fs.writeFile(filePath, `${sessionId}\n`, { mode: 0o600 });
  }

  private async resolveBackend(
    agent: Agent,
    job?: AxonJobRecord,
  ): Promise<AxonModelBackend> {
    if (this.options.backend !== undefined) {
      if (typeof this.options.backend === "function") {
        return this.options.backend(agent, this.callbacks.models);
      }
      return this.options.backend;
    }

    const choice = job?.model ?? {
      provider: agent.provider,
      model: agent.model,
    };

    if (choice.provider === "soma") {
      const auth = await this.callbacks.models.getAuth("soma");
      const endpoint = auth?.auth.baseUrl ?? process.env[SOMA_URL_ENV]?.trim();
      const token = auth?.auth.apiKey ?? process.env[SOMA_TOKEN_ENV]?.trim();

      if (endpoint && token) {
        const knownModels = new Set<string>();
        for (const model of this.callbacks.models.getModels("soma")) {
          knownModels.add(model.id);
        }
        knownModels.add(choice.model);
        if (agent.desktopModel?.model) {
          knownModels.add(agent.desktopModel.model);
        }

        return {
          kind: "soma",
          soma: { endpoint, token },
          models: [...knownModels],
          defaultModel: choice.model,
          defaultThinking: supportedThinking(
            this.callbacks.models.getModel(choice.provider, choice.model),
            agent.inference?.thinkingLevel,
          ),
        };
      }
    }

    this.localBridge ??= startLocalSomaBridge(this.callbacks.models);
    const qualified = choice.model.includes("/")
      ? choice.model
      : `${choice.provider}/${choice.model}`;
    const knownModels = new Set<string>([qualified]);
    for (const model of this.callbacks.models.getModels(choice.provider)) {
      knownModels.add(`${choice.provider}/${model.id}`);
    }
    if (agent.desktopModel?.model) {
      knownModels.add(
        `${agent.desktopModel.provider}/${agent.desktopModel.model}`,
      );
    }

    return {
      kind: "soma",
      soma: {
        endpoint: this.localBridge.endpoint,
        token: this.localBridge.tokenFor(inferenceOptions(agent.inference)),
      },
      models: [...knownModels],
      defaultModel: qualified,
      defaultThinking: supportedThinking(
        this.callbacks.models.getModel(choice.provider, choice.model),
        agent.inference?.thinkingLevel,
      ),
    };
  }

  private async conversationConfig(agent: Agent, conversationId: string) {
    const skills = await Effect.runPromise(
      this.callbacks.skillLibrary.available(agent),
    );
    const clock = clockInstructions(this.callbacks.ownerTimezone);
    const host = conversationPromptParts(agent, skills, agent.memory, clock);
    const job = this.jobManager.byConversation(agent.id, conversationId);
    if (!job) {
      const clientTools = await this.collectClientTools(
        agent,
        conversationId,
        skills.length > 0,
      );
      const chatSections = await this.extensionSections(
        agent,
        conversationId,
        await this.callbacks.extensions(agent),
        false,
      );
      return {
        host: {
          ...host,
          sections: [...host.sections, extensionsSection(chatSections)],
        },
        clientTools,
      };
    }
    const extension = await this.jobExtension(agent, job);
    const extra = await this.extensionSections(
      agent,
      conversationId,
      extension ? [extension] : [],
      true,
    );
    return {
      host: {
        ...host,
        sections: [
          ...host.sections,
          { name: "job", text: jobInstructions(job) },
          extensionsSection(extra),
        ],
      },
      clientTools: this.jobTools(agent, conversationId, job, extension),
    };
  }

  private async jobExtension(
    agent: Agent,
    job: AxonJobRecord,
  ): Promise<Extension | undefined> {
    return (await this.callbacks.jobExtensions(agent)).find(
      (extension) => extension.name === JOB_KINDS[job.kind].extension,
    );
  }

  private jobEnv(agent: Agent): ExecutionEnv | undefined {
    return this.options.workspaces?.env?.(agent.id);
  }

  private async extensionSections(
    agent: Agent,
    conversationId: string,
    extensions: ReadonlyArray<Extension>,
    isJob: boolean,
  ): Promise<Array<{ name: string; text: string }>> {
    const rendered = extensions.flatMap(
      (extension) => extension.sections ?? [],
    );
    if (rendered.length === 0) {
      return [];
    }
    const input: PromptInput = {
      env: this.jobEnv(agent),
      conversationId: localConversationId(agent.id, conversationId),
      agent: {
        thinkingLevel: "off",
        extensions: [],
        tools: [],
        callable: [],
        deferred: [],
        sections: [],
      },
      shown: {},
      read: {
        snapshot: async () => ({ job: isJob }),
        snapshotAsOf: unsupportedToolApi,
      },
    };
    const sections: Array<{ name: string; text: string }> = [];
    for (const section of rendered) {
      const text = await section.render(input, BACKGROUND_CONTEXT);
      if (text) {
        sections.push({
          name: section.key,
          text:
            section.tag === false
              ? text
              : `<${section.key}>\n${text}\n</${section.key}>`,
        });
      }
    }
    return sections;
  }

  private jobTools(
    agent: Agent,
    conversationId: string,
    job: AxonJobRecord,
    extension: Extension | undefined,
  ): Array<AxonClientTool> {
    const env = this.jobEnv(agent);
    const own = job.kind === "desktop" ? (extension?.tools ?? []) : [];
    return [
      ...(job.kind === "coding" ? [this.askOwnerTool(agent, job)] : []),
      ...[
        ...own,
        this.skillBotTool(agent, conversationId),
        ...this.libraryBotTools(agent),
      ].map((tool) =>
        adaptBotTool(
          tool,
          agent.id,
          conversationId,
          this.callbacks.models,
          this.toolHooks,
          env,
        ),
      ),
    ];
  }

  private skillBotTool(agent: Agent, conversationId: string): BotTool {
    return skillTool({
      context: () => this.skillContext(conversationId),
      skills: async () => {
        const current = this.callbacks.currentAgent(agent);
        if (!current?.enabled) {
          throw new Error("Skill access is disabled for this bot");
        }
        return Effect.runPromise(
          this.callbacks.skillLibrary.available(current),
        );
      },
      used: async (loaded, runKey) => {
        this.skillReads.mark(runKey, loaded.id);
        await Effect.runPromise(this.callbacks.skillLibrary.used(loaded));
      },
    });
  }

  private skillContext(conversationId: string): SkillToolContext {
    const operationId = this.sessions.get(conversationId)?.activeOperationId;
    if (!operationId) {
      return { submissionIds: [], runKey: null };
    }
    const submissionId = this.submissionIdFor(conversationId, operationId);
    return {
      submissionIds: submissionId === undefined ? [] : [submissionId],
      runKey: `${conversationId}:${operationId}`,
    };
  }

  private libraryBotTools(agent: Agent): ReadonlyArray<BotTool> {
    return (
      libraryExtension({
        agent,
        library: this.callbacks.library,
        libraries: () => [{ kind: "bot", agentId: agent.id }],
        workspace:
          this.options.workspaces !== undefined ||
          this.resolveGuest(agent) !== undefined,
      }).tools ?? []
    );
  }

  private async collectClientTools(
    agent: Agent,
    conversationId: string,
    hasSkills: boolean,
  ): Promise<Array<AxonClientTool>> {
    const currentAgent = () => {
      const current = this.callbacks.currentAgent(agent);
      if (!current?.enabled) {
        throw new Error("Skill access is disabled for this bot");
      }
      return current;
    };

    const tools: Array<BotTool> = profileFileTools(agent, this.callbacks);

    if (hasSkills) {
      tools.push(this.skillBotTool(agent, conversationId));
    }

    tools.push(
      skillManageTool({
        library: this.callbacks.skillLibrary,
        reads: this.skillReads,
        agent: currentAgent,
        context: () => this.skillContext(conversationId),
      }),
      ...this.libraryBotTools(agent),
    );

    const extensions: Array<Extension> = [
      ...(await this.callbacks.extensions(agent)),
    ];
    for (const extension of extensions) {
      for (const tool of extension.tools ?? []) {
        if (!isGuestBuiltin(tool.name)) {
          tools.push(tool);
        }
      }
    }

    const seen = new Set<string>();
    const adapted: Array<AxonClientTool> = [];

    const installedJobs = await this.callbacks.jobExtensions(agent);
    for (const kind of ["coding", "desktop"] as const) {
      const facts = JOB_KINDS[kind];
      if (!installedJobs.some((entry) => entry.name === facts.extension)) {
        continue;
      }
      seen.add(facts.toolName);
      adapted.push({
        name: facts.toolName,
        description: (kind === "coding" ? CODING_JOBS : DESKTOP_JOBS)
          .description,
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["start", "send", "stop", "status"],
            },
            name: { type: "string", minLength: 1, maxLength: 64 },
            message: { type: "string", minLength: 1 },
          },
          required: ["action"],
          additionalProperties: false,
        },
        read_only: false,
        execute: async (args, context) => {
          const parsed = jobToolArgsSchema.safeParse(args);
          if (!parsed.success) {
            return {
              content: [{ type: "text", text: parsed.error.message }],
              is_error: true,
            };
          }
          try {
            const submissionId = this.submissionIdFor(
              conversationId,
              context.call.operation_id,
            );
            const { text, started } = await this.jobManager.executeTool(
              agent,
              kind,
              {
                action: parsed.data.action,
                ...(parsed.data.name !== undefined && {
                  name: parsed.data.name,
                }),
                ...(parsed.data.message !== undefined && {
                  message: parsed.data.message,
                }),
              },
              submissionId,
              this.jobRunner(),
            );
            if (started) {
              await this.toolHooks.record(
                conversationId,
                context.call.call_id,
                {
                  output: [{ type: "text", text }],
                  isError: false,
                  details: started,
                },
              );
              this.toolHooks.endTurn(conversationId, context.call.operation_id);
            }
            return { content: [{ type: "text", text }] };
          } catch (error: unknown) {
            return {
              content: [
                {
                  type: "text",
                  text:
                    typeof error === "object" &&
                    error !== null &&
                    "message" in error &&
                    typeof error.message === "string"
                      ? error.message
                      : String(error),
                },
              ],
              is_error: true,
            };
          }
        },
      });
    }

    for (const tool of tools) {
      if (seen.has(tool.name)) {
        continue;
      }
      seen.add(tool.name);
      adapted.push(
        adaptBotTool(
          tool,
          agent.id,
          conversationId,
          this.callbacks.models,
          this.toolHooks,
        ),
      );
    }

    return adapted;
  }

  private async resolveMcpConfig(
    agent: Agent,
    job?: AxonJobRecord,
  ): Promise<AxonMcpServerConfig> {
    if (!this.options.mcpServers || job?.kind === "desktop") {
      return { servers: [], trustedUrls: [] };
    }
    return this.options.mcpServers(agent);
  }

  private resolveGuest(agent: Agent): AxonGuestInput | undefined {
    if (this.options.guest !== undefined) {
      return typeof this.options.guest === "function"
        ? this.options.guest(agent)
        : this.options.guest;
    }
    return undefined;
  }

  private touchIdleTimer(entry: ActiveSessionEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }

    const timeoutMs = this.options.idleTimeoutMs;
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return;
    }

    entry.idleTimer = setTimeout(() => {
      if (entry.activeOperationId !== null) {
        this.touchIdleTimer(entry);
        return;
      }
      void this.closeSessionEntry(entry.conversationId);
    }, timeoutMs);
    entry.idleTimer.unref();
  }

  private async closeSessionEntry(conversationId: string): Promise<void> {
    const entry = this.sessions.get(conversationId);
    if (!entry) {
      return;
    }
    this.sessions.delete(conversationId);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.unsubscribe();
    await entry.session
      .shutdown({ timeoutMs: this.options.shutdownTimeoutMs })
      .catch(async () => {
        await entry.session
          .close({ timeoutMs: this.options.shutdownTimeoutMs })
          .catch(() => {});
      });
  }

  private async openSession(
    agent: Agent,
    conversationId: string,
  ): Promise<ActiveSessionEntry> {
    this.assertOpen();
    parseEntryRef(agent.id, conversationId, "Conversation");

    const existing = this.sessions.get(conversationId);
    if (existing && !existing.session.isClosed) {
      this.touchIdleTimer(existing);
      return existing;
    }

    const inFlight = this.opening.get(conversationId);
    if (inFlight) {
      return inFlight;
    }

    const openPromise = (async () => {
      const storageDir = this.storageDirFor(conversationId);
      await prepareConversationStorage(storageDir);
      const savedSessionId = await this.readSavedSessionId(storageDir);
      const job = this.jobManager.byConversation(agent.id, conversationId);
      const backend = await this.resolveBackend(agent, job);
      const { host, clientTools } = await this.conversationConfig(
        agent,
        conversationId,
      );
      const mcp = await this.resolveMcpConfig(agent, job);
      const guest = this.resolveGuest(agent);
      const coding =
        this.options.workspaces !== undefined && guest === undefined;
      const hasGuest = guest !== undefined || coding;

      const open = (resume: string | undefined) =>
        AxonConversationSession.open({
          conversationId,
          agentId: agent.id,
          storageDir,
          cwd: this.options.cwd ?? storageDir,
          backend,
          host,
          axonBin:
            this.options.axonBin ?? process.env["CRUMBLE_AXON_BIN"]?.trim(),
          resume,
          autoContinue: resume !== undefined,
          coding,
          guest,
          workspaces: hasGuest ? this.options.workspaces : undefined,
          onSyncError: this.options.onSyncError,
          builtins: defaultBuiltinsForGuest(hasGuest),
          clientTools,
          mcpServers: mcp.servers,
          trustedMcpUrls: mcp.trustedUrls,
          abortTracker: this.abortTracker,
          shutdownTimeoutMs: this.options.shutdownTimeoutMs,
          helloTimeoutMs: this.options.helloTimeoutMs,
        });

      const session = await open(savedSessionId).catch((error: unknown) => {
        if (
          savedSessionId !== undefined &&
          error instanceof Error &&
          error.message.includes("no session with id")
        ) {
          return open(undefined);
        }
        throw error;
      });

      await this.writeSavedSessionId(storageDir, session.sessionId);

      const entry: ActiveSessionEntry = {
        conversationId,
        agentId: agent.id,
        storageDir,
        session,
        idleTimer: undefined,
        activeOperationId: session.initialState.operation_id,
        unsubscribe: () => {},
      };

      entry.unsubscribe = session.onNotification((notification) => {
        if (notification.type === "operation_started") {
          entry.activeOperationId = notification.operation_id;
        } else if (notification.type === "operation_finished") {
          if (entry.activeOperationId === notification.operation_id) {
            entry.activeOperationId = null;
          }
          this.touchIdleTimer(entry);
        }
      });

      void session.waitForExit().finally(() => {
        if (this.sessions.get(conversationId) === entry) {
          this.sessions.delete(conversationId);
        }
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        entry.unsubscribe();
      });

      this.sessions.set(conversationId, entry);
      this.touchIdleTimer(entry);
      return entry;
    })();

    this.opening.set(conversationId, openPromise);
    try {
      return await openPromise;
    } finally {
      this.opening.delete(conversationId);
    }
  }

  private async syncSessionConfig(
    entry: ActiveSessionEntry,
    agent: Agent,
  ): Promise<void> {
    const { host, clientTools } = await this.conversationConfig(
      agent,
      entry.conversationId,
    );
    await entry.session.setSections(host.sections);
    await entry.session.setTools({
      builtins: defaultBuiltinsForGuest(entry.session.hasGuest),
      tools: clientTools,
    });

    const mcp = await this.resolveMcpConfig(
      agent,
      this.jobManager.byConversation(agent.id, entry.conversationId),
    );
    await entry.session.setMcpServers(mcp.servers, mcp.trustedUrls);
  }

  private async currentFiles(
    agentId: string,
    messages: Array<TranscriptMessage>,
  ): Promise<Array<TranscriptMessage>> {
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

  activeSessionCount(): number {
    return this.sessions.size;
  }

  async usage(agent: Agent): Promise<UsageState> {
    const models: UsageState["models"] = {};

    for (const entry of this.sessions.values()) {
      if (entry.agentId !== agent.id || entry.session.isClosed) {
        continue;
      }
      const state = await entry.session.state();
      const key = `${agent.provider}/${state.model || agent.model}`;
      const existing = models[key];
      const totalTokens =
        state.usage.input +
        state.usage.output +
        state.usage.cache_read +
        state.usage.cache_write;

      if (existing) {
        existing.input += state.usage.input;
        existing.output += state.usage.output;
        existing.cacheRead += state.usage.cache_read;
        existing.cacheWrite += state.usage.cache_write;
        existing.totalTokens += totalTokens;
        existing.cost.total += state.usage.cost;
      } else {
        models[key] = modelUsageOf(state.usage);
      }
    }

    return { models, tools: {} };
  }

  private async conversationUsage(
    agent: Agent,
    conversationId: string,
  ): Promise<UsageState | undefined> {
    const entry = this.sessions.get(conversationId);
    if (!entry || entry.session.isClosed) {
      return undefined;
    }
    const state = await entry.session.state();
    const job = this.jobManager.byConversation(agent.id, conversationId);
    const provider = job?.model?.provider ?? agent.provider;
    const model = state.model || job?.model?.model || agent.model;
    const key = model.includes("/") ? model : `${provider}/${model}`;
    return { models: { [key]: modelUsageOf(state.usage) }, tools: {} };
  }

  async openChat(agent: Agent): Promise<string> {
    const reference = formatEntryId(agent.id, 1);
    const entry = await this.openSession(agent, reference);
    await this.syncSessionConfig(entry, agent);
    this.jobManager.resume(agent, this.jobRunner());
    return reference;
  }

  async openConversation(agent: Agent): Promise<string> {
    const next = (this.nextAnchoredId.get(agent.id) ?? 1) + 1;
    this.nextAnchoredId.set(agent.id, next);
    const reference = formatEntryId(agent.id, next);
    const entry = await this.openSession(agent, reference);
    await this.syncSessionConfig(entry, agent);
    return reference;
  }

  async contextWindow(
    _agent: Agent,
    choice: Pick<Agent, "provider" | "model">,
  ): Promise<number | undefined> {
    await ensureModel(this.callbacks.models, choice);
    return this.callbacks.models.getModel(choice.provider, choice.model)
      ?.contextWindow;
  }

  async settledTurn(
    _agent: Agent,
    _conversationId: string,
    _submissionId: string,
  ): Promise<undefined> {
    return undefined;
  }

  async acceptsImages(agent: Agent): Promise<boolean> {
    await ensureModel(this.callbacks.models, agent);
    return readsImages(
      this.callbacks.models.getModel(agent.provider, agent.model),
    );
  }

  async complete(
    agent: Agent,
    systemPrompt: string,
    text: string,
    signal?: AbortSignal,
  ) {
    await ensureModel(this.callbacks.models, agent);
    const model = this.callbacks.models.getModel(agent.provider, agent.model);

    if (!model) {
      throw new Error(`${agent.model} is not available`);
    }

    const options: InferenceOptions & { signal?: AbortSignal } =
      inferenceOptions(agent.inference);

    if (signal) {
      options.signal = signal;
    }

    return this.callbacks.models.completeSimple(
      model,
      {
        systemPrompt,
        messages: [{ role: "user", content: text, timestamp: Date.now() }],
      },
      options,
    );
  }

  async compact(agent: Agent, conversationId: string): Promise<string> {
    const entry = await this.openSession(agent, conversationId);
    const op = await entry.session.compact();
    return op.operation_id;
  }

  async prepareInput(
    agent: Agent,
    text: string,
    replyTo: string | undefined,
  ): Promise<PreparedInput> {
    if (!replyTo) {
      return { modelContent: text, data: { text } };
    }
    const nearby = await this.replyWindow(agent, replyTo);
    return replyInput(nearby, replyTo, text);
  }

  private async replyWindow(
    agent: Agent,
    replyTo: string,
  ): Promise<Array<TranscriptMessage>> {
    const { session } = await this.openSession(
      agent,
      formatEntryId(agent.id, 1),
    );
    const after = await session
      .historyPage({ after_id: replyTo })
      .catch((error: unknown) => {
        if (
          error instanceof AxonRpcProtocolError &&
          error.code === "not_found"
        ) {
          throw new InvalidInput({ message: "Reply target not found" });
        }
        throw error;
      });
    const upTo = await session.historyPage({ before: after.start });
    return [...upTo.entries, ...after.entries].flatMap(mapEntry);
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
    const localId = localConversationId(agent.id, conversationId);
    const files = options.files ?? [];
    const blocks = modelBlocks(files);
    const prepared = options.input ?? { modelContent: text, data: { text } };

    if (blocks.some((item) => item.type === "image")) {
      await ensureModel(this.callbacks.models, agent);
      const model = this.callbacks.models.getModel(agent.provider, agent.model);
      assertImageSupport(agent, model, blocks);
    }

    const entry = await this.openSession(agent, conversationId);
    await this.syncSessionConfig(entry, agent);

    const images = toRpcImages(blocks);
    const promptText = promptWithFiles(prepared.modelContent, blocks);
    const metadata = buildEntryMetadata(
      requestId,
      options.origin,
      files.map((item) => item.file),
      prepared.data,
    );

    const state = await entry.session.state();
    const seq = await this.submissionIndex.add({
      agentId: agent.id,
      conversationId,
      ...(requestId !== undefined && { requestId }),
    });
    const submissionId = String(seq);

    if (state.running && state.operation_id) {
      await entry.session.followUp({
        operation_id: state.operation_id,
        text: promptText,
        ...(requestId !== undefined && { key: requestId }),
        metadata,
      });

      const assistantTexts: Array<string> = [];
      const operationId = state.operation_id;
      const unsubscribe = entry.session.onNotification((notification) => {
        if (
          notification.type === "event" &&
          notification.source === "root" &&
          notification.kind === "assistant" &&
          notification.operation_id === operationId &&
          notification.data.message
        ) {
          const { text: replyText } = mapRpcBlocks(
            notification.data.message.blocks,
          );
          if (replyText) {
            assistantTexts.push(replyText);
          }
        }
      });

      const promise = entry.session
        .waitForOperationFinished(operationId)
        .then((finished) =>
          this.settlement(seq, conversationId, localId, requestId, finished),
        )
        .finally(() => {
          unsubscribe();
        });

      this.submissions.set(submissionId, {
        seq,
        agentId: agent.id,
        conversationId,
        operationId,
        requestId,
        assistantTexts,
        promise,
      });

      return submissionId;
    }

    const assistantTexts: Array<string> = [];
    let targetOperationId: string | null = null;
    const unsubscribe = entry.session.onNotification((notification) => {
      if (
        notification.type === "event" &&
        notification.source === "root" &&
        notification.kind === "assistant" &&
        notification.data.message &&
        (targetOperationId === null ||
          notification.operation_id === targetOperationId)
      ) {
        const { text: replyText } = mapRpcBlocks(
          notification.data.message.blocks,
        );
        if (replyText) {
          assistantTexts.push(replyText);
        }
      }
    });

    const result = await entry.session.prompt({
      text: promptText,
      ...(images.length > 0 && { images }),
      ...(requestId !== undefined && { key: requestId }),
      metadata,
    });

    if ("duplicate" in result) {
      unsubscribe();
      return submissionId;
    }

    targetOperationId = result.operation_id;
    entry.activeOperationId = result.operation_id;
    this.abortTracker.recordRunStarted(conversationId, result.operation_id);

    const promise = entry.session
      .waitForOperationFinished(result.operation_id)
      .then((finished) =>
        this.settlement(seq, conversationId, localId, requestId, finished),
      )
      .finally(() => {
        unsubscribe();
      });

    this.submissions.set(submissionId, {
      seq,
      agentId: agent.id,
      conversationId,
      operationId: result.operation_id,
      requestId,
      assistantTexts,
      promise,
    });

    return submissionId;
  }

  async recordBotMessage(
    agent: Agent,
    conversationId: string,
    event: BotMessageEvent,
    requestId: string,
  ): Promise<void> {
    const entry = await this.openSession(agent, conversationId);
    await entry.session.appendEntry({
      kind: BOT_MESSAGE_ENTRY,
      data: z.json().parse({
        content: event.content,
        communication: event.communication,
        timestamp: Date.now(),
      }),
      key: requestId,
    });
  }

  async attachment(agent: Agent, entryId: string, index: number) {
    const chatId = formatEntryId(agent.id, 1);
    const storageDir = this.storageDirFor(chatId);
    let before: string | undefined;
    for (;;) {
      const page = await this.conversationHistory(agent, chatId, {
        limit: 200,
        ...(before !== undefined && { before }),
      });
      const found = page.messages.find(
        (message) => message.entryId === entryId,
      );
      if (found) {
        const record =
          found.role === "toolResult" && found.toolCallId !== undefined
            ? await readToolRecord(storageDir, found.toolCallId)
            : undefined;
        const image = record?.output.filter((block) => block.type === "image")[
          index
        ];
        if (!image) {
          break;
        }
        return {
          mimeType: image.mimeType,
          data: Buffer.from(image.data, "base64"),
        };
      }
      if (!page.hasMore || !page.oldestEntryId) {
        break;
      }
      before = page.oldestEntryId;
    }
    throw new NotFound({ message: "Attachment not found" });
  }

  async wait(
    submissionId: string,
    agent: Agent,
    _context: PiContext = BACKGROUND_CONTEXT,
  ): Promise<SettledSubmissionRecord> {
    const tracked =
      this.submissions.get(submissionId) ??
      (await this.recoverSubmission(submissionId, agent));
    return tracked.promise;
  }

  private recoverSubmission(
    submissionId: string,
    agent: Agent,
  ): Promise<TrackedSubmission> {
    const known = this.recoveries.get(submissionId);
    if (known) {
      return known;
    }
    const recovery = this.resumeSubmission(submissionId, agent).then(
      (tracked) => {
        this.submissions.set(submissionId, tracked);
        return tracked;
      },
    );
    this.recoveries.set(submissionId, recovery);
    recovery.then(
      () => this.recoveries.delete(submissionId),
      () => this.recoveries.delete(submissionId),
    );
    return recovery;
  }

  private async resumeSubmission(
    submissionId: string,
    agent: Agent,
  ): Promise<TrackedSubmission> {
    const seq = Number(submissionId);
    const record = Number.isInteger(seq)
      ? this.submissionIndex.find(seq)
      : undefined;
    if (!record || record.agentId !== agent.id) {
      throw new Error("Submission not found");
    }
    const { conversationId, requestId } = record;
    const localId = localConversationId(agent.id, conversationId);
    const entry = await this.openSession(agent, conversationId);

    const assistantTexts: Array<string> = [];
    const state = await entry.session.state();
    const operationId = state.running ? state.operation_id : null;
    const tracked = {
      seq,
      agentId: agent.id,
      conversationId,
      operationId,
      requestId,
      assistantTexts,
    };

    if (operationId !== null) {
      const unsubscribe = entry.session.onNotification((notification) => {
        if (
          notification.type === "event" &&
          notification.source === "root" &&
          notification.kind === "assistant" &&
          notification.operation_id === operationId &&
          notification.data.message
        ) {
          const { text } = mapRpcBlocks(notification.data.message.blocks);
          if (text) {
            assistantTexts.push(text);
          }
        }
      });
      const promise = entry.session
        .waitForOperationFinished(operationId)
        .then((finished) =>
          this.settlement(seq, conversationId, localId, requestId, finished),
        )
        .finally(unsubscribe);
      return { ...tracked, promise };
    }

    const promise = this.settledFromHistory(
      agent,
      seq,
      localId,
      conversationId,
      requestId,
      assistantTexts,
    );
    return { ...tracked, promise };
  }

  private async settledFromHistory(
    agent: Agent,
    seq: number,
    localId: ConversationId,
    conversationId: string,
    requestId: string | undefined,
    assistantTexts: Array<string>,
  ): Promise<SettledSubmissionRecord> {
    const { messages } = await this.conversationHistory(agent, conversationId, {
      limit: 200,
      includeActiveAssistant: true,
    });
    const input = messages.findLastIndex(
      (message) => message.role === "user" && message.requestId === requestId,
    );
    const turn =
      requestId === undefined || input < 0 ? [] : messages.slice(input + 1);
    const last = turn.findLast((message) => message.role === "assistant");
    for (const message of turn) {
      if (
        message.role === "assistant" &&
        message.stopReason !== "aborted" &&
        message.stopReason !== "error" &&
        message.content
      ) {
        assistantTexts.push(message.content);
      }
    }
    const outcome =
      last && last.stopReason !== "aborted" && last.stopReason !== "error"
        ? "completed"
        : last?.stopReason === "aborted"
          ? "aborted"
          : "failed";
    return settlementFromOperation(seq, localId, requestId, {
      type: "operation_finished",
      operation_id: "",
      outcome,
      error:
        outcome === "failed"
          ? {
              code: "interrupted",
              message: "The turn did not finish before the restart.",
            }
          : null,
      undelivered_request_ids: [],
    });
  }

  async snapshot(
    agent: Agent,
    conversationId: string,
    options: SnapshotOptions = {},
  ): Promise<RuntimeSnapshot> {
    parseEntryRef(agent.id, conversationId, "Conversation");

    const page = await this.conversationHistory(agent, conversationId, {
      limit: options.limit,
    });

    const active = this.sessions.get(conversationId);
    if (!active || active.session.isClosed) {
      return {
        conversationId,
        ...page,
        live: undefined,
        partial: "",
        usage: undefined,
        status: "idle",
        updatedAt: Date.now(),
      };
    }

    const state = await active.session.state();
    return {
      conversationId,
      ...page,
      live: undefined,
      partial: options.partial && state.live ? state.live.text : "",
      usage: z.json().parse(state.usage),
      status: state.running ? "running" : "idle",
      updatedAt: Date.now(),
    };
  }

  async history(
    agent: Agent,
    options: HistoryOptions = {},
  ): Promise<TranscriptPage> {
    const rootConversationId = formatEntryId(agent.id, 1);
    return this.conversationHistory(agent, rootConversationId, options);
  }

  async conversationHistory(
    agent: Agent,
    conversationId: string,
    options: HistoryOptions = {},
  ): Promise<TranscriptPage> {
    parseEntryRef(agent.id, conversationId, "Conversation");

    const active = this.sessions.get(conversationId);
    const storageDir = this.storageDirFor(conversationId);
    const hasSavedAxonSession = existsSync(
      path.join(storageDir, SESSION_ID_FILE),
    );

    let sessionEntry = active && !active.session.isClosed ? active : undefined;
    if (!sessionEntry && hasSavedAxonSession) {
      sessionEntry = await this.openSession(agent, conversationId);
    }

    if (sessionEntry) {
      const { session } = sessionEntry;
      const wanted = Math.min(Math.max(options.limit ?? 100, 1), 200);
      const pages: Array<Array<TranscriptMessage>> = [];
      let loaded = 0;
      let before = options.before;
      let hasMore = true;

      while (hasMore && loaded < wanted) {
        const page = await session.historyPage({
          ...(before !== undefined && { before_id: before }),
          max_bytes: MAX_HISTORY_BYTES,
        });
        const shown = page.entries.flatMap(mapEntry);
        pages.unshift(shown);
        loaded += shown.length;
        hasMore = page.has_more;
        before = page.entries[0]?.id;
        if (before === undefined) {
          hasMore = false;
        }
      }

      let mapped = pages.flat();

      if (!options.includeActiveAssistant) {
        mapped = hideIncompleteAssistant(mapped);
        if (options.before === undefined && (await session.state()).running) {
          mapped = hideRunningTurn(mapped);
        }
      }
      mapped = inheritTimestamps(mapped);

      if (mapped.length > wanted) {
        mapped = mapped.slice(mapped.length - wanted);
        hasMore = true;
      }

      if (mapped.length > 0) {
        const enriched = await this.currentFiles(
          agent.id,
          await withToolRecords(storageDir, mapped),
        );
        return {
          messages: enriched,
          hasMore,
          oldestEntryId: enriched[0]?.entryId ?? null,
        };
      }
    }

    return {
      messages: [],
      hasMore: false,
      oldestEntryId: null,
    };
  }

  private submissionIdFor(
    conversationId: string,
    operationId: string,
  ): string | undefined {
    for (const [submissionId, tracked] of this.submissions) {
      if (
        tracked.conversationId === conversationId &&
        tracked.operationId === operationId
      ) {
        return submissionId;
      }
    }
    return undefined;
  }

  private askOwnerTool(agent: Agent, job: AxonJobRecord): AxonClientTool {
    return {
      name: ASK_OWNER_TOOL_NAME,
      description:
        "Ask the owner a question and end your turn. Ask only when the answer changes what you build or a decision is theirs to make; otherwise decide yourself and proceed. When the answer is one of a few choices, list them as options: the owner picks one with a click or writes their own. When another bot delegated your task, that bot may answer first from its brief; the owner can still answer. The answer arrives as your next message.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", minLength: 1, maxLength: 4000 },
          options: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 200 },
            minItems: 2,
            maxItems: 6,
            description:
              "Short, distinct answers, most likely first. Leave out a catch-all such as Other; the owner can always write their own.",
          },
          multiple: {
            type: "boolean",
            description:
              "true when several options can apply together; the answer then lists every one the owner picked.",
          },
        },
        required: ["question"],
        additionalProperties: false,
      },
      read_only: false,
      execute: (args) => {
        const parsed = askOwnerArgsSchema.safeParse(args);
        if (!parsed.success) {
          return {
            content: [{ type: "text", text: parsed.error.message }],
            is_error: true,
          };
        }
        const { question, options, multiple } = parsed.data;
        this.jobManager.askQuestion(agent.id, job.kind, job.name, {
          id: crypto.randomUUID(),
          text: question,
          askedAt: Date.now(),
          ...(options && { options }),
          ...(options && multiple && { multiple: true }),
        });
        this.holdForQuestion(agent.id, job.conversationId);
        void this.abort(agent, job.conversationId).catch(() => {});
        return {
          content: [
            {
              type: "text",
              text: "Asked the owner. End your turn now; the answer arrives as your next message.",
            },
          ],
        };
      },
    };
  }

  private async recordQuestion(agent: Agent, asked: JobAsked): Promise<void> {
    const { question } = asked;
    const entry = await this.openSession(agent, formatEntryId(agent.id, 1));
    await entry.session.appendEntry({
      kind: JOB_QUESTION_ENTRY,
      data: z.json().parse({
        id: question.id,
        text: question.text,
        askedAt: question.askedAt,
        ...(question.options && { options: question.options }),
        ...(question.multiple && { multiple: true }),
        kind: asked.kind,
        job: asked.name,
        timestamp: question.askedAt,
      }),
      key: `job-question:${question.id}`,
    });
  }

  private holdForQuestion(agentId: string, conversationId: string): void {
    const workspaces = this.options.workspaces;
    if (!workspaces) {
      return;
    }
    this.releaseQuestionHold(conversationId);
    const release = workspaces.keepAwake(agentId);
    const grace = this.callbacks.questionGraceMs?.() ?? 15 * 60_000;
    const timer = setTimeout(
      () => this.releaseQuestionHold(conversationId),
      grace,
    );
    timer.unref();
    this.questionHolds.set(conversationId, { release, timer });
  }

  private releaseQuestionHold(conversationId: string): void {
    const hold = this.questionHolds.get(conversationId);
    if (hold) {
      clearTimeout(hold.timer);
      hold.release();
      this.questionHolds.delete(conversationId);
    }
  }

  private async chatExcerpt(agent: Agent): Promise<string> {
    const page = await this.conversationHistory(
      agent,
      formatEntryId(agent.id, 1),
      { limit: EXCERPT_MESSAGES },
    );
    const lines: Array<string> = [];
    let length = 0;
    for (const message of page.messages.toReversed()) {
      const text = message.content.trim();
      if ((message.role !== "user" && message.role !== "assistant") || !text) {
        continue;
      }
      const line = `${message.role === "user" ? "Owner" : "Bot"}: ${clip(text, 2000)}`;
      if (length + line.length > EXCERPT_CHARS) {
        break;
      }
      lines.unshift(line);
      length += line.length;
    }
    return lines.join("\n\n");
  }

  private async reportToChat(
    agent: Agent,
    kind: JobKindName,
    name: string,
    content: string,
    shown: string,
    failure: string | undefined,
    onSubmitted: (submissionId: string) => void,
  ): Promise<void> {
    const chatId = formatEntryId(agent.id, 1);
    this.lastReportId = Math.max(Date.now(), this.lastReportId + 1);
    const eventId = jobReportRequest(kind, this.lastReportId);
    const submissionId = await this.submit(agent, chatId, content, eventId, {
      origin: { kind, name },
      input: {
        modelContent: content,
        data: {
          text: shown,
          ...(failure !== undefined && { jobFailure: failure }),
        },
      },
    });
    onSubmitted(submissionId);

    const settled = await this.wait(submissionId, agent);
    if (settled.status !== "done") {
      return;
    }
    const preview = (await this.response(agent, chatId, submissionId))
      .join("\n\n")
      .trim();
    const page = await this.conversationHistory(agent, chatId, { limit: 20 });
    const answer = page.messages.findLast(
      (message) => message.role === "assistant",
    );
    if (!preview || !answer) {
      return;
    }
    for (const listener of this.answerListeners) {
      listener({
        agentId: agent.id,
        kind,
        name,
        entryId: answer.entryId,
        preview: preview.slice(0, MESSAGE_PREVIEW_CHARS),
        eventId,
      });
    }
  }

  private jobRunner(): AxonJobRunner {
    return {
      runTurn: async (agent, conversationId, message) => {
        this.releaseQuestionHold(conversationId);
        const submissionId = await this.submit(agent, conversationId, message);
        const settled = await this.wait(submissionId, agent);
        const replies = await this.response(
          agent,
          conversationId,
          submissionId,
        );
        const usage = await this.conversationUsage(agent, conversationId);
        if (settled.status === "unanswered") {
          return {
            status: "unanswered",
            reason: settled.reason === "aborted" ? "aborted" : "error",
            ...(typeof settled.detail === "string" && {
              detail: settled.detail,
            }),
            replies,
            ...(usage && { usage }),
          };
        }
        return { status: "done", replies, ...(usage && { usage }) };
      },
      abort: (agent, conversationId) => this.abort(agent, conversationId),
      excerpt: (agent) => this.chatExcerpt(agent),
      report: ({ agent, kind, name, content, shown, failure, onSubmitted }) =>
        this.reportToChat(
          agent,
          kind,
          name,
          content,
          shown,
          failure,
          onSubmitted,
        ),
    };
  }

  onJobAnswer(listener: (answer: JobAnswer) => void): () => void {
    this.answerListeners.add(listener);
    return () => void this.answerListeners.delete(listener);
  }

  onJobQuestion(listener: (asked: JobAsked) => Promise<void>): () => void {
    this.questionListeners.add(listener);
    return () => void this.questionListeners.delete(listener);
  }

  onJobChange(listener: (agentId: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => void this.changeListeners.delete(listener);
  }

  async jobs(agent: Agent, kind: JobKindName) {
    this.jobManager.resume(agent, this.jobRunner());
    return this.jobManager.list(agent.id, kind).map((job) => ({
      name: job.name,
      conversationId: job.conversationId,
      status: job.status,
      ...(job.model && { model: job.model }),
      ...(job.usage && { usage: job.usage }),
      ...(job.question && {
        question: {
          id: job.question.id,
          text: job.question.text,
          askedAt: job.question.askedAt,
          ...(job.question.options && { options: job.question.options }),
          ...(job.question.multiple !== undefined && {
            multiple: job.question.multiple,
          }),
        },
      }),
    }));
  }

  async jobNeed(agent: Agent): Promise<"question" | "working" | undefined> {
    this.jobManager.resume(agent, this.jobRunner());
    return this.jobManager.jobNeed(agent.id);
  }

  async answerJob(
    agent: Agent,
    kind: string,
    answer: { name: string; questionId: string; text: string; by?: string },
  ): Promise<boolean> {
    if (kind !== "coding" && kind !== "desktop") {
      return false;
    }
    return this.jobManager.answerJob(agent, kind, answer, this.jobRunner());
  }

  async turnWork(
    agent: Agent,
    submissionId: string,
  ): Promise<TurnWork | undefined> {
    this.jobManager.resume(agent, this.jobRunner());
    return this.jobManager.turnWork(agent.id, submissionId);
  }

  async jobHistory(
    agent: Agent,
    kind: JobKindName,
    name: string,
    options: HistoryOptions = {},
  ) {
    const job = this.jobManager.find(agent.id, kind, name);
    if (!job) {
      throw new NotFound({
        message: `${jobKindTitle(JOB_KINDS[kind])} not found`,
      });
    }

    const page = await this.conversationHistory(agent, job.conversationId, {
      ...options,
      includeActiveAssistant: true,
    });

    return projectJobPage(page, options.before, (before) =>
      this.conversationHistory(agent, job.conversationId, {
        limit: 200,
        before,
        includeActiveAssistant: true,
      }),
    );
  }

  async response(
    _agent: Agent,
    _conversationId: string,
    submissionId: string,
  ): Promise<Array<string>> {
    const tracked = this.submissions.get(submissionId);
    if (!tracked) {
      return [];
    }
    await tracked.promise.catch(() => {});
    return [...tracked.assistantTexts];
  }

  async watch(
    agent: Agent,
    conversationId: string,
    callback: RuntimeWatch,
    options: SnapshotOptions = {},
  ): Promise<() => Promise<void>> {
    const entry = await this.openSession(agent, conversationId);
    await callback(await this.snapshot(agent, conversationId, options));

    let stopped = false;
    let queue = Promise.resolve();

    const listener = (notification: RpcNotification) => {
      if (stopped) {
        return;
      }
      if (
        notification.type === "event" ||
        notification.type === "operation_started" ||
        notification.type === "operation_finished"
      ) {
        queue = queue.then(async () => {
          if (stopped) {
            return;
          }
          await callback(await this.snapshot(agent, conversationId, options));
        });
      }
    };

    const unsubscribe = entry.session.onNotification(listener);

    return async () => {
      stopped = true;
      unsubscribe();
      await queue.catch(() => {});
    };
  }

  async abort(agent: Agent, conversationId: string): Promise<void> {
    parseEntryRef(agent.id, conversationId, "Conversation");

    const entry = this.sessions.get(conversationId);
    if (!entry || entry.session.isClosed) {
      return;
    }

    let operationId = entry.activeOperationId;
    if (!operationId) {
      const state = await entry.session.state();
      operationId = state.operation_id;
    }

    if (!operationId) {
      return;
    }

    this.abortTracker.recordAbortRequested(conversationId, operationId);
    await entry.session.abort(operationId);
  }

  async deleteAgent(agentId: string): Promise<void> {
    const matching: Array<string> = [];
    for (const entry of this.sessions.values()) {
      if (entry.agentId === agentId) {
        matching.push(entry.conversationId);
      }
    }

    await Promise.all(
      matching.map((conversationId) => this.closeSessionEntry(conversationId)),
    );

    if (existsSync(this.axonRootDir)) {
      const prefix = `${agentId}:`;
      const entries = await fs.readdir(this.axonRootDir);
      await Promise.all(
        entries
          .filter((name) => name.startsWith(prefix))
          .map((name) =>
            fs.rm(path.join(this.axonRootDir, name), {
              recursive: true,
              force: true,
            }),
          ),
      );
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.jobManager.close();
    for (const conversationId of this.questionHolds.keys()) {
      this.releaseQuestionHold(conversationId);
    }
    const pendingOpens = [...this.opening.values()];
    if (pendingOpens.length > 0) {
      await Promise.allSettled(pendingOpens);
    }
    const conversationIds = [...this.sessions.keys()];
    await Promise.all(
      conversationIds.map((conversationId) =>
        this.closeSessionEntry(conversationId),
      ),
    );
    this.localBridge?.close();
    this.localBridge = undefined;
  }
}
