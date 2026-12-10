import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { EXECUTION_STATUSES } from "../shared/domain";
import type { Agent } from "../contract/agents";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { BotMessaging } from "./bot-messaging";
import { toolOutput } from "../shared/tool-output";
import { MAX_MESSAGE_CHARS, MAX_WAIT_SECONDS } from "../shared/limits";

const receiptSchema = Type.Object({
  executionId: Type.String(),
  agentId: Type.String(),
  agent: Type.String(),
  status: Type.Union(EXECUTION_STATUSES.map((status) => Type.Literal(status))),
});

const resultSchema = Type.Object({
  ...receiptSchema.properties,
  error: Type.Union([Type.String(), Type.Null()]),
  response: Type.Array(Type.String()),
});

type Messaging = BotMessaging["Service"];

const delegateTool = (agent: Agent, messaging: Messaging) =>
  defineTool({
    name: "delegate",
    description:
      "Start a bounded task with a permitted bot by ID. Returns a receipt immediately. For a question whose answer you need in this turn, use ask_bot instead.",
    parameters: Type.Object({
      agentId: Type.String(),
      task: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }),
    }),
    structuredOutputSchema: receiptSchema,
    replay: "safe",
    execute: async (args, api, context) =>
      toolOutput(
        await Effect.runPromise(
          messaging.send(
            agent.id,
            {
              recipient: args.agentId,
              message: args.task,
              requestId: String(api.taskId),
            },
            context,
          ),
        ),
      ),
  });

const delegationStatusTool = (agent: Agent, messaging: Messaging) =>
  defineTool({
    name: "delegation_status",
    description: `Read the status and completed answer of a bot message or task you sent. Other chat turns and private memory stay inaccessible. Optionally wait up to ${MAX_WAIT_SECONDS} seconds for the answer; if still pending, report that honestly instead of repeatedly checking.`,
    parameters: Type.Object({
      executionId: Type.String(),
      waitSeconds: Type.Optional(
        Type.Integer({ minimum: 0, maximum: MAX_WAIT_SECONDS }),
      ),
    }),
    structuredOutputSchema: resultSchema,
    replay: "safe",
    execute: async (args, _api, context) =>
      toolOutput(
        await Effect.runPromise(
          messaging.result(agent.id, args.executionId, {
            waitMs: (args.waitSeconds ?? 0) * 1000,
            context,
          }),
        ),
      ),
  });

const listBotsTool = (agent: Agent, messaging: Messaging) =>
  defineTool({
    name: "list_bots",
    description:
      "List the enabled bots you may message, with their names, IDs, and descriptions. Use this to identify a bot named or @mentioned by the owner.",
    parameters: Type.Object({}),
    structuredOutputSchema: Type.Array(
      Type.Object({
        id: Type.String(),
        name: Type.String(),
        description: Type.String(),
      }),
    ),
    replay: "safe",
    execute: async () =>
      toolOutput(Effect.runSync(messaging.recipients(agent.id))),
  });

const askBotTool = (agent: Agent, messaging: Messaging) =>
  defineTool({
    name: "ask_bot",
    description: `Ask another permitted bot a question and wait up to ${MAX_WAIT_SECONDS} seconds for its answer, then relay it to the owner. recipient accepts a bot ID, exact name, or @Name (case insensitive). Send only the question and necessary context. If pending, keep its executionId for delegation_status; never invent an answer.`,
    parameters: Type.Object({
      recipient: Type.String({ minLength: 1, maxLength: 100 }),
      message: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }),
    }),
    structuredOutputSchema: resultSchema,
    replay: "safe",
    execute: async (args, api, context) => {
      context.abortSignal?.throwIfAborted();

      const sent = await Effect.runPromise(
        messaging.send(
          agent.id,
          {
            recipient: args.recipient,
            message: args.message,
            requestId: String(api.taskId),
          },
          context,
        ),
      );

      return toolOutput(
        await Effect.runPromise(
          messaging.result(agent.id, sent.executionId, {
            waitMs: MAX_WAIT_SECONDS * 1000,
            context,
          }),
        ),
      );
    },
  });

export function coordinationExtension(agent: Agent, messaging: Messaging) {
  const tools = [
    delegateTool(agent, messaging),
    delegationStatusTool(agent, messaging),
    listBotsTool(agent, messaging),
    askBotTool(agent, messaging),
  ];

  return defineExtension({
    name: "coordination",
    tools,
  });
}

export const coordinationTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const messaging = yield* BotMessaging;

    yield* (yield* BotExtensions).register(
      ExtensionPosition.coordination,
      (agent) => [coordinationExtension(agent, messaging)],
    );
  }),
);
