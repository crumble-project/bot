import { Type } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ProfileConflict, profileRevision } from "../bot-store/profile-folder";
import { BOT_TOOL, MEMORY_TOOL_NAME } from "../contract/tools";
import type { Agent } from "../contract/agents";
import { MAX_MEMORY_CHARS } from "../shared/limits";

export type MemoryStore = {
  readMemory: (agentId: string) => string | Promise<string>;
  writeMemory: (
    agentId: string,
    content: string,
    expectedProfileRevision?: string,
  ) => void | Promise<void>;
};

export type MemoryMatch = {
  line: number;
  snippet: string;
};

type MemoryArgs = {
  action: "read" | "search" | "write" | "append";
  query?: string | undefined;
  content?: string | undefined;
};

const CONTEXT_LINES = 1;
const MAX_MATCHES = 20;

function assertMemoryEnabled(agent: Agent | null | undefined) {
  if (!agent?.enabled || !agent.tools.includes(BOT_TOOL.memory)) {
    throw new Error("Memory access is disabled for this bot");
  }
}

export function searchMemoryNote(
  note: string,
  query: string,
): Array<MemoryMatch> {
  const needle = query.trim().toLowerCase();

  if (!needle || !note) {
    return [];
  }

  const lines = note.split("\n");
  const hits: Array<number> = [];

  for (const [i, line] of lines.entries()) {
    if (line.toLowerCase().includes(needle)) {
      hits.push(i);
    }
  }

  const matches: Array<MemoryMatch> = [];

  for (const index of hits) {
    if (matches.length >= MAX_MATCHES) {
      break;
    }

    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(lines.length - 1, index + CONTEXT_LINES);

    matches.push({
      line: index + 1,
      snippet: lines.slice(start, end + 1).join("\n"),
    });
  }

  return matches;
}

async function runMemoryAction(
  store: MemoryStore,
  agentId: string,
  args: MemoryArgs,
  save: (content: string) => Promise<void>,
) {
  if (args.action === "read") {
    return { content: await store.readMemory(agentId) };
  }

  if (args.action === "search") {
    if (!args.query?.trim()) {
      throw new Error("Search query is required");
    }

    const note = await store.readMemory(agentId);

    return { matches: searchMemoryNote(note, args.query) };
  }

  if (args.action === "append") {
    if (!args.content?.trim()) {
      throw new Error("Memory content is required");
    }

    const current = await store.readMemory(agentId);
    const next = current.trim()
      ? `${current.trimEnd()}\n${args.content}`
      : args.content;

    if (next.length > MAX_MEMORY_CHARS) {
      throw new Error(
        `Memory note cannot exceed ${MAX_MEMORY_CHARS} characters`,
      );
    }

    await save(next);

    return { saved: true as const };
  }

  const next = args.content ?? "";

  if (next.length > MAX_MEMORY_CHARS) {
    throw new Error(`Memory note cannot exceed ${MAX_MEMORY_CHARS} characters`);
  }

  await save(next);

  return { saved: true as const };
}

export function memoryExtension(
  agent: Agent,
  store: MemoryStore,
  current: (agent: Agent) => Agent | null,
  turnAgent: (conversationId: ConversationId) => Agent = () => agent,
) {
  const revisions = new WeakMap<Agent, string>();
  const tool = defineTool({
    name: MEMORY_TOOL_NAME,
    description:
      "Read, search, append to, or replace this bot's persistent markdown memory note. Use `search` with `query` to find matching lines, `append` to add new notes, or `write` to replace the whole note (pass empty `content` to clear it).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("read"),
        Type.Literal("search"),
        Type.Literal("write"),
        Type.Literal("append"),
      ]),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      content: Type.Optional(Type.String({ maxLength: MAX_MEMORY_CHARS })),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      const snapshot = turnAgent(api.conversationId);
      assertMemoryEnabled(current(snapshot));
      const result = await runMemoryAction(
        store,
        snapshot.id,
        args,
        async (content) => {
          const expected =
            revisions.get(snapshot) ??
            snapshot.profileRevision ??
            profileRevision(snapshot);
          try {
            await store.writeMemory(snapshot.id, content, expected);
          } catch (error) {
            if (Schema.is(ProfileConflict)(error)) {
              throw new Error(
                `Memory was not saved because this bot's profile changed during the turn. Read the current profile and reconcile this draft before retrying in a new turn. Draft memory (JSON): ${JSON.stringify(content)}`,
                { cause: error },
              );
            }
            throw error;
          }
          revisions.set(
            snapshot,
            profileRevision({ ...snapshot, memory: content }),
          );
        },
      );

      return { output: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });

  return {
    tool,
    extension: defineExtension({ name: "memory", tools: [tool] }),
  };
}
