import { randomUUID } from "node:crypto";
import { copyJson } from "@earendil-works/chord";
import type { JsonValue } from "@earendil-works/chord";
import {
  BACKGROUND_CONTEXT,
  awaitWithContext,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Predicate } from "effect";
import type { BotTool, BotToolResult } from "../bot-ports/bot-tools";
import type { ChatEntries } from "../chat-log/chat-entries";
import type {
  ConversationId,
  EntryDraft,
  JsonObject,
} from "../chat-log/records";
import { AXON_TOOL_ENTRY } from "../transcript/entries";
import type { WorkspaceEnv } from "../workspaces/workspace-env";
import {
  COMPUTER_USE_TOOL_NAME,
  DESKTOP_SCREENSHOT_TOOL_NAME,
  DISPLAY_TOOL_NAME,
  EVENT_PAYLOAD_TOOL_NAME,
  HISTORY_READ_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
  MARK_QUESTION_TOOL_NAME,
  REACTION_TOOL_NAME,
  REQUEST_BOT_TOOL_NAME,
  REQUEST_CREDENTIAL_TOOL_NAME,
  REQUEST_LOGIN_TOOL_NAME,
  SCHEDULE_TOOL_NAME,
  SEND_FILE_TOOL,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WORKSPACE_PACKAGES_TOOL,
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
    callId?: string,
  ): Promise<{ content: AxonToolContent; is_error: boolean }>;
}

export type AxonDelivery = {
  readonly callId: string;
  readonly name: string;
  readonly args: JsonObject;
  readonly output: ToolResultMessage["content"];
  readonly details: JsonValue | undefined;
};

export type AxonToolHost = {
  readonly conversationId: ConversationId;
  // The turn's input came from the owner. Owner-only tools need it; event,
  // automation, and other turns run without them.
  readonly owner?: boolean | undefined;
  readonly env?: WorkspaceEnv | undefined;
  readonly deliver?: ((delivery: AxonDelivery) => Promise<void>) | undefined;
};

export const MAX_TEXT_BYTES = 1024 * 1024;

// How Axon may use each Crumble tool:
// - readOnly: it changes nothing, so Axon may run it in an aside.
// - env: it reaches the bot's workspace through the host's env.
// - owner: it acts as the owner, so only the owner's own turns get it: an
//   event or automation turn carries text from outside the chat.
// - delivered: the chat shows its result, so a successful call is saved as a
//   chat entry, and the tool is offered only when the host can save one.
type ToolPolicy = {
  readonly readOnly: boolean;
  readonly env?: true;
  readonly owner?: true;
  readonly delivered?: true;
};

const READS: ToolPolicy = { readOnly: true };
const WRITES: ToolPolicy = { readOnly: false };
const SHOWN: ToolPolicy = { readOnly: false, delivered: true };

const POLICIES: ReadonlyMap<string, ToolPolicy> = new Map([
  ["read_file", READS],
  ["write_file", WRITES],
  ["edit_file", WRITES],
  [HISTORY_SEARCH_TOOL_NAME, READS],
  [HISTORY_READ_TOOL_NAME, READS],
  [WEB_SEARCH_TOOL_NAME, READS],
  [WEB_EXTRACT_TOOL_NAME, READS],
  [EVENT_PAYLOAD_TOOL_NAME, READS],
  ["list_bots", READS],
  ["delegation_status", READS],
  ["delegate", WRITES],
  ["ask_bot", WRITES],
  [SCHEDULE_TOOL_NAME, WRITES],
  [REACTION_TOOL_NAME, SHOWN],
  [DISPLAY_TOOL_NAME, SHOWN],
  [MARK_QUESTION_TOOL_NAME, SHOWN],
  [REQUEST_CREDENTIAL_TOOL_NAME, SHOWN],
  [REQUEST_LOGIN_TOOL_NAME, SHOWN],
  [REQUEST_BOT_TOOL_NAME, SHOWN],
  [DESKTOP_SCREENSHOT_TOOL_NAME, SHOWN],
  [SEND_FILE_TOOL, { ...SHOWN, env: true }],
  [WORKSPACE_PACKAGES_TOOL, { ...WRITES, env: true }],
  [COMPUTER_USE_TOOL_NAME, { ...WRITES, env: true, owner: true }],
]);

// The tools an aside may use, when the bot was granted them and they are
// declared read-only: it answers a question while the bot's turn runs, so it
// only reads. read_file reads the bot's own profile files, such as its
// memory, not the workspace; no aside tool reaches the workspace, the
// desktop, other bots, or schedules.
export const ASIDE_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  HISTORY_SEARCH_TOOL_NAME,
  HISTORY_READ_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
]);

export const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set(
  [...POLICIES].flatMap(([name, policy]) => (policy.owner ? [name] : [])),
);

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

function policyOf(tool: BotTool, host: AxonToolHost) {
  if (
    !VALID_NAME.test(tool.name) ||
    tool.name.startsWith("mcp__") ||
    AXON_BUILTINS.has(tool.name)
  ) {
    return undefined;
  }
  const policy =
    POLICIES.get(tool.name) ?? (isMcpTool(tool.name) ? WRITES : undefined);

  if (
    !policy ||
    (policy.env && host.env === undefined) ||
    (policy.owner && host.owner !== true) ||
    (policy.delivered && host.deliver === undefined)
  ) {
    return undefined;
  }

  return policy;
}

function jsonObject(value: unknown): JsonObject | undefined {
  const copy = copyJson(value, { omitUndefinedProperties: true });

  return Predicate.isObject(copy) && !Array.isArray(copy) ? copy : undefined;
}

function jsonSchema(tool: BotTool) {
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

function resultContent(result: BotToolResult) {
  const content = axonContent(result.output ?? []).filter(
    (block) => block.type === "image" || block.text !== "",
  );

  return {
    content: content.length
      ? content
      : [{ type: "text" as const, text: "(no output)" }],
    is_error: result.isError === true,
  };
}

function prepare(tool: BotTool, args: unknown) {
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

async function deliver(
  send: (delivery: AxonDelivery) => Promise<void>,
  delivery: AxonDelivery,
) {
  try {
    await send(delivery);

    return undefined;
  } catch (error) {
    return failure(
      `${delivery.name} ran, but the chat could not show the result: ${messageOf(error)}. Tell the owner instead of calling ${delivery.name} again.`,
    );
  }
}

const ZERO_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const axonToolRequest = (requestId: string, callId: string) =>
  `axon-tool:${requestId}:${callId}`;

export function axonDeliveryEntry(
  model: { provider: string; model: string },
  requestId: string,
  delivery: AxonDelivery,
): EntryDraft {
  const id = `axon_${delivery.callId.replaceAll(/[^A-Za-z0-9_-]/g, "_")}`.slice(
    0,
    64,
  );
  const timestamp = Date.now();
  const call: AssistantMessage = {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id,
        name: delivery.name,
        arguments: delivery.args,
      },
    ],
    api: "axon",
    provider: model.provider,
    model: model.model,
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp,
  };
  const result: ToolResultMessage = {
    role: "toolResult",
    toolCallId: id,
    toolName: delivery.name,
    content: delivery.output,
    ...(delivery.details !== undefined && { details: delivery.details }),
    isError: false,
    timestamp,
  };

  return {
    kind: AXON_TOOL_ENTRY,
    data: { requestId, engine: "axon" },
    model: [call, result],
  };
}

export function axonDeliver(
  conversation: Pick<ChatEntries, "submit">,
  model: { provider: string; model: string },
  requestId: string,
) {
  return async (delivery: AxonDelivery) => {
    const write = await conversation.submit(
      {
        type: "write",
        requestId: axonToolRequest(requestId, delivery.callId),
        entry: axonDeliveryEntry(model, requestId, delivery),
      },
      BACKGROUND_CONTEXT,
    );
    const written = await write.wait(BACKGROUND_CONTEXT);

    if (written.status !== "done") {
      throw new Error("the chat did not save it");
    }
  };
}

// callId, from Axon, stays the same for one model call of a tool across a
// resume; a tool uses it as an idempotency key.
export function axonToolset(
  tools: ReadonlyArray<BotTool>,
  host: AxonToolHost,
): AxonToolset {
  const offered = new Map<
    string,
    { tool: BotTool; policy: ToolPolicy; declaration: AxonToolDeclaration }
  >();

  for (const tool of tools) {
    const policy = policyOf(tool, host);
    const parameters = policy && jsonSchema(tool);

    if (!policy || !parameters || offered.has(tool.name)) {
      continue;
    }
    offered.set(tool.name, {
      tool,
      policy,
      declaration: {
        name: tool.name,
        description: tool.description,
        parameters,
        read_only: policy.readOnly,
      },
    });
  }

  return {
    declarations: [...offered.values()].map((entry) => entry.declaration),
    async call(name, args, signal, axonCallId) {
      const entry = offered.get(name);

      if (!entry) {
        return failure(`Tool ${name} is not available.`);
      }
      const { tool, policy } = entry;
      const prepared = prepare(tool, args);

      if ("error" in prepared) {
        return failure(`Invalid arguments for ${name}: ${prepared.error}`);
      }
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const callId = axonCallId ?? randomUUID();

      try {
        signal.throwIfAborted();
        const result = await awaitWithContext(
          tool.execute(
            prepared.args,
            { conversationId: host.conversationId, callId, env: host.env },
            context,
          ),
          context,
        );
        const content = resultContent(result);

        if (policy.delivered && !content.is_error && host.deliver) {
          const delivered = await deliver(host.deliver, {
            callId,
            name,
            args: jsonObject(prepared.args) ?? {},
            output: result.output ?? [],
            details: result.details,
          });

          if (delivered) {
            return delivered;
          }
        }

        return content;
      } catch (error) {
        return signal.aborted
          ? failure("The tool call was cancelled.")
          : failure(messageOf(error));
      }
    },
  };
}
