import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Effect, Layer } from "effect";
import type { Agent } from "../contract/agents";
import { AgentRepository } from "../bot-store/agent-repository";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { BotRuntime } from "../bots/runtime";
import type { AgentRuntime } from "../bots/runtime";
import { HistorySearch } from "./history-search";
import type { HistoryContext, HistorySource } from "./history-search";
import {
  HISTORY_READ_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
} from "../contract/tools";

export const HISTORY_TOOLS_EXTENSION = "history-tools";

const textResult = (text: string) => ({
  output: [{ type: "text" as const, text }],
});

export function historyToolsExtension(
  agent: Pick<Agent, "id">,
  history: HistorySearch,
) {
  const context: HistoryContext = { agentId: agent.id };

  const search = defineTool({
    name: HISTORY_SEARCH_TOOL_NAME,
    description:
      "Full-text search (FTS5, BM25-ranked) over original owner and bot messages in your own chat, including compacted history. Supports phrases in quotes, OR, optional ISO/epoch from/to date filters, and sender filter. Use a returned entry number with history_read to read surrounding messages.",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 500 }),
      from: Type.Optional(Type.Union([Type.String(), Type.Number()])),
      to: Type.Optional(Type.Union([Type.String(), Type.Number()])),
      sender: Type.Optional(
        Type.Union([Type.Literal("owner"), Type.Literal("bot")]),
      ),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    callers: ["model"],
    replay: "safe",
    execute: async (args) =>
      textResult(JSON.stringify(await history.search(context, args))),
  });

  const read = defineTool({
    name: HISTORY_READ_TOOL_NAME,
    description:
      "Read original messages from your own chat by entry number. Pass `around` (an entry number from history_search) to read surrounding messages, `from`/`to` for an entry range (e.g. `to: firstEntry - 1` to page older or `from: lastEntry + 1` to page newer), or no bounds for the latest messages.",
    parameters: Type.Object({
      around: Type.Optional(Type.Integer({ minimum: 1 })),
      from: Type.Optional(Type.Integer({ minimum: 1 })),
      to: Type.Optional(Type.Integer({ minimum: 1 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }),
    callers: ["model"],
    replay: "safe",
    execute: async (args) =>
      textResult(JSON.stringify(await history.read(context, args))),
  });

  return defineExtension({
    name: HISTORY_TOOLS_EXTENSION,
    tools: [search, read],
  });
}

export function historySource(
  runtime: AgentRuntime,
  agents: AgentRepository["Service"],
): HistorySource {
  const agentOf = (agentId: string) => Effect.runSync(agents.get(agentId));

  return {
    chat: async (context) => {
      const agent = agentOf(context.agentId);

      return agent ? { id: agent.id, name: agent.name } : null;
    },

    async page(context, chat, before) {
      if (chat.id !== context.agentId) {
        throw new Error("Bot chat not found");
      }

      const agent = agentOf(context.agentId);

      if (!agent) {
        throw new Error("Bot chat not found");
      }

      return runtime.history(agent, { before, includeActiveAssistant: true });
    },
  };
}

export const historyTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const source = historySource(yield* BotRuntime, yield* AgentRepository);

    const history = yield* Effect.acquireRelease(
      Effect.sync(() => new HistorySearch(source)),
      (engine) => Effect.sync(() => engine.close()),
    );

    yield* (yield* BotExtensions).register(
      ExtensionPosition.historyTools,
      (agent) => [historyToolsExtension(agent, history)],
    );
  }),
);
