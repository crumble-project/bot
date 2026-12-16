import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AXON_REPLY_ENTRY, MESSAGE_ENTRY } from "../transcript/entries";
import {
  ChatLogFiles,
  chatLogDir,
  chatLogStore,
  type ChatLog,
} from "./chat-log";
import { importLegacyChat } from "./pi-migration";

const FIXTURES = join(import.meta.dir, "../../test/fixtures/pi-legacy");
const C = {} as Parameters<ChatLog["context"]>[0];
const directories: Array<string> = [];
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close().catch(() => {});
  }

  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const golden = (name: string) => JSON.parse(fixture(name));

function dataDir() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-legacy-chat-test-"));
  directories.push(directory);
  mkdirSync(join(directory, "agents"), { recursive: true });

  return directory;
}

const legacyPath = (dir: string) => join(dir, "agents", "bot.sqlite");

function loadSql(path: string, sql: string, change?: (db: Database) => void) {
  const db = new Database(path, { create: true, strict: true });
  db.exec(sql);
  change?.(db);
  db.close();
}

function legacyChat(
  dir: string,
  name: string,
  change?: (db: Database) => void,
) {
  const path = legacyPath(dir);
  loadSql(path, fixture(name), change);

  return path;
}

async function openLog(dir: string) {
  const logs = new ChatLogFiles(chatLogDir(dir));
  cleanup.push(() => logs.close());

  return logs.open("bot");
}

async function all(log: ChatLog) {
  const items: Array<Record<string, unknown>> = [];
  let cursor: Parameters<ChatLog["entries"]>[2];

  do {
    const page = await log.entries(
      cursor ? {} : { order: "ascending" },
      4,
      cursor,
      C,
    );
    items.push(...page.items);
    cursor = page.next;
  } while (cursor);

  return items;
}

async function logWrite(log: ChatLog, requestId: string, text: string) {
  const settled = await (
    await log.submit(
      {
        type: "write",
        requestId,
        entry: {
          kind: MESSAGE_ENTRY,
          data: { requestId, text },
          model: [{ role: "user", content: text, timestamp: 1 }],
        },
      },
      C,
    )
  ).wait(C);

  return Number(settled.entry);
}

function fingerprint(dir: string) {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.startsWith("bot.sqlite"))
      .map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(dir, name)))
          .digest("hex"),
      ]),
  );
}

const withoutId = ({ id: _id, ...entry }: Record<string, unknown>) => entry;

const entryRow = (id: number, record: object) => [
  id,
  JSON.stringify({ ...record, id, conversationId: 1 }),
];

// The Pi entry of history.pi.sql that compacts the chat.
const COMPACTION = 29;

const insertEntry = (db: Database, id: number, record: object) =>
  db
    .query(
      "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, 99, ?)",
    )
    .run(...(entryRow(id, record) as [number, string]));

test("a bot that only ran on Pi keeps every entry, ID, attachment and edit, and the same model context", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql");
  const log = await openLog(dir);

  await importLegacyChat(log, path);

  expect(await all(log)).toEqual(golden("history.entries.json"));
  expect(await log.context(C)).toEqual(golden("history.context.json"));
  const asked = (await all(log)).find(
    (entry) => (entry["data"] as { requestId?: string })?.requestId === "r1",
  );
  expect(await logWrite(log, "r1", "What is this?")).toBe(
    Number(asked?.["id"]),
  );
});

test("the import leaves the legacy files byte for byte as they were and adds none", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql");
  const before = fingerprint(join(dir, "agents"));

  await importLegacyChat(await openLog(dir), path);

  expect(fingerprint(join(dir, "agents"))).toEqual(before);
});

test("entries still in the write-ahead log of a crashed Pi are imported, and the WAL stays unapplied", async () => {
  const dir = dataDir();
  const live = mkdtempSync(join(tmpdir(), "crumble-legacy-live-"));
  directories.push(live);
  const source = join(live, "bot.sqlite");
  loadSql(source, fixture("history.pi.sql"));
  const writer = new Database(source, { strict: true });
  writer.exec("PRAGMA journal_mode = WAL");
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  insertEntry(writer, 500, {
    kind: MESSAGE_ENTRY,
    data: { requestId: "in-wal", text: "only in the WAL" },
    model: [{ role: "user", content: "only in the WAL", timestamp: 1 }],
  });
  const path = legacyPath(dir);
  copyFileSync(source, path);
  copyFileSync(`${source}-wal`, `${path}-wal`);
  writer.close();
  const before = fingerprint(join(dir, "agents"));
  expect(Object.keys(before)).toContain("bot.sqlite-wal");
  const log = await openLog(dir);

  await importLegacyChat(log, path);

  expect((await all(log)).at(-1)).toMatchObject({
    id: 500,
    data: { requestId: "in-wal" },
  });
  expect(fingerprint(join(dir, "agents"))).toEqual(before);
});

test("the import runs once: a second call adds nothing, even when the legacy file has changed", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql");
  const log = await openLog(dir);
  await importLegacyChat(log, path);
  const imported = await all(log);
  const db = new Database(path, { strict: true });
  insertEntry(db, 600, { kind: MESSAGE_ENTRY, data: { requestId: "late" } });
  db.close();

  await importLegacyChat(log, path);

  expect(await all(log)).toEqual(imported);
});

test("an import that fails midway writes nothing, and the retry imports everything once", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql");
  const log = await openLog(dir);
  const store = chatLogStore(log);
  const append = store.append;
  let calls = 0;
  const failing = spyOn(store, "append").mockImplementation((entry) => {
    if (++calls === 3) {
      throw new Error("disk full");
    }

    return append(entry);
  });

  await expect(importLegacyChat(log, path)).rejects.toThrow("disk full");
  failing.mockRestore();
  expect(await all(log)).toEqual([]);

  await importLegacyChat(log, path);
  await importLegacyChat(log, path);
  expect(await all(log)).toEqual(golden("history.entries.json"));
});

test("an edit that refers to an entry neither file has fails the import and changes nothing", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql", (db) => {
    db.query("DELETE FROM entries WHERE id = ?").run(COMPACTION);
    insertEntry(db, 700, {
      kind: "pi.edit",
      edits: [{ target: 9999, action: "omit" }],
    });
  });
  const log = await openLog(dir);
  await logWrite(log, "x1", "native");
  const before = await all(log);

  await expect(importLegacyChat(log, path)).rejects.toThrow(
    "refers to entry 9999",
  );
  expect(await all(log)).toEqual(before);
});

test("a missing legacy file imports nothing and does not block a later import", async () => {
  const dir = dataDir();
  const log = await openLog(dir);

  await importLegacyChat(log, legacyPath(dir));
  expect(await all(log)).toEqual([]);

  await importLegacyChat(log, legacyChat(dir, "history.pi.sql"));
  expect(await all(log)).toEqual(golden("history.entries.json"));
});

test("a legacy file with conversations but no root conversation is refused, and imports once the root is back", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql", (db) =>
    db.exec(
      "UPDATE conversations SET id = 2; UPDATE entries SET conversation_id = 2",
    ),
  );
  const log = await openLog(dir);

  await expect(importLegacyChat(log, path)).rejects.toThrow(
    "no root conversation",
  );
  expect(await all(log)).toEqual([]);

  const db = new Database(path, { strict: true });
  db.exec(
    "UPDATE conversations SET id = 1; UPDATE entries SET conversation_id = 1",
  );
  db.close();
  await importLegacyChat(log, path);
  expect(await all(log)).toEqual(golden("history.entries.json"));
});

test("an empty legacy file imports nothing and counts as imported", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql", (db) =>
    db.exec(
      "DELETE FROM document_revisions; DELETE FROM documents; DELETE FROM submissions; DELETE FROM entries; DELETE FROM conversations",
    ),
  );
  const log = await openLog(dir);

  await importLegacyChat(log, path);
  expect(await all(log)).toEqual([]);
  expect(chatLogStore(log).meta("legacy_chat_imported")).toBeDefined();
});

test("a legacy file of an unknown Pi Durable schema is refused and left alone", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql", (db) =>
    db.exec("UPDATE durable_schema SET version = 3"),
  );
  const before = fingerprint(join(dir, "agents"));
  const log = await openLog(dir);

  await expect(importLegacyChat(log, path)).rejects.toThrow(
    "unsupported Pi Durable schema (3)",
  );
  expect(await all(log)).toEqual([]);
  expect(fingerprint(join(dir, "agents"))).toEqual(before);
});

test("a turn Pi was running is kept and marked outcome-unknown, and a queued input is kept and never run", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "interrupted.pi.sql");
  const log = await openLog(dir);

  await importLegacyChat(log, path);

  const entries = await all(log);
  const original = golden("interrupted.entries.json");
  expect(entries.slice(0, original.length)).toEqual(original);
  const added = entries.slice(original.length);
  expect(added).toEqual([
    expect.objectContaining({
      kind: AXON_REPLY_ENTRY,
      data: expect.objectContaining({
        requestId: "p1",
        outcome: "failed",
        error: "unknown",
      }),
    }),
    expect.objectContaining({
      kind: MESSAGE_ENTRY,
      data: { requestId: "p2", text: "queued" },
      model: [
        expect.objectContaining({
          role: "user",
          content: [
            { type: "text", text: "queued" },
            expect.objectContaining({ type: "image", mimeType: "image/png" }),
          ],
        }),
      ],
    }),
    expect.objectContaining({
      kind: AXON_REPLY_ENTRY,
      data: expect.objectContaining({ requestId: "p2", error: "unknown" }),
    }),
  ]);
  const context = await log.context(C);
  expect(context.messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: expect.stringContaining("unknown") }],
  });
  expect(await logWrite(log, "p2", "queued")).toBe(Number(added[1]?.["id"]));
});

test("a write still queued in Pi is imported once, and a queued export write is not copied back", async () => {
  const dir = dataDir();
  const queue = (
    db: Database,
    id: number,
    requestId: string,
    entry: object,
  ) => {
    db.query(
      "INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, 1, ?, 'queued', ?)",
    ).run(
      id,
      JSON.stringify(requestId),
      JSON.stringify({
        id,
        conversationId: 1,
        requestId,
        type: "write",
        status: "queued",
      }),
    );
    db.query(
      "INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (3, ?, 'delta', 1, ?)",
    ).run(
      100 + id,
      JSON.stringify([["p", ["items"], 1, 0, [{ id, mode: "write", entry }]]]),
    );
  };
  const path = legacyChat(dir, "interrupted.pi.sql", (db) => {
    queue(db, 30, "w9", { kind: "crumble.note", data: { n: 9 } });
    queue(db, 31, "crumble-export:4", { kind: "crumble.note", data: { n: 4 } });
  });
  const log = await openLog(dir);

  await importLegacyChat(log, path);

  expect(
    (await all(log))
      .filter((entry) => entry["kind"] === "crumble.note")
      .map((entry) => entry["data"]),
  ).toEqual([{ n: 1 }, { n: 9 }]);
});

test("a chat log of the previous release keeps its entries and gains only what Pi wrote after the rollback", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "switched.pi.sql");
  mkdirSync(chatLogDir(dir), { recursive: true });
  loadSql(
    join(chatLogDir(dir), "bot.sqlite"),
    fixture("switched.chat-log.sql"),
  );
  const log = await openLog(dir);
  const before = await all(log);

  await importLegacyChat(log, path);

  const entries = await all(log);
  expect(entries.slice(0, before.length)).toEqual(before);
  expect(entries.slice(before.length).map((entry) => entry["id"])).toEqual([
    63, 65, 67, 69, 71,
  ]);
  expect(entries.map(withoutId)).toEqual(
    golden("switched.pi-entries.json").map(withoutId),
  );
  expect(await log.context(C)).toEqual(golden("switched.pi-context.json"));
});

test("Pi entries whose IDs the native chat log already uses get new IDs, with edits and replies following them", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql", (db) =>
    db.query("DELETE FROM entries WHERE id = ?").run(COMPACTION),
  );
  const log = await openLog(dir);

  for (let index = 0; index < 40; index++) {
    await logWrite(log, `axon-${index}`, `axon ${index}`);
  }

  await importLegacyChat(log, path);

  const history = (
    golden("history.entries.json") as Array<{
      id: number;
      data?: { requestId?: string; replyTo?: string };
    }>
  ).filter((entry) => entry.id !== COMPACTION);
  const imported = (await all(log)).slice(40);
  expect(imported.map((entry) => entry["id"])).toEqual(
    history.map((_, index) => 41 + index),
  );
  const moved = new Map(history.map((entry, index) => [entry.id, 41 + index]));
  const asked = history.find((entry) => entry.data?.requestId === "r1")!;
  expect(
    imported.find(
      (entry) => (entry["data"] as { requestId?: string })?.requestId === "r2",
    )?.["data"],
  ).toMatchObject({ replyTo: `bot:${moved.get(asked.id)}` });
  expect(
    imported.find((entry) => entry["kind"] === "pi.edit")?.["edits"],
  ).toMatchObject([{ target: moved.get(21) }, { target: moved.get(23) }]);
  const context = await log.context(C);
  expect(context.head).toBeUndefined();
  expect(context.messages.slice(0, 2)).toMatchObject([
    { role: "system" },
    { role: "user", content: "axon 0" },
  ]);
  expect(JSON.stringify(context.messages)).toContain('"replaced"');
});

test("a Pi compaction that would hide entries the chat log wrote without Pi is refused, and nothing is imported", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql");
  const log = await openLog(dir);

  for (let index = 0; index < 40; index++) {
    await logWrite(log, `axon-${index}`, `axon ${index}`);
  }
  const before = await all(log);
  const context = await log.context(C);

  await expect(importLegacyChat(log, path)).rejects.toThrow(
    "would hide 40 chat entries (from 1)",
  );
  expect(await all(log)).toEqual(before);
  expect(await log.context(C)).toEqual(context);
  expect(chatLogStore(log).meta("legacy_chat_imported")).toBeUndefined();
});

test("a Pi compaction may follow chat log entries that Pi was given", async () => {
  const dir = dataDir();
  const path = legacyChat(dir, "history.pi.sql", (db) =>
    db
      .query(
        "INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (90, 1, ?, 'done', ?)",
      )
      .run(
        JSON.stringify("crumble-export:1"),
        JSON.stringify({
          id: 90,
          conversationId: 1,
          requestId: "crumble-export:1",
          type: "write",
          status: "done",
          entry: 9,
        }),
      ),
  );
  const log = await openLog(dir);
  await logWrite(log, "x1", "given to Pi");

  await importLegacyChat(log, path);

  const context = await log.context(C);
  expect(context.head?.kind).toBe("pi.compaction");
  expect(JSON.stringify(context.messages)).not.toContain("given to Pi");
});
