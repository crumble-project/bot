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
import { createRegistry } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Extension,
  Harness,
  SettledSubmissionRecord,
  TaskId,
  ToolExecutionApi,
  Tx,
  UsageState,
} from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { Effect } from "effect";
import { z } from "zod";
import type { BotTool } from "../bot-ports/conversation-kind";
import { CHAT_STYLE } from "../bot-ports/conversation-kind";
import { clockInstructions, conversationInstructions } from "../bots/prompts";
import type {
  AgentRuntime,
  PreparedInput,
  RuntimeCallbacks,
  RuntimeSnapshot,
  RuntimeWatch,
  SnapshotOptions,
} from "../bots/runtime";
import { unreadableImages } from "../bots/runtime";
import type { Agent } from "../contract/agents";
import type { transcriptBlock } from "../contract/api-responses";
import { BOT_TOOL } from "../contract/tools";
import { libraryExtension } from "../files/library-tool";
import { modelBlocks } from "../files/message-files";
import type { MessageFile, ResolvedFile } from "../files/message-files";
import type { TurnWork } from "../jobs/jobs";
import { memoryExtension } from "../memory/memory-tool";
import { SOMA_TOKEN_ENV, SOMA_URL_ENV } from "../providers/soma/client";
import type { defineAnchorTask } from "../shared/anchor-task";
import { readsImages } from "../shared/attachment-rules";
import {
  durableId,
  entryIdOf,
  formatEntryId,
  formatMessageId,
  localConversationId,
  parseEntryId,
  parseEntryRef,
  submissionIdOf,
} from "../shared/entry-ids";
import { InvalidInput, NotFound } from "../shared/errors";
import { JOB_KINDS, jobKindTitle } from "../shared/job-kinds";
import type { JobKindName } from "../shared/job-kinds";
import { SkillReads, skillTool } from "../skills/skill-library";
import { skillManageTool } from "../skills/skill-manage";
import {
  BOT_MESSAGE_ENTRY,
  CALL_ENTRY,
  MESSAGE_ENTRY,
  botMessage,
  callEventData,
  contentText,
  messageOrigin,
} from "../transcript/entries";
import type { CallEventData } from "../transcript/entries";
import type { InputOrigin } from "../transcript/origins";
import type {
  BotMessageEvent,
  PageOptions,
  TranscriptMessage,
  TranscriptPage,
} from "../transcript/transcript";
import { AbortTracker } from "./abort-tracker";
import {
  AxonConversationSession,
  defaultBuiltinsForGuest,
} from "./conversation-session";
import type {
  AxonClientTool,
  AxonGuestInput,
  AxonModelBackend,
} from "./conversation-session";
import type { WorkspaceToolHookTarget } from "./guest-bridge";
import type { McpServerInput } from "./mcp-guard";
import type {
  RpcBlock,
  RpcClientToolResultBlock,
  RpcClientToolResultPayload,
  RpcHistoryEntry,
  RpcHostSection,
  RpcImageInput,
  RpcNotification,
  RpcOperationFinishedNotification,
  RpcToolDeclaration,
} from "./rpc-client";
import { listConversations, readEntries } from "./sqlite-archive";
import type { ArchivedEntry } from "./sqlite-archive";
import { prepareConversationStorage } from "./storage";

const AXON_BUILTIN_SKIPPED_TOOLS = new Set([
  "bash",
  "edit",
  "read",
  "write",
  "codemode",
  "context_recall",
]);

const AXON_RESERVED_ALIASED_TOOLS = new Set([
  "ls",
  "grep",
  "find",
  "ask_user_question",
  "web_search",
  "fetch_content",
]);

const VALID_AXON_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
]);

const VALID_TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function resolveClientToolName(rawName: string): string | null {
  if (AXON_BUILTIN_SKIPPED_TOOLS.has(rawName)) {
    return null;
  }
  const candidate = AXON_RESERVED_ALIASED_TOOLS.has(rawName)
    ? `crumble_${rawName}`
    : rawName;
  if (
    !VALID_TOOL_NAME_PATTERN.test(candidate) ||
    candidate.startsWith("mcp__")
  ) {
    return null;
  }
  return candidate;
}

type SanitizedSchemaNode = {
  type: string;
  description?: string;
  enum?: Array<string | number | boolean>;
  properties?: Record<string, SanitizedSchemaNode>;
  required?: Array<string>;
  items?: SanitizedSchemaNode;
};

function sanitizeSchemaNode(node: unknown): SanitizedSchemaNode {
  const parsed = jsonRecordSchema.safeParse(node);
  if (!parsed.success) {
    return { type: "string" };
  }
  const record = parsed.data;
  const description =
    typeof record["description"] === "string"
      ? record["description"]
      : undefined;

  let resolvedType: string | undefined;
  const rawType = record["type"];
  if (typeof rawType === "string" && VALID_AXON_SCHEMA_TYPES.has(rawType)) {
    resolvedType = rawType;
  } else if (Array.isArray(rawType)) {
    for (const entry of rawType) {
      if (typeof entry === "string" && VALID_AXON_SCHEMA_TYPES.has(entry)) {
        resolvedType = entry;
        break;
      }
    }
  }

  const unionList = Array.isArray(record["anyOf"])
    ? record["anyOf"]
    : Array.isArray(record["oneOf"])
      ? record["oneOf"]
      : undefined;

  if (!resolvedType && unionList) {
    const literalEnums: Array<string | number | boolean> = [];
    for (const branch of unionList) {
      const branchParsed = jsonRecordSchema.safeParse(branch);
      if (!branchParsed.success) {
        continue;
      }
      const branchRec = branchParsed.data;
      if (
        typeof branchRec["const"] === "string" ||
        typeof branchRec["const"] === "number" ||
        typeof branchRec["const"] === "boolean"
      ) {
        literalEnums.push(branchRec["const"]);
      } else if (
        typeof branchRec["type"] === "string" &&
        VALID_AXON_SCHEMA_TYPES.has(branchRec["type"])
      ) {
        const sanitized = sanitizeSchemaNode(branchRec);
        if (description !== undefined && sanitized.description === undefined) {
          return { ...sanitized, description };
        }
        return sanitized;
      }
    }
    if (literalEnums.length > 0) {
      const first = literalEnums[0];
      const literalType =
        typeof first === "number"
          ? "number"
          : typeof first === "boolean"
            ? "boolean"
            : "string";
      return description !== undefined
        ? { type: literalType, description, enum: literalEnums }
        : { type: literalType, enum: literalEnums };
    }
  }

  if (!resolvedType) {
    if (jsonRecordSchema.safeParse(record["properties"]).success) {
      resolvedType = "object";
    } else if (record["items"] !== undefined) {
      resolvedType = "array";
    } else {
      resolvedType = "string";
    }
  }

  const out: SanitizedSchemaNode =
    description !== undefined
      ? { type: resolvedType, description }
      : { type: resolvedType };

  if (Array.isArray(record["enum"])) {
    const validEnum = record["enum"].filter(
      (item): item is string | number | boolean =>
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean",
    );
    if (validEnum.length > 0) {
      out.enum = validEnum;
    }
  }

  if (resolvedType === "object") {
    const propsParsed = jsonRecordSchema.safeParse(record["properties"]);
    const sanitizedProps: Record<string, SanitizedSchemaNode> = {};
    if (propsParsed.success) {
      for (const [key, value] of Object.entries(propsParsed.data)) {
        sanitizedProps[key] = sanitizeSchemaNode(value);
      }
    }
    out.properties = sanitizedProps;
    if (Array.isArray(record["required"])) {
      const required = record["required"].filter(
        (key): key is string =>
          typeof key === "string" && key in sanitizedProps,
      );
      if (required.length > 0) {
        out.required = required;
      }
    }
  } else if (resolvedType === "array") {
    out.items = sanitizeSchemaNode(record["items"]);
  }

  return out;
}

const ALLOWED_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function isValidProviderModel(ref: string): boolean {
  const slash = ref.indexOf("/");
  return slash > 0 && slash < ref.length - 1;
}

function toProviderModelRef(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  const trimmed = model?.trim() ?? "";
  if (!trimmed || trimmed === "default") {
    return undefined;
  }
  if (isValidProviderModel(trimmed)) {
    return trimmed;
  }
  const trimmedProvider = provider?.trim() ?? "";
  if (trimmedProvider && trimmedProvider !== "soma") {
    return `${trimmedProvider}/${trimmed}`;
  }
  return undefined;
}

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
  workspaces?: WorkspaceToolHookTarget | undefined;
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
const DEFAULT_HISTORY_LIMIT = 50;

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
    requestId: z.string().optional(),
    timestamp: z.number().optional(),
    replyTo: z.string().optional(),
    replyPreview: z.string().optional(),
    origin: z.unknown().optional(),
    files: z.array(messageFileSchema).optional(),
  })
  .passthrough();

const messageEntryDataSchema = z
  .object({
    text: z.string(),
    requestId: z.string().optional(),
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

const archivedContentBlockSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
});

const archivedModelMessageSchema = z
  .object({
    role: z.string().optional(),
    content: z
      .union([z.string(), z.array(archivedContentBlockSchema)])
      .optional(),
    stopReason: z.string().optional(),
    timestamp: z.number().optional(),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    isError: z.boolean().optional(),
  })
  .passthrough();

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

function isCodingBot(agent: Agent): boolean {
  return (
    agent.tools.includes(BOT_TOOL.coding) ||
    agent.tools.includes(BOT_TOOL.desktop)
  );
}

function toJsonParameters(
  parameters: unknown,
): RpcToolDeclaration["parameters"] {
  try {
    const cloned: unknown = structuredClone(parameters ?? {});
    const sanitized = sanitizeSchemaNode(cloned);
    if (sanitized["type"] === "object") {
      return sanitized;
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
): ToolExecutionApi<JsonValue> {
  const registry = createRegistry().snapshot();
  return {
    taskId: durableId<TaskId>(0),
    conversationId,
    callId,
    registry,
    models,
    env: undefined,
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

function adaptBotTool(
  tool: BotTool,
  exposedName: string,
  agentId: string,
  conversationId: string,
  models: Models,
): AxonClientTool {
  const localId = localConversationId(agentId, conversationId);
  return {
    name: exposedName,
    description: tool.description,
    parameters: toJsonParameters(tool.parameters),
    read_only: tool.replay === "safe",
    execute: async (args, context) => {
      try {
        const api = createMinimalToolApi(localId, context.call.call_id, models);
        const toolContext = withAbortSignal(context.signal, BACKGROUND_CONTEXT);
        const result = await tool.execute(args ?? {}, api, toolContext);
        return mapToolOutput(result);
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

const MESSAGE_HEADER_PATTERN = /^\[message [^\]]+\]\n/;

function cleanUserDisplayText(text: string): string {
  return text.replace(MESSAGE_HEADER_PATTERN, "");
}

function mapRpcHistoryEntry(entry: RpcHistoryEntry): TranscriptMessage | null {
  if (entry.kind === "message" && entry.message) {
    const { text, transcriptBlocks } = mapRpcBlocks(entry.message.blocks);
    const meta = messageMetadataSchema.safeParse(entry.metadata);
    const role =
      entry.message.role === "tool" ? "toolResult" : entry.message.role;
    const displayContent = role === "user" ? cleanUserDisplayText(text) : text;
    const displayBlocks =
      role === "user"
        ? transcriptBlocks.map((block, index) =>
            index === 0 && block.type === "text"
              ? { ...block, text: cleanUserDisplayText(block.text) }
              : block,
          )
        : transcriptBlocks;
    const message: TranscriptMessage = {
      id: formatMessageId(entry.id, 0),
      entryId: entry.id,
      role,
      content: displayContent,
      ...(displayBlocks.length > 0 && { blocks: displayBlocks }),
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
    }

    return message;
  }

  if (entry.kind === "client" && entry.client_kind === BOT_MESSAGE_ENTRY) {
    const parsed = botMessage.safeParse(entry.data);
    if (!parsed.success) {
      return null;
    }
    return {
      id: formatMessageId(entry.id, 0),
      entryId: entry.id,
      role: "assistant",
      kind: BOT_MESSAGE_ENTRY,
      content: parsed.data.content,
      communication: parsed.data.communication,
      ...(parsed.data.timestamp !== undefined && {
        timestamp: parsed.data.timestamp,
      }),
    };
  }

  if (entry.kind === "client" && entry.client_kind === CALL_ENTRY) {
    const parsed = callEventData.safeParse(entry.data);
    if (!parsed.success) {
      return null;
    }
    return {
      id: formatMessageId(entry.id, 0),
      entryId: entry.id,
      role: "system",
      kind: CALL_ENTRY,
      content: "",
      call: {
        callId: parsed.data.callId,
        direction: parsed.data.direction,
        ...(parsed.data.callee !== undefined && { callee: parsed.data.callee }),
      },
      ...(parsed.data.timestamp !== undefined && {
        timestamp: parsed.data.timestamp,
      }),
    };
  }

  return null;
}

function extractArchivedText(
  content:
    | string
    | Array<z.infer<typeof archivedContentBlockSchema>>
    | undefined,
): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return contentText(undefined);
  }
  return content
    .flatMap((block) =>
      block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function mapArchivedEntry(
  agentId: string,
  entry: ArchivedEntry,
): Array<TranscriptMessage> {
  const entryId = formatEntryId(agentId, entry.id);

  if (entry.kind === BOT_MESSAGE_ENTRY) {
    const parsed = botMessage.safeParse(entry.data);
    if (!parsed.success) {
      return [];
    }
    return [
      {
        id: formatMessageId(entryId, 0),
        entryId,
        role: "assistant",
        kind: BOT_MESSAGE_ENTRY,
        content: parsed.data.content,
        communication: parsed.data.communication,
        ...(parsed.data.timestamp !== undefined && {
          timestamp: parsed.data.timestamp,
        }),
      },
    ];
  }

  if (entry.kind === CALL_ENTRY) {
    const parsed = callEventData.safeParse(entry.data);
    if (!parsed.success) {
      return [];
    }
    return [
      {
        id: formatMessageId(entryId, 0),
        entryId,
        role: "system",
        kind: CALL_ENTRY,
        content: "",
        call: {
          callId: parsed.data.callId,
          direction: parsed.data.direction,
          ...(parsed.data.callee !== undefined && {
            callee: parsed.data.callee,
          }),
        },
        ...(parsed.data.timestamp !== undefined && {
          timestamp: parsed.data.timestamp,
        }),
      },
    ];
  }

  if (Array.isArray(entry.model) && entry.model.length > 0) {
    const messages: Array<TranscriptMessage> = [];
    for (const [index, raw] of entry.model.entries()) {
      const parsed = archivedModelMessageSchema.safeParse(raw);
      if (!parsed.success || !parsed.data.role) {
        continue;
      }
      const dataParsed = messageMetadataSchema.safeParse(entry.data);
      const text = extractArchivedText(parsed.data.content);
      const message: TranscriptMessage = {
        id: formatMessageId(entryId, index),
        entryId,
        role: parsed.data.role,
        content: text,
        ...(parsed.data.stopReason !== undefined && {
          stopReason: parsed.data.stopReason,
        }),
        ...(parsed.data.timestamp !== undefined && {
          timestamp: parsed.data.timestamp,
        }),
        ...(parsed.data.toolCallId !== undefined && {
          toolCallId: parsed.data.toolCallId,
        }),
        ...(parsed.data.toolName !== undefined && {
          toolName: parsed.data.toolName,
        }),
        ...(parsed.data.isError !== undefined && {
          isError: parsed.data.isError,
        }),
      };

      if (dataParsed.success) {
        if (dataParsed.data.requestId !== undefined) {
          message.requestId = dataParsed.data.requestId;
        }
        if (dataParsed.data.files !== undefined) {
          message.files = dataParsed.data.files;
        }
      }
      messages.push(message);
    }
    return messages;
  }

  if (entry.kind === MESSAGE_ENTRY) {
    const parsed = messageEntryDataSchema.safeParse(entry.data);
    if (parsed.success) {
      return [
        {
          id: formatMessageId(entryId, 0),
          entryId,
          role: "user",
          content: parsed.data.text,
          ...(parsed.data.requestId !== undefined && {
            requestId: parsed.data.requestId,
          }),
        },
      ];
    }
  }

  return [];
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
    ...(requestId !== undefined && { requestId }),
    ...(origin !== undefined && { origin }),
    ...(files.length > 0 && { files }),
    ...(typeof preparedData["replyTo"] === "string" && {
      replyTo: preparedData["replyTo"],
    }),
    ...(typeof preparedData["replyPreview"] === "string" && {
      replyPreview: preparedData["replyPreview"],
    }),
  };

  return z.json().parse(metadata);
}

export class AxonAgentRuntime implements AgentRuntime {
  private readonly dataDir: string;
  private readonly axonRootDir: string;
  private readonly callbacks: RuntimeCallbacks;
  private readonly options: AxonAgentRuntimeOptions;
  private readonly skillReads = new SkillReads();
  private readonly abortTracker: AbortTracker;
  private readonly sessions = new Map<string, ActiveSessionEntry>();
  private readonly opening = new Map<string, Promise<ActiveSessionEntry>>();
  private readonly submissions = new Map<string, TrackedSubmission>();
  private readonly nextAnchoredId = new Map<string, number>();
  private nextSubmissionSeq = 1;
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

  private legacySqlitePathFor(agentId: string): string | undefined {
    if (
      !agentId ||
      agentId.includes("/") ||
      agentId.includes("\\") ||
      agentId.includes("..") ||
      agentId.includes("\0")
    ) {
      return undefined;
    }
    const resolved = path.resolve(this.dataDir, `${agentId}.sqlite`);
    if (path.dirname(resolved) !== this.dataDir) {
      return undefined;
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

  private async resolveBackend(agent: Agent): Promise<AxonModelBackend> {
    if (this.options.backend !== undefined) {
      if (typeof this.options.backend === "function") {
        return this.options.backend(agent, this.callbacks.models);
      }
      return this.options.backend;
    }

    const auth = await this.callbacks.models.getAuth("soma");
    const endpoint = auth?.auth.baseUrl ?? process.env[SOMA_URL_ENV]?.trim();
    const token = auth?.auth.apiKey ?? process.env[SOMA_TOKEN_ENV]?.trim();

    if (!endpoint || !token) {
      throw new Error(
        "Soma credentials are not configured for AxonAgentRuntime",
      );
    }

    const knownModels = new Set<string>();
    for (const model of this.callbacks.models.getModels("soma")) {
      if (isValidProviderModel(model.id)) {
        knownModels.add(model.id);
      }
    }

    const desktopRef = toProviderModelRef(
      agent.desktopModel?.provider,
      agent.desktopModel?.model,
    );
    if (desktopRef && knownModels.has(desktopRef)) {
      knownModels.add(desktopRef);
    }

    let defaultModel = toProviderModelRef(agent.provider, agent.model);
    if (
      !defaultModel &&
      agent.model.trim() &&
      agent.model.trim() !== "default"
    ) {
      const suffix = `/${agent.model.trim()}`;
      for (const candidate of knownModels) {
        if (candidate.endsWith(suffix)) {
          defaultModel = candidate;
          break;
        }
      }
    }
    if (
      defaultModel &&
      knownModels.size > 0 &&
      !knownModels.has(defaultModel)
    ) {
      const bare = defaultModel.slice(defaultModel.indexOf("/") + 1);
      const suffix = `/${bare}`;
      let matched: string | undefined;
      for (const candidate of knownModels) {
        if (candidate.endsWith(suffix)) {
          matched = candidate;
          break;
        }
      }
      defaultModel = matched ?? [...knownModels][0];
    }
    if (!defaultModel) {
      defaultModel = [...knownModels][0];
    }
    if (!defaultModel) {
      throw new Error(
        `No valid provider/model available on Soma for bot "${agent.name}" (configured: ${agent.provider}/${agent.model})`,
      );
    }
    knownModels.add(defaultModel);

    const rawThinking = agent.inference?.thinkingLevel ?? "off";
    const defaultThinking = ALLOWED_THINKING_LEVELS.has(rawThinking)
      ? rawThinking
      : "off";

    return {
      kind: "soma",
      soma: { endpoint, token },
      models: [...knownModels],
      defaultModel,
      defaultThinking,
    };
  }

  private async buildHostPrompt(agent: Agent): Promise<{
    system: string;
    sections: Array<RpcHostSection>;
  }> {
    const skills = await Effect.runPromise(
      this.callbacks.skillLibrary.available(agent),
    );
    const memory = await this.callbacks.readMemory(agent.id);
    const clock = clockInstructions(this.callbacks.ownerTimezone);
    const system = conversationInstructions(
      agent,
      skills,
      memory,
      CHAT_STYLE.prompt ?? {},
      clock,
    );
    const sections: Array<RpcHostSection> = [{ name: "clock", text: clock }];
    if (memory.trim()) {
      sections.push({ name: "memory", text: memory.trim() });
    }
    return { system, sections };
  }

  private async collectClientTools(
    agent: Agent,
    conversationId: string,
  ): Promise<Array<AxonClientTool>> {
    const currentAgent = () => {
      const current = this.callbacks.currentAgent(agent);
      if (!current?.enabled) {
        throw new Error("Skill access is disabled for this bot");
      }
      return current;
    };

    const skills = await Effect.runPromise(
      this.callbacks.skillLibrary.available(agent),
    );
    const tools: Array<BotTool> = [];

    if (agent.tools.includes(BOT_TOOL.memory)) {
      const { tool: memory } = memoryExtension(
        agent,
        this.callbacks,
        this.callbacks.currentAgent,
      );
      tools.push(memory);
    }

    if (skills.length > 0) {
      tools.push(
        skillTool({
          skills: async () =>
            Effect.runPromise(
              this.callbacks.skillLibrary.available(currentAgent()),
            ),
          used: async (loaded, runKey) => {
            this.skillReads.mark(runKey, loaded.id);
            await Effect.runPromise(this.callbacks.skillLibrary.used(loaded));
          },
        }),
      );
    }

    tools.push(
      skillManageTool({
        library: this.callbacks.skillLibrary,
        reads: this.skillReads,
        agent: currentAgent,
      }),
    );

    const library = libraryExtension({
      agent,
      library: this.callbacks.library,
      libraries: () => [{ kind: "bot", agentId: agent.id }],
      workspace: isCodingBot(agent),
    });
    for (const tool of library.tools ?? []) {
      tools.push(tool);
    }

    const extensions: Array<Extension> = [
      ...(await this.callbacks.extensions(agent)),
    ];
    for (const extension of extensions) {
      for (const tool of extension.tools ?? []) {
        if (tool.name !== CODEMODE_TOOL_NAME) {
          tools.push(tool);
        }
      }
    }

    const seen = new Set<string>();
    const adapted: Array<AxonClientTool> = [];
    for (const tool of tools) {
      const exposedName = resolveClientToolName(tool.name);
      if (!exposedName || seen.has(exposedName)) {
        continue;
      }
      seen.add(exposedName);
      adapted.push(
        adaptBotTool(
          tool,
          exposedName,
          agent.id,
          conversationId,
          this.callbacks.models,
        ),
      );
    }

    return adapted;
  }

  private async resolveMcpConfig(agent: Agent): Promise<AxonMcpServerConfig> {
    if (!this.options.mcpServers) {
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
      const backend = await this.resolveBackend(agent);
      const host = await this.buildHostPrompt(agent);
      const clientTools = await this.collectClientTools(agent, conversationId);
      const mcp = await this.resolveMcpConfig(agent);
      const guest = this.resolveGuest(agent);
      const coding = isCodingBot(agent) && guest === undefined;
      const hasGuest = guest !== undefined || coding;

      const openWithResume = (resumeId: string | undefined) =>
        AxonConversationSession.open({
          conversationId,
          agentId: agent.id,
          storageDir,
          cwd: this.options.cwd ?? storageDir,
          backend,
          host,
          axonBin:
            this.options.axonBin ?? process.env["CRUMBLE_AXON_BIN"]?.trim(),
          resume: resumeId,
          autoContinue: resumeId !== undefined,
          coding,
          guest,
          workspaces: hasGuest ? this.options.workspaces : undefined,
          onSyncError: this.options.onSyncError,
          builtins: defaultBuiltinsForGuest(hasGuest),
          clientTools,
          mcpServers: mcp.servers,
          trustedMcpUrls: mcp.trustedUrls,
          abortTracker: this.abortTracker,
          agentsDir: this.dataDir,
          shutdownTimeoutMs: this.options.shutdownTimeoutMs,
          helloTimeoutMs: this.options.helloTimeoutMs,
        });

      let session: AxonConversationSession;
      try {
        session = await openWithResume(savedSessionId);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (savedSessionId && msg.includes("no session with id")) {
          await fs
            .rm(path.join(storageDir, SESSION_ID_FILE), { force: true })
            .catch(() => {});
          session = await openWithResume(undefined);
        } else {
          throw error;
        }
      }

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
    const { sections } = await this.buildHostPrompt(agent);
    await entry.session.setSections(sections);

    const clientTools = await this.collectClientTools(
      agent,
      entry.conversationId,
    );
    await entry.session.setTools({
      builtins: defaultBuiltinsForGuest(entry.session.hasGuest),
      tools: clientTools,
    });

    const mcp = await this.resolveMcpConfig(agent);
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

  private readLegacyTranscript(
    agentId: string,
    conversationId: string,
    options: HistoryOptions = {},
  ): TranscriptPage {
    const dbPath = this.legacySqlitePathFor(agentId);
    if (!dbPath || !existsSync(dbPath)) {
      return { messages: [], hasMore: false, oldestEntryId: null };
    }

    const conversations = listConversations(dbPath);
    if (conversations.length === 0) {
      return { messages: [], hasMore: false, oldestEntryId: null };
    }

    const parsedId = parseEntryId(conversationId, agentId);
    let targetId: number | undefined;
    if (
      typeof parsedId === "number" &&
      conversations.some((conv) => conv.id === parsedId)
    ) {
      targetId = parsedId;
    } else {
      const root =
        conversations.find(
          (conv) =>
            conv.ownerConversationId === null &&
            conv.ownerTaskId === null &&
            conv.parentConversationId === null,
        ) ?? conversations[0];
      targetId = root?.id;
    }

    if (targetId === undefined) {
      return { messages: [], hasMore: false, oldestEntryId: null };
    }

    let beforeEntryId: number | undefined;
    if (options.before) {
      const parsedBefore = parseEntryId(options.before, agentId);
      if (typeof parsedBefore === "number") {
        beforeEntryId = parsedBefore;
      }
    }

    const limit = options.limit ?? DEFAULT_HISTORY_LIMIT;
    const page = readEntries(dbPath, targetId, {
      order: "descending",
      limit,
      beforeEntryId,
    });

    const chronological = [...page.entries].reverse();
    let messages = chronological.flatMap((entry) =>
      mapArchivedEntry(agentId, entry),
    );
    if (!options.includeActiveAssistant) {
      messages = hideIncompleteAssistant(messages);
    }

    const oldestEntryId =
      chronological.length > 0 && chronological[0]
        ? formatEntryId(agentId, chronological[0].id)
        : null;

    return {
      messages,
      hasMore: page.hasMore,
      oldestEntryId,
    };
  }

  activeSessionCount(): number {
    return this.sessions.size;
  }

  async documents(_agent: Agent): Promise<Harness> {
    throw new Error("documents() is not supported by AxonAgentRuntime");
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
        models[key] = {
          input: state.usage.input,
          output: state.usage.output,
          cacheRead: state.usage.cache_read,
          cacheWrite: state.usage.cache_write,
          totalTokens,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: state.usage.cost,
          },
        };
      }
    }

    return { models, tools: {} };
  }

  async openChat(agent: Agent): Promise<string> {
    const reference = formatEntryId(agent.id, 1);
    const entry = await this.openSession(agent, reference);
    await this.syncSessionConfig(entry, agent);
    return reference;
  }

  async openAnchored(
    agent: Agent,
    _anchor: ReturnType<typeof defineAnchorTask>,
    _init: (tx: Tx, id: ConversationId) => Promise<void>,
  ): Promise<string> {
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
    _agent: Agent,
    text: string,
    replyTo: string | undefined,
  ): Promise<PreparedInput> {
    if (!replyTo) {
      return { modelContent: text, data: { text } };
    }
    return {
      modelContent: text,
      data: { text, replyTo },
    };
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
    const metadata = buildEntryMetadata(
      requestId,
      options.origin,
      files.map((item) => item.file),
      prepared.data,
    );

    const state = await entry.session.state();
    const seq = this.nextSubmissionSeq;
    this.nextSubmissionSeq += 1;
    const submissionId = String(seq);

    if (state.running && state.operation_id) {
      await entry.session.followUp({
        operation_id: state.operation_id,
        text: prepared.modelContent,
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
          settlementFromOperation(seq, localId, requestId, finished),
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
      text: prepared.modelContent,
      ...(images.length > 0 && { images }),
      ...(requestId !== undefined && { key: requestId }),
      metadata,
    });

    if ("duplicate" in result) {
      unsubscribe();
      const settled: SettledSubmissionRecord = {
        id: submissionIdOf(seq),
        conversationId: localId,
        ...(requestId !== undefined && { requestId }),
        type: "input",
        status: "done",
        entry: entryIdOf(seq),
        answer: entryIdOf(seq),
      };
      this.submissions.set(submissionId, {
        seq,
        agentId: agent.id,
        conversationId,
        operationId: null,
        requestId,
        assistantTexts,
        promise: Promise.resolve(settled),
      });
      return submissionId;
    }

    targetOperationId = result.operation_id;
    entry.activeOperationId = result.operation_id;
    this.abortTracker.recordRunStarted(conversationId, result.operation_id);

    const promise = entry.session
      .waitForOperationFinished(result.operation_id)
      .then((finished) =>
        settlementFromOperation(seq, localId, requestId, finished),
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

  async recordCallEvent(
    agent: Agent,
    conversationId: string,
    event: CallEventData,
    requestId: string,
  ): Promise<void> {
    const entry = await this.openSession(agent, conversationId);
    await entry.session.appendEntry({
      kind: CALL_ENTRY,
      data: z.json().parse({
        ...event,
        timestamp: Date.now(),
      }),
      key: requestId,
    });
  }

  async attachment(
    _agent: Agent,
    _entryId: string,
    _index: number,
  ): Promise<never> {
    throw new NotFound({ message: "Attachment not found" });
  }

  async wait(
    submissionId: string,
    _agent: Agent,
    _context: PiContext = BACKGROUND_CONTEXT,
  ): Promise<SettledSubmissionRecord> {
    const tracked = this.submissions.get(submissionId);
    if (!tracked) {
      throw new Error("Submission not found");
    }
    return tracked.promise;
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
      const page = await sessionEntry.session.historyPage({
        ...(options.before !== undefined && { before_id: options.before }),
      });

      let mapped = page.entries
        .map((entry) => mapRpcHistoryEntry(entry))
        .filter((item): item is TranscriptMessage => item !== null);

      if (!options.includeActiveAssistant) {
        mapped = hideIncompleteAssistant(mapped);
      }

      const limit = options.limit;
      let hasMore = page.has_more;
      if (limit !== undefined && mapped.length > limit) {
        mapped = mapped.slice(mapped.length - limit);
        hasMore = true;
      }

      if (mapped.length > 0) {
        const enriched = await this.currentFiles(agent.id, mapped);
        return {
          messages: enriched,
          hasMore,
          oldestEntryId: enriched[0]?.entryId ?? null,
        };
      }
    }

    const legacy = this.readLegacyTranscript(agent.id, conversationId, options);
    return {
      ...legacy,
      messages: await this.currentFiles(agent.id, legacy.messages),
    };
  }

  async jobs(_agent: Agent, _kind: JobKindName) {
    return [];
  }

  async jobNeed(_agent: Agent): Promise<"question" | "working" | undefined> {
    return undefined;
  }

  async answerJob(
    _agent: Agent,
    _kind: string,
    _answer: { name: string; questionId: string; text: string; by?: string },
  ): Promise<boolean> {
    return false;
  }

  async turnWork(
    _agent: Agent,
    _submissionId: string,
  ): Promise<TurnWork | undefined> {
    return undefined;
  }

  async jobHistory(
    _agent: Agent,
    kind: JobKindName,
    _name: string,
    _options: HistoryOptions = {},
  ): Promise<never> {
    throw new NotFound({
      message: `${jobKindTitle(JOB_KINDS[kind])} not found`,
    });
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
  }
}
