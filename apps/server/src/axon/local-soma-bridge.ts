import { randomBytes, randomUUID } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context as PiAiContext,
  JsonObject,
  Message,
  Model,
  Models,
  SimpleStreamOptions,
  ThinkingLevel,
  Tool,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { z } from "zod";
import { errorText } from "../shared/errors";

const SOMA_HEADERS = {
  "Content-Type": "application/json",
  "Soma-Protocol": "2",
};

const blockSchema = z.object({
  type: z.enum(["text", "thinking", "tool_call", "image"]),
  text: z.string().optional(),
  callId: z.string().optional(),
  name: z.string().optional(),
  args: z.record(z.string(), z.json()).optional(),
  mime: z.string().optional(),
  blob: z.string().optional(),
});

const messageSchema = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  blocks: z
    .array(blockSchema)
    .nullish()
    .transform((value) => value ?? []),
  callId: z.string().nullish(),
  toolName: z.string().nullish(),
  isError: z.boolean().nullish(),
});

const streamRequestSchema = z.object({
  upstream: z.string().nullish(),
  request: z.object({
    upstream: z.string().nullish(),
    model: z.string(),
    system: z
      .string()
      .nullish()
      .transform((value) => value ?? ""),
    thinking: z.string().nullish(),
    messages: z
      .array(messageSchema)
      .nullish()
      .transform((value) => value ?? []),
    tools: z
      .array(
        z.object({
          name: z.string(),
          description: z
            .string()
            .nullish()
            .transform((value) => value ?? ""),
          schema: z.unknown().optional(),
        }),
      )
      .nullish()
      .transform((value) => value ?? []),
  }),
});

type DecodedMessage = z.infer<typeof messageSchema>;

const THINKING_LEVELS = new Map<string, ThinkingLevel>([
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
]);

function toPiMessages(
  messages: Array<DecodedMessage>,
  model: Model<Api>,
): Array<Message> {
  const now = Date.now();
  const result: Array<Message> = [];

  for (const message of messages) {
    if (message.role === "user") {
      const content = message.blocks.flatMap((block) =>
        block.type === "text" && block.text !== undefined
          ? [{ type: "text" as const, text: block.text }]
          : [],
      );
      const user: UserMessage = {
        role: "user",
        content: content.length ? content : "",
        timestamp: now,
      };
      result.push(user);
      continue;
    }

    if (message.role === "tool") {
      const content = message.blocks.flatMap((block) =>
        block.type === "text" && block.text !== undefined
          ? [{ type: "text" as const, text: block.text }]
          : [],
      );
      const toolResult: ToolResultMessage = {
        role: "toolResult",
        toolCallId: message.callId ?? "",
        toolName: message.toolName ?? "",
        content: content.length ? content : [{ type: "text", text: "" }],
        isError: message.isError === true,
        timestamp: now,
      };
      result.push(toolResult);
      continue;
    }

    const content: AssistantMessage["content"] = [];
    for (const block of message.blocks) {
      if (block.type === "text" && block.text !== undefined) {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "thinking" && block.text !== undefined) {
        content.push({ type: "thinking", thinking: block.text });
      } else if (block.type === "tool_call" && block.name) {
        content.push({
          type: "toolCall",
          id: block.callId ?? randomUUID(),
          name: block.name,
          arguments: block.args ?? {},
        });
      }
    }

    const assistant: AssistantMessage = {
      role: "assistant",
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: now,
    };
    result.push(assistant);
  }

  return result;
}

function toSomaStopReason(reason: AssistantMessage["stopReason"]): string {
  if (reason === "toolUse") {
    return "tool_calls";
  }
  if (reason === "length" || reason === "aborted" || reason === "error") {
    return reason;
  }
  return "stop";
}

type SomaBlock =
  | { type: "text" | "thinking"; text: string }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      args: JsonObject;
    };

function toSomaBlocks(message: AssistantMessage): Array<SomaBlock> {
  const blocks: Array<SomaBlock> = [];
  for (const part of message.content) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "thinking") {
      blocks.push({ type: "thinking", text: part.thinking });
    } else if (part.type === "toolCall") {
      blocks.push({
        type: "tool_call",
        callId: part.id,
        name: part.name,
        args: part.arguments,
      });
    }
  }
  return blocks;
}

function parseProviderModel(
  upstream: string | null | undefined,
  modelId: string,
) {
  if (upstream && upstream !== "local") {
    return { provider: upstream, model: modelId };
  }
  const slash = modelId.indexOf("/");
  if (slash > 0 && slash < modelId.length - 1) {
    return {
      provider: modelId.slice(0, slash),
      model: modelId.slice(slash + 1),
    };
  }
  return { provider: upstream ?? "local", model: modelId };
}

export type LocalSomaBridge = {
  readonly endpoint: string;
  readonly token: string;
  readonly close: () => void;
};

export function startLocalSomaBridge(models: Models): LocalSomaBridge {
  const token = randomBytes(24).toString("hex");

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response(
          JSON.stringify({
            provider: false,
            kind: "auth",
            status: 401,
            retryAfterMs: 0,
            message: "Unauthorized",
          }),
          { status: 401, headers: SOMA_HEADERS },
        );
      }

      const url = new URL(request.url);

      if (url.pathname === "/v1/upstreams") {
        const providers = models.getProviders().map((provider) => provider.id);
        return new Response(
          JSON.stringify({
            upstreams: providers.length ? providers : ["local"],
          }),
          { status: 200, headers: SOMA_HEADERS },
        );
      }

      if (url.pathname === "/v1/info") {
        const requestedUpstream = url.searchParams.get("upstream");
        const providers = requestedUpstream
          ? [requestedUpstream]
          : models.getProviders().map((provider) => provider.id);
        const listed = providers.flatMap((provider) =>
          models.getModels(provider).map((model) => ({
            id: model.id,
            contextWindow: model.contextWindow,
            thinking: model.reasoning
              ? ["off", "low", "medium", "high"]
              : ["off"],
            input: model.input,
            inputPrice: model.cost.input,
            outputPrice: model.cost.output,
          })),
        );
        return new Response(
          JSON.stringify({ holdsConversation: false, models: listed }),
          { status: 200, headers: SOMA_HEADERS },
        );
      }

      if (url.pathname === "/v1/stream" && request.method === "POST") {
        const parsed = streamRequestSchema.safeParse(await request.json());
        if (!parsed.success) {
          return new Response(
            JSON.stringify({
              provider: false,
              kind: "invalid",
              status: 400,
              retryAfterMs: 0,
              message: parsed.error.message,
            }),
            { status: 400, headers: SOMA_HEADERS },
          );
        }

        const req = parsed.data.request;
        const { provider, model: modelId } = parseProviderModel(
          parsed.data.upstream ?? req.upstream,
          req.model,
        );
        const model = models.getModel(provider, modelId);
        if (!model) {
          return new Response(
            JSON.stringify({
              provider: false,
              kind: "not_found",
              status: 404,
              retryAfterMs: 0,
              message: `Unknown model ${provider}/${modelId}`,
            }),
            { status: 404, headers: SOMA_HEADERS },
          );
        }

        const tools: Array<Tool> = req.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: Type.Unsafe(
            tool.schema && typeof tool.schema === "object"
              ? { ...tool.schema }
              : { type: "object", properties: {} },
          ),
        }));

        const piContext: PiAiContext = {
          ...(req.system && { systemPrompt: req.system }),
          messages: toPiMessages(req.messages, model),
          ...(tools.length > 0 && { tools }),
        };

        const options: SimpleStreamOptions = { signal: request.signal };
        const reasoning = req.thinking
          ? THINKING_LEVELS.get(req.thinking)
          : undefined;
        if (reasoning) {
          options.reasoning = reasoning;
        }

        const streamId = `local-${randomUUID()}`;
        const encoder = new TextEncoder();

        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (value: unknown) => {
              controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
            };

            try {
              send({ stream: streamId });
              const stream = models.streamSimple(model, piContext, options);

              for await (const event of stream) {
                if (event.type === "text_delta") {
                  send({ delta: { kind: "text", text: event.delta } });
                } else if (event.type === "thinking_delta") {
                  send({ delta: { kind: "thinking", text: event.delta } });
                }
              }

              const final = await stream.result();
              if (final.stopReason === "error" && final.content.length === 0) {
                send({
                  error: {
                    provider: true,
                    kind: "upstream",
                    status: 500,
                    retryAfterMs: 0,
                    message: final.errorMessage ?? "Model stream error",
                  },
                });
                return;
              }
              send({
                done: true,
                message: {
                  role: "assistant",
                  blocks: toSomaBlocks(final),
                  stopReason: toSomaStopReason(final.stopReason),
                  usage: {
                    input: final.usage.input,
                    output: final.usage.output,
                    cacheRead: final.usage.cacheRead,
                    cacheWrite: final.usage.cacheWrite,
                    reasoning: 0,
                    cost: final.usage.cost.total,
                  },
                },
              });
            } catch (error) {
              send({
                error: {
                  provider: true,
                  kind: "upstream",
                  status: 500,
                  retryAfterMs: 0,
                  message: errorText(error),
                },
              });
            } finally {
              controller.close();
            }
          },
        });

        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson",
            "Soma-Protocol": "2",
          },
        });
      }

      return new Response("Not found", { status: 404, headers: SOMA_HEADERS });
    },
  });

  return {
    endpoint: server.url.origin,
    token,
    close: () => {
      void server.stop(true);
    },
  };
}
