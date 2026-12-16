import { afterEach, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Cursor, EntryRecord } from "./records";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatLogFiles, chatLogStore, type ChatLog } from "./chat-log";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function files() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-chat-log-"));
  directories.push(directory);

  return {
    dir: join(directory, "chat-log"),
    logs: new ChatLogFiles(join(directory, "chat-log")),
  };
}

const write = async (log: ChatLog, requestId: string, text: string) =>
  (
    await log.submit(
      {
        type: "write",
        requestId,
        entry: {
          kind: "crumble.message",
          data: { requestId, text },
          model: [{ role: "user", content: text, timestamp: 1 }],
        },
      },
      BACKGROUND_CONTEXT,
    )
  ).wait(BACKGROUND_CONTEXT);

async function scan(
  log: ChatLog,
  query: Parameters<ChatLog["entries"]>[0],
  limit: number,
) {
  const pages: Array<Array<number>> = [];
  let cursor: Cursor | undefined;

  do {
    const page = await log.entries(query, limit, cursor, BACKGROUND_CONTEXT);
    pages.push(page.items.map((entry) => entry.id));
    cursor = page.next;
  } while (cursor);

  return pages;
}

test("writes get consecutive IDs and a repeated request ID writes nothing", async () => {
  const { logs } = files();
  const log = await logs.open("bot");

  const first = await write(log, "r1", "hello");
  const second = await write(log, "r2", "again");
  const retried = await write(log, "r1", "hello, retried");

  expect(first).toMatchObject({ type: "write", status: "done", entry: 1 });
  expect(second).toMatchObject({ status: "done", entry: 2 });
  expect(retried).toMatchObject({ status: "done", entry: 1 });
  const page = await log.entries({}, 10, undefined, BACKGROUND_CONTEXT);
  expect(page.items).toEqual([
    expect.objectContaining({ id: 2, conversationId: 1 }),
    expect.objectContaining({
      id: 1,
      kind: "crumble.message",
      data: { requestId: "r1", text: "hello" },
    }),
  ]);
  await logs.close();
});

test("entries page in both orders within inclusive bounds", async () => {
  const { logs } = files();
  const log = await logs.open("bot");

  for (let index = 1; index <= 7; index++) {
    await write(log, `r${index}`, `m${index}`);
  }

  expect(await scan(log, { order: "ascending" }, 3)).toEqual([
    [1, 2, 3],
    [4, 5, 6],
    [7],
  ]);
  expect(await scan(log, {}, 3)).toEqual([[7, 6, 5], [4, 3, 2], [1]]);
  expect(
    await scan(
      log,
      { order: "ascending", minEntryId: 2 as never, maxEntryId: 5 as never },
      2,
    ),
  ).toEqual([
    [2, 3],
    [4, 5],
  ]);
  expect(
    await scan(
      log,
      { order: "descending", minEntryId: 3 as never, maxEntryId: 6 as never },
      4,
    ),
  ).toEqual([[6, 5, 4, 3]]);
  const page = await log.entries(
    { order: "ascending" },
    2,
    undefined,
    BACKGROUND_CONTEXT,
  );
  await expect(
    log.entries({ order: "descending" }, 2, page.next, BACKGROUND_CONTEXT),
  ).rejects.toThrow();
  await logs.close();
});

const said = (text: string) => ({
  kind: "crumble.message",
  model: [{ role: "user" as const, content: text, timestamp: 1 }],
});

const failed = {
  kind: "pi.assistant",
  model: [
    {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "broke" }],
      api: "faux",
      provider: "faux",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error" as const,
      timestamp: 1,
    },
  ],
};

const target = (id: number) => id as EntryRecord["id"];

test("the context after an entry equals the tail of the whole context, unless a later compaction changes it", async () => {
  const { logs } = files();
  const log = await logs.open("bot");
  const store = chatLogStore(log);
  const records = [
    said("one"),
    said("two"),
    failed,
    { kind: "pi.edit", edits: [{ target: target(2), action: "omit" }] },
    said("five"),
    { ...said("summary"), kind: "pi.compaction", head: target(5) },
    said("seven"),
    said("eight"),
    {
      kind: "pi.edit",
      edits: [
        {
          target: target(7),
          action: "replace",
          messages: said("seven, edited").model,
        },
      ],
    },
    { ...said("summary 2"), kind: "pi.compaction", head: target(8) },
    said("eleven"),
    { kind: "pi.edit", edits: [{ target: target(11), action: "omit" }] },
    said("thirteen"),
  ] as Array<Parameters<typeof store.append>[0]["record"]>;

  for (const record of records) {
    store.append({ record });
  }
  const latestHead = 10;
  const full = await log.context(BACKGROUND_CONTEXT);
  let incremental = 0;

  for (let after = 0; after <= records.length; after++) {
    const tail = await log.contextAfter(target(after), BACKGROUND_CONTEXT);

    if (after < latestHead) {
      expect(tail).toBeUndefined();
      continue;
    }
    const kept = full.entries.flatMap((entry, index) =>
      entry.id > after ? [index] : [],
    );
    expect(tail).toEqual({
      entries: kept.map((index) => full.entries[index]!),
      contributions: kept.map((index) => full.contributions[index]!),
    });
    incremental++;
  }

  expect(incremental).toBe(records.length - latestHead + 1);
  expect(
    (await log.contextAfter(target(10), BACKGROUND_CONTEXT))?.contributions,
  ).toEqual([[], [], said("thirteen").model]);
  await logs.close();
});

test("an entry can't edit or start a context at itself or a later entry", async () => {
  const { logs } = files();
  const store = chatLogStore(await logs.open("bot"));
  store.append({ record: said("one") });

  expect(() =>
    store.append({ record: { kind: "pi.compaction", head: target(2) } }),
  ).toThrow("refers to itself or a later entry");
  expect(() =>
    store.append({
      record: {
        kind: "pi.edit",
        edits: [{ target: target(5), action: "omit" }],
      },
    }),
  ).toThrow("refers to itself or a later entry");
  await logs.close();
});

test("a log keeps its entries across reopen and delete removes its files", async () => {
  const { dir, logs } = files();
  expect(await logs.exists("bot")).toBe(false);
  await write(await logs.open("bot"), "r1", "kept");
  expect(await logs.open("bot")).toBe(await logs.open("bot"));
  await logs.close();

  const reopened = new ChatLogFiles(dir);
  expect(await reopened.exists("bot")).toBe(true);
  const page = await (
    await reopened.open("bot")
  ).entries({}, 10, undefined, BACKGROUND_CONTEXT);
  expect(page.items.map((entry: EntryRecord) => entry.data)).toEqual([
    { requestId: "r1", text: "kept" },
  ]);

  await reopened.delete("bot");
  for (const suffix of ["", "-wal", "-shm"]) {
    expect(existsSync(join(dir, `bot.sqlite${suffix}`))).toBe(false);
  }
  expect(await reopened.exists("bot")).toBe(false);
  await reopened.close();
});
