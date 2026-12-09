import { expect, test } from "bun:test";
import { ASSISTANT_ENTRY } from "../transcript/entries";
import {
  type TranscriptMessage,
  type TranscriptPage,
} from "../transcript/transcript";
import {
  buildFtsQuery,
  HistorySearch,
  type HistoryChat,
  type HistoryContext,
  type HistorySource,
} from "./history-search";

const context: HistoryContext = { agentId: "bot-a" };

type FakeChat = HistoryChat & { messages: TranscriptMessage[] };

function message(
  chatId: string,
  entry: number,
  index: number,
  patch: Partial<TranscriptMessage>,
): TranscriptMessage {
  return {
    id: `${chatId}:${entry}:${index}`,
    entryId: `${chatId}:${entry}`,
    role: "user",
    content: "",
    ...patch,
  };
}

function ownerMessage(
  chatId: string,
  entry: number,
  text: string,
  timestamp?: number,
): TranscriptMessage {
  const result = message(chatId, entry, 0, {
    kind: "crumble.message",
    content: text,
  });

  if (timestamp !== undefined) result.timestamp = timestamp;

  return result;
}

function botMessage(
  chatId: string,
  entry: number,
  text: string,
  timestamp?: number,
): TranscriptMessage {
  const result = message(chatId, entry, 0, {
    kind: ASSISTANT_ENTRY,
    role: "assistant",
    content: text,
    blocks: [{ type: "text", text }],
  });

  if (timestamp !== undefined) result.timestamp = timestamp;

  return result;
}

function entryNumberOf(chatId: string, entryId: string): number {
  return Number(entryId.slice(chatId.length + 1));
}

function pageOf(
  chat: FakeChat,
  before: string | undefined,
  pageSize: number,
): TranscriptPage {
  const limit =
    before === undefined
      ? Number.POSITIVE_INFINITY
      : entryNumberOf(chat.id, before);

  const eligible = chat.messages
    .filter((item) => entryNumberOf(chat.id, item.entryId) < limit)
    .sort(
      (a, b) =>
        entryNumberOf(chat.id, b.entryId) - entryNumberOf(chat.id, a.entryId) ||
        b.id.localeCompare(a.id),
    );

  const page = eligible.slice(0, pageSize);

  return {
    messages: page.toReversed(),
    hasMore: page.length < eligible.length,
    oldestEntryId: page.at(-1)?.entryId ?? null,
  };
}

function sourceOf(
  chat: FakeChat | null,
  pageSize = 100,
  onPage?: (before: string | undefined) => void,
): HistorySource {
  return {
    async chat(ctx) {
      if (!chat || chat.id !== ctx.agentId) return null;

      return { id: chat.id, name: chat.name };
    },
    async page(_ctx, target, before) {
      onPage?.(before);

      if (!chat || chat.id !== target.id) {
        throw new Error("fake chat is missing");
      }

      return pageOf(chat, before, pageSize);
    },
  };
}

test("buildFtsQuery handles phrases, OR, hyphens, and punctuation safely", () => {
  expect(buildFtsQuery("blue bottle")).toBe('"blue" "bottle"');
  expect(buildFtsQuery('"blue bottle" OR espresso')).toBe(
    '"blue bottle" OR "espresso"',
  );
  expect(buildFtsQuery("OR latte OR")).toBe('"latte"');
  expect(buildFtsQuery("foo-bar prc_v2 user@example.com")).toBe(
    '"foo-bar" "prc_v2" "user@example.com"',
  );
});

test("search supports FTS5 multi-term, stemming, phrases, and special tokens", async () => {
  const engine = new HistorySearch(
    sourceOf({
      id: "bot-a",
      name: "Ada",
      messages: [
        ownerMessage(
          "bot-a",
          1,
          "still doing blue bottle if I am out early",
          1000,
        ),
        botMessage(
          "bot-a",
          2,
          "Checked prc_v2 and foo-bar in the deployment logs.",
          2000,
        ),
        ownerMessage("bot-a", 3, "Ordered three lattes yesterday", 3000),
      ],
    }),
  );

  try {
    const multi = await engine.search(context, { query: "blue early" });
    expect(multi.matches).toHaveLength(1);
    expect(multi.matches[0]).toMatchObject({
      entry: 1,
      entryId: "bot-a:1",
      messageId: "bot-a:1:0",
      sender: { role: "user", name: "Owner" },
      timestamp: 1000,
    });
    expect(multi.matches[0]!.snippet).toContain("[blue]");

    const stemmed = await engine.search(context, { query: "order latte" });
    expect(stemmed.matches.map((m) => m.entry)).toEqual([3]);

    const special = await engine.search(context, {
      query: "prc_v2 foo-bar",
    });
    expect(special.matches.map((m) => m.entry)).toEqual([2]);

    const orResult = await engine.search(context, {
      query: '"blue bottle" OR prc_v2',
    });
    expect(orResult.matches.map((m) => m.entry).sort((a, b) => a - b)).toEqual([
      1, 2,
    ]);

    const punctuationOnly = await engine.search(context, { query: "???" });
    expect(punctuationOnly).toEqual({
      matches: [],
      total: 0,
      hasMore: false,
      nextOffset: null,
    });
  } finally {
    engine.close();
  }
});

test("search filters by date range and sender, and paginates with offset", async () => {
  const messages = Array.from({ length: 25 }, (_, i) =>
    i % 2 === 0
      ? ownerMessage(
          "bot-a",
          i + 1,
          `needle item ${i + 1}`,
          Date.UTC(2026, 10, i + 1),
        )
      : botMessage(
          "bot-a",
          i + 1,
          `needle item ${i + 1}`,
          Date.UTC(2026, 10, i + 1),
        ),
  );

  const engine = new HistorySearch(
    sourceOf({ id: "bot-a", name: "Ada", messages }, 5),
  );

  try {
    const first = await engine.search(context, { query: "needle", limit: 20 });
    expect(first.total).toBe(25);
    expect(first.matches).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(20);

    const second = await engine.search(context, {
      query: "needle",
      limit: 20,
      offset: first.nextOffset!,
    });
    expect(second.matches).toHaveLength(5);
    expect(second.hasMore).toBe(false);
    expect(second.nextOffset).toBeNull();

    const ownerOnly = await engine.search(context, {
      query: "needle",
      sender: "owner",
    });
    expect(ownerOnly.total).toBe(13);
    expect(ownerOnly.matches.every((m) => m.sender.role === "user")).toBe(true);

    const dated = await engine.search(context, {
      query: "needle",
      from: "2026-11-10T00:00:00Z",
      to: "2026-11-12T00:00:00Z",
    });
    expect(dated.total).toBe(3);
    expect(dated.matches.map((m) => m.entry).sort((a, b) => a - b)).toEqual([
      10, 11, 12,
    ]);
  } finally {
    engine.close();
  }
});

test("incremental sync only fetches new pages after the initial scan", async () => {
  const chat: FakeChat = {
    id: "bot-a",
    name: "Ada",
    messages: Array.from({ length: 12 }, (_, i) =>
      ownerMessage("bot-a", i + 1, `topic ${i + 1}`, (i + 1) * 1000),
    ),
  };

  let pageCalls = 0;

  const engine = new HistorySearch(
    sourceOf(chat, 3, () => {
      pageCalls += 1;
    }),
  );

  try {
    const first = await engine.search(context, { query: "topic" });
    expect(first.total).toBe(12);
    expect(pageCalls).toBe(4);

    pageCalls = 0;
    chat.messages.push(ownerMessage("bot-a", 13, "topic fresh", 13_000));

    const second = await engine.search(context, { query: "fresh" });
    expect(second.matches.map((m) => m.entry)).toEqual([13]);
    expect(pageCalls).toBe(1);
  } finally {
    engine.close();
  }
});

test("read supports around, from, to, range, latest, and omitted tool activity", async () => {
  const engine = new HistorySearch(
    sourceOf({
      id: "bot-a",
      name: "Ada",
      messages: [
        ownerMessage("bot-a", 1, "first", 100),
        botMessage("bot-a", 2, "second", 200),
        message("bot-a", 3, 0, {
          kind: "pi.message",
          role: "toolResult",
          content: "tool output",
          timestamp: 250,
        }),
        ownerMessage("bot-a", 4, "third", 300),
        botMessage("bot-a", 5, "fourth", 400),
      ],
    }),
  );

  try {
    const around = await engine.read(context, { around: 4, limit: 3 });
    expect(around.messages.map((m) => m.text)).toEqual([
      "second",
      "third",
      "fourth",
    ]);
    expect(around.firstEntry).toBe(2);
    expect(around.lastEntry).toBe(5);
    expect(around.hasBefore).toBe(true);
    expect(around.hasAfter).toBe(false);
    expect(around.omittedToolActivity).toBe(true);

    const before = await engine.read(context, { to: 1 });
    expect(before.messages.map((m) => m.text)).toEqual(["first"]);
    expect(before.hasBefore).toBe(false);
    expect(before.hasAfter).toBe(true);
    expect(before.omittedToolActivity).toBe(false);

    const range = await engine.read(context, { from: 4, to: 5 });
    expect(range.messages.map((m) => m.text)).toEqual(["third", "fourth"]);
    expect(range.omittedToolActivity).toBe(false);

    const latest = await engine.read(context, { limit: 2 });
    expect(latest.messages.map((m) => m.text)).toEqual(["third", "fourth"]);
  } finally {
    engine.close();
  }
});

test("read enforces character budget and marks truncated messages", async () => {
  const big = "x".repeat(25_000);

  const engine = new HistorySearch(
    sourceOf({
      id: "bot-a",
      name: "Ada",
      messages: [
        ownerMessage("bot-a", 1, big, 100),
        ownerMessage("bot-a", 2, "after big", 200),
      ],
    }),
  );

  try {
    const result = await engine.read(context, { from: 1 });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]!.text.length).toBe(20_000);
    expect(result.messages[0]!.truncated).toBe(true);
  } finally {
    engine.close();
  }
});

test("rejects invalid arguments, missing chats, and malformed source cursors", async () => {
  const engine = new HistorySearch(
    sourceOf({
      id: "bot-a",
      name: "Ada",
      messages: [ownerMessage("bot-a", 1, "hello", 100)],
    }),
  );

  try {
    await expect(engine.search(context, { query: "   " })).rejects.toThrow();
    await expect(
      engine.search(context, { query: "hello", from: "not-a-date" }),
    ).rejects.toThrow();
    await expect(
      engine.read(context, { around: 1, from: 1 }),
    ).rejects.toThrow();
    await expect(engine.read(context, { from: 5, to: 2 })).rejects.toThrow();
    await expect(engine.read(context, { around: 0 })).rejects.toThrow();
    await expect(
      engine.search({ agentId: "bot-b" }, { query: "hello" }),
    ).rejects.toThrow("unavailable");
  } finally {
    engine.close();
  }

  const badCursor = new HistorySearch({
    async chat() {
      return { id: "bot-a", name: "Ada" };
    },
    async page() {
      return {
        messages: [ownerMessage("bot-a", 2, "hello", 100)],
        hasMore: true,
        oldestEntryId: null,
      };
    },
  });

  try {
    await expect(badCursor.search(context, { query: "hello" })).rejects.toThrow(
      "complete page cursor",
    );
  } finally {
    badCursor.close();
  }
});

test("search and read support tool activity and job transcript scopes", async () => {
  const jobMessages = [
    ownerMessage("bot-a", 1, "Investigate inventory pricing", 1000),
    message("bot-a", 2, 0, {
      kind: ASSISTANT_ENTRY,
      role: "assistant",
      content: "",
      blocks: [
        {
          type: "toolCall",
          id: "tc-1",
          name: "bash",
          arguments: {
            command: "sqlite3 store.db 'SELECT prc_v2 FROM items_g2'",
          },
        },
      ],
      timestamp: 1500,
    }),
    message("bot-a", 3, 0, {
      kind: "pi.message",
      role: "toolResult",
      toolName: "bash",
      content: "items_g2 uses prc_v2 in cents after migration",
      timestamp: 2000,
    }),
  ];

  const engine = new HistorySearch({
    async chat() {
      return { id: "bot-a", name: "Ada" };
    },
    async page() {
      return {
        messages: [
          ownerMessage("bot-a", 1, "Check the pricing job", 500),
          message("bot-a", 2, 0, {
            kind: "pi.message",
            role: "toolResult",
            toolName: "bash",
            content: "chat_tool_sentinel",
            timestamp: 600,
          }),
        ],
        hasMore: false,
        oldestEntryId: "bot-a:1",
      };
    },
    async jobs() {
      return [{ id: "coding:pricing", kind: "coding", name: "pricing" }];
    },
    async jobPage() {
      return {
        messages: jobMessages,
        hasMore: false,
        oldestEntryId: "bot-a:1",
      };
    },
  });

  try {
    const defaultChat = await engine.search(context, {
      query: "chat_tool_sentinel",
    });
    expect(defaultChat.matches).toHaveLength(0);

    const chatWithTools = await engine.search(context, {
      query: "chat_tool_sentinel",
      includeTools: true,
    });
    expect(chatWithTools.matches).toHaveLength(1);
    expect(chatWithTools.matches[0]).toMatchObject({
      stream: "chat",
      entry: 2,
      isTool: true,
    });

    const jobMatch = await engine.search(context, {
      query: "prc_v2 items_g2",
      scope: "jobs",
    });
    expect(jobMatch.matches.length).toBeGreaterThanOrEqual(1);
    expect(jobMatch.matches[0]!.stream).toBe("coding:pricing");
    expect(jobMatch.matches[0]!.isTool).toBe(true);

    const jobRead = await engine.read(context, {
      stream: "coding:pricing",
      around: 2,
      includeTools: true,
    });
    expect(jobRead.stream).toBe("coding:pricing");
    expect(jobRead.omittedToolActivity).toBe(false);
    expect(
      jobRead.messages.some((m) => m.isTool && m.text.includes("prc_v2")),
    ).toBe(true);
  } finally {
    engine.close();
  }
});
