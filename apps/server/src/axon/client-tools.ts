import { copyJson } from "@earendil-works/chord";
import {
  BACKGROUND_CONTEXT,
  awaitWithContext,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
  ConversationId,
  JsonObject,
  ToolDiagnostic,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Predicate } from "effect";
import {
  EVENT_PAYLOAD_TOOL_NAME,
  HISTORY_READ_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
  REQUEST_BOT_TOOL_NAME,
  SCHEDULE_TOOL_NAME,
  SEND_FILE_TOOL,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  isMcpTool,
} from "../contract/tools";

export type AxonToolDeclaration = {
  name: string;
  description: string;
  parameters: JsonObject;
  read_only: boolean;
};

export type AxonToolContent = Array<
  { type: "text"; text: string } | { type: "image"; name: string; data: string }
>;

export interface AxonToolset {
  readonly declarations: Array<AxonToolDeclaration>;
  call(
    name: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<{ content: AxonToolContent; is_error: boolean }>;
}

export type AxonToolHost = {
  readonly conversationId: ConversationId;
  readonly env?: ExecutionEnv | undefined;
};

export const MAX_TEXT_BYTES = 1024 * 1024;

const ALLOWED: ReadonlyMap<string, { readOnly: boolean }> = new Map([
  ["read_file", { readOnly: true }],
  ["write_file", { readOnly: false }],
  ["edit_file", { readOnly: false }],
  [HISTORY_SEARCH_TOOL_NAME, { readOnly: true }],
  [HISTORY_READ_TOOL_NAME, { readOnly: true }],
  [WEB_SEARCH_TOOL_NAME, { readOnly: true }],
  [WEB_EXTRACT_TOOL_NAME, { readOnly: true }],
  [EVENT_PAYLOAD_TOOL_NAME, { readOnly: true }],
  ["list_bots", { readOnly: true }],
  ["delegation_status", { readOnly: true }],
  [SCHEDULE_TOOL_NAME, { readOnly: false }],
  [REQUEST_BOT_TOOL_NAME, { readOnly: false }],
  [SEND_FILE_TOOL, { readOnly: false }],
]);

const NEEDS_ENV: ReadonlySet<string> = new Set([SEND_FILE_TOOL]);

const AXON_BUILTINS: ReadonlySet<string> = new Set([
  "codemode",
  "context_recall",
  "read",
  "write",
  "edit",
  "bash",
]);

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const IMAGE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

const TRUNCATED = "\n\n[Output truncated at 1 MiB.]";

function policy(tool: ToolRegistration, host: AxonToolHost) {
  if (
    !VALID_NAME.test(tool.name) ||
    tool.name.startsWith("mcp__") ||
    AXON_BUILTINS.has(tool.name) ||
    (tool.callers !== undefined && !tool.callers.includes("model")) ||
    (NEEDS_ENV.has(tool.name) && host.env === undefined)
  ) {
    return undefined;
  }

  return (
    ALLOWED.get(tool.name) ??
    (isMcpTool(tool.name) ? { readOnly: false } : undefined)
  );
}

function jsonObject(value: unknown): JsonObject | undefined {
  const copy = copyJson(value, { omitUndefinedProperties: true });

  return Predicate.isObject(copy) && !Array.isArray(copy) ? copy : undefined;
}

function jsonSchema(tool: ToolRegistration) {
  try {
    const schema = jsonObject(structuredClone(tool.parameters));

    return schema?.["type"] === "object" ? schema : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(error: unknown) {
  if (
    Predicate.hasProperty(error, "message") &&
    Predicate.isString(error.message)
  ) {
    return error.message || String(error);
  }

  return String(error);
}

function failure(text: string) {
  return { content: [{ type: "text" as const, text }], is_error: true };
}

function capText(text: string, budget: number) {
  const bytes = new TextEncoder().encode(text);

  if (bytes.byteLength <= budget) {
    return { text, used: bytes.byteLength, truncated: false };
  }
  let end = Math.max(
    0,
    budget - new TextEncoder().encode(TRUNCATED).byteLength,
  );

  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }

  const kept = `${new TextDecoder().decode(bytes.subarray(0, end))}${TRUNCATED}`;

  return { text: kept, used: budget, truncated: true };
}

export function axonContent(
  output: ReadonlyArray<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >,
): AxonToolContent {
  const content: AxonToolContent = [];
  let budget = MAX_TEXT_BYTES;
  let images = 0;

  const pushText = (text: string) => {
    if (budget <= 0) {
      return;
    }
    const capped = capText(text, budget);
    content.push({ type: "text", text: capped.text });
    budget = capped.truncated ? 0 : budget - capped.used;
  };

  for (const block of output) {
    if (block.type === "text") {
      pushText(block.text);
      continue;
    }
    const extension = IMAGE_EXTENSIONS.get(block.mimeType);

    if (extension === undefined) {
      pushText(
        `[Image omitted: ${block.mimeType} is not PNG, JPEG, GIF, or WebP.]`,
      );
      continue;
    }
    images += 1;
    content.push({
      type: "image",
      name: `image-${images}.${extension}`,
      data: block.data,
    });
  }

  return content;
}

const unsupported = (member: string) => (): never => {
  throw new Error(
    `ToolExecutionApi.${member} is unavailable to tools that run on Axon.`,
  );
};

function invocation(host: AxonToolHost) {
  const decoder = new TextDecoder();
  const diagnostics: Array<ToolDiagnostic> = [];
  let text = "";
  let ended = false;

  const live = () => {
    if (ended) {
      throw new Error("The tool call has ended.");
    }
  };

  const api: ToolExecutionApi = {
    get taskId(): never {
      return unsupported("taskId")();
    },
    get callId(): never {
      return unsupported("callId")();
    },
    get registry(): never {
      return unsupported("registry")();
    },
    get models(): never {
      return unsupported("models")();
    },
    conversationId: host.conversationId,
    env: host.env,
    outputWindow: undefined,
    now: () => Date.now(),
    output: (chunk) => {
      live();
      text += Predicate.isString(chunk)
        ? chunk
        : decoder.decode(chunk, { stream: true });
    },
    retainedOutput: () => ({ text, truncated: false }),
    diagnostic: (diagnostic) => {
      live();
      diagnostics.push(diagnostic);
    },
    agent: unsupported("agent"),
    details: unsupported("details"),
    commit: unsupported("commit"),
    memo: unsupported("memo"),
    createTask: unsupported("createTask"),
    getTask: unsupported("getTask"),
    waitForTask: unsupported("waitForTask"),
    conversation: unsupported("conversation"),
    executeTool: unsupported("executeTool"),
    watchDoc: unsupported("watchDoc"),
    snapshot: unsupported("snapshot"),
    snapshotAsOf: unsupported("snapshotAsOf"),
  };

  return {
    api,
    text: () => text + decoder.decode(),
    diagnostics,
    end: () => {
      ended = true;
    },
  };
}

function resultContent(
  result: ToolExecutionResult,
  current: ReturnType<typeof invocation>,
) {
  const output = result.output ?? [
    { type: "text" as const, text: current.text() },
  ];
  const notes = [...current.diagnostics, ...(result.diagnostics ?? [])].map(
    (diagnostic) => ({
      type: "text" as const,
      text: `[${diagnostic.severity}] ${diagnostic.message}`,
    }),
  );
  const content = axonContent([...output, ...notes]).filter(
    (block) => block.type === "image" || block.text !== "",
  );

  return {
    content: content.length
      ? content
      : [{ type: "text" as const, text: "(no output)" }],
    is_error: result.isError === true,
  };
}

function prepare(tool: ToolRegistration, args: unknown) {
  try {
    const prepared = jsonObject(
      tool.prepareArguments ? tool.prepareArguments(args) : args,
    );

    if (!prepared) {
      return { error: "Tool arguments must be a JSON object." };
    }
    const valid: unknown = validateToolArguments(tool, {
      type: "toolCall",
      id: "axon",
      name: tool.name,
      arguments: prepared,
    });

    return { args: valid };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

export function axonToolset(
  tools: ReadonlyArray<ToolRegistration>,
  host: AxonToolHost,
): AxonToolset {
  const offered = new Map<
    string,
    { tool: ToolRegistration; declaration: AxonToolDeclaration }
  >();

  for (const tool of tools) {
    const allowed = policy(tool, host);
    const parameters = allowed && jsonSchema(tool);

    if (!allowed || !parameters || offered.has(tool.name)) {
      continue;
    }
    offered.set(tool.name, {
      tool,
      declaration: {
        name: tool.name,
        description: tool.description,
        parameters,
        read_only: allowed.readOnly,
      },
    });
  }

  return {
    declarations: [...offered.values()].map((entry) => entry.declaration),
    async call(name, args, signal) {
      const tool = offered.get(name)?.tool;

      if (!tool) {
        return failure(`Tool ${name} is not available.`);
      }
      const prepared = prepare(tool, args);

      if ("error" in prepared) {
        return failure(`Invalid arguments for ${name}: ${prepared.error}`);
      }
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const current = invocation(host);

      try {
        signal.throwIfAborted();
        const result = await awaitWithContext(
          tool.execute(prepared.args, current.api, context),
          context,
        );

        return resultContent(result, current);
      } catch (error) {
        return signal.aborted
          ? failure("The tool call was cancelled.")
          : failure(messageOf(error));
      } finally {
        current.end();
      }
    },
  };
}
