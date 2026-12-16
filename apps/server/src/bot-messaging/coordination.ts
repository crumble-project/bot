import { Type } from "@earendil-works/pi-ai";
import type { Agent } from "../contract/agents";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { defineBotTool } from "../bot-ports/bot-tools";
import type { BotToolGroup } from "../bot-ports/bot-tools";
import { BotMessaging } from "./bot-messaging";
import { toolOutput } from "../shared/tool-output";
import { MAX_MESSAGE_CHARS, MAX_WAIT_SECONDS } from "../shared/limits";

type Messaging = BotMessaging["Service"];

const delegateTool = (agent: Agent, messaging: Messaging) =>
  defineBotTool({
    name: "delegate",
    description:
      "Start a bounded task with a permitted bot by ID. Returns a receipt immediately. For a question whose answer you need in this turn, use ask_bot instead.",
    parameters: Type.Object({
      agentId: Type.String(),
      task: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }),
    }),
    execute: async (args, call, context) =>
      toolOutput(
        await Effect.runPromise(
          messaging.send(
            agent.id,
            {
              recipient: args.agentId,
              message: args.task,
              requestId: call.callId,
            },
            context,
          ),
        ),
      ),
  });

const delegationStatusTool = (agent: Agent, messaging: Messaging) =>
  defineBotTool({
    name: "delegation_status",
    description: `Read the status and completed answer of a bot message or task you sent. Other chat turns and private memory stay inaccessible. Optionally wait up to ${MAX_WAIT_SECONDS} seconds for the answer; if still pending, report that honestly instead of repeatedly checking.`,
    parameters: Type.Object({
      executionId: Type.String(),
      waitSeconds: Type.Optional(
        Type.Integer({ minimum: 0, maximum: MAX_WAIT_SECONDS }),
      ),
    }),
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
  defineBotTool({
    name: "list_bots",
    description:
      "List the bots you may message, with their names, IDs, and descriptions. Use this to identify a bot named or @mentioned by the owner.",
    parameters: Type.Object({}),
    execute: async () =>
      toolOutput(Effect.runSync(messaging.recipients(agent.id))),
  });

const askBotTool = (agent: Agent, messaging: Messaging) =>
  defineBotTool({
    name: "ask_bot",
    description: `Ask another permitted bot a question and wait up to ${MAX_WAIT_SECONDS} seconds for its answer, then relay it to the owner. recipient accepts a bot ID, exact name, or @Name (case insensitive). Send only the question and necessary context. If pending, keep its executionId for delegation_status; never invent an answer.`,
    parameters: Type.Object({
      recipient: Type.String({ minLength: 1, maxLength: 100 }),
      message: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }),
    }),
    execute: async (args, call, context) => {
      context.abortSignal?.throwIfAborted();

      const sent = await Effect.runPromise(
        messaging.send(
          agent.id,
          {
            recipient: args.recipient,
            message: args.message,
            requestId: call.callId,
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

export function coordinationExtension(
  agent: Agent,
  messaging: Messaging,
): BotToolGroup {
  return {
    name: "coordination",
    tools: [
      delegateTool(agent, messaging),
      delegationStatusTool(agent, messaging),
      listBotsTool(agent, messaging),
      askBotTool(agent, messaging),
    ],
  };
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
