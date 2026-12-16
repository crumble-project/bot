import { afterEach, expect, spyOn, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, Type, type Message } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type Conversation,
  type EntryDraft,
  type EntryRecord,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AXON_REPLY_ENTRY, MESSAGE_ENTRY } from "../transcript/entries";
import {
  ChatLogFiles,
  chatLogDir,
  chatLogStore,
  type ChatLog,
} from "./chat-log";
import { exportToPi, importFromPi, needsExport } from "./pi-migration";
import { exportAllToPi } from "./rollback";

const C = BACKGROUND_CONTEXT;
const MODEL = { provider: "crumble", model: "test" };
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

function dataDir() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-pi-migration-"));
  directories.push(directory);

  return directory;
}

const piPath = (dir: string, agentId = "bot") =>
  join(dir, "agents", `${agentId}.sqlite`);

async function openPi(
  path: string,
  options: Partial<Parameters<typeof Harness.open>[1]> = {},
) {
  const pi = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: createModels(), registry: createRegistry(), ...options },
    C,
  );
  cleanup.push(() => pi.close(C));

  return pi;
}

async function openLog(dir: string, agentId = "bot") {
  const logs = new ChatLogFiles(chatLogDir(dir));
  cleanup.push(() => logs.close());

  return logs.open(agentId);
}

async function piWrite(root: Conversation, entry: EntryDraft) {
  const settled = await (
    await root.submit({ type: "write", entry }, C)
  ).wait(C);

  if (settled.status !== "done") {
    throw new Error("Pi write failed");
  }

  return settled.entry;
}

async function logWrite(log: ChatLog, requestId: string, entry: EntryDraft) {
  const settled = await (
    await log.submit(
      {
        type: "write",
        requestId,
        entry: {
          kind: entry.kind,
          ...(entry.data !== undefined && { data: entry.data }),
          ...(entry.model !== undefined && { model: entry.model }),
        },
      },
      C,
    )
  ).wait(C);

  return Number(settled.entry);
}

async function all(conversation: Pick<ChatLog, "entries">) {
  const items: Array<EntryRecord> = [];
  let cursor: Parameters<ChatLog["entries"]>[2];

  do {
    const page = await conversation.entries(
      cursor ? {} : { order: "ascending" },
      3,
      cursor,
      C,
    );
    items.push(...page.items);
    cursor = page.next;
  } while (cursor);

  return items;
}

const user = (content: string, timestamp = 1): Message => ({
  role: "user",
  content,
  timestamp,
});

const assistant = (
  content: Extract<Message, { role: "assistant" }>["content"],
  stopReason: "stop" | "toolUse" | "error" | "aborted" = "stop",
  timestamp = 5,
): Message => ({
  role: "assistant",
  content,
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
  stopReason,
  timestamp,
});

const call = (id: string) => ({
  type: "toolCall" as const,
  id,
  name: "lookup",
  arguments: {},
});

const result = (id: string): Message => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "lookup",
  content: [{ type: "text", text: `result ${id}` }],
  isError: false,
  timestamp: 9,
});

const message = (requestId: string, text: string, extra = {}) => ({
  kind: MESSAGE_ENTRY,
  data: { requestId, text, ...extra },
  model: [user(text)],
});

test("the first import keeps Pi's entry IDs and records, image blocks included", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  const asked = await piWrite(root, message("r1", "What is this?"));
  await piWrite(root, {
    kind: MESSAGE_ENTRY,
    data: { requestId: "r2", text: "see", replyTo: `bot:${asked}` },
    model: [
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
        timestamp: 2,
      },
    ],
  });
  await piWrite(root, {
    kind: "pi.assistant",
    model: [assistant([{ type: "text", text: "A cat." }])],
  });
  const log = await openLog(dir);

  expect(await importFromPi(log, pi)).toEqual({ imported: 3 });
  expect(await all(log)).toEqual(await all(root));
  expect((await all(log)).map((entry) => Number(entry.id))).toEqual([7, 9, 11]);
});

test("the imported log derives the same model context as Pi", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  await piWrite(root, {
    kind: "pi.system",
    model: [{ role: "system", content: "old", timestamp: 1 }],
  });
  await piWrite(root, message("r1", "one"));
  const calls = await piWrite(root, {
    kind: "pi.assistant",
    model: [assistant([call("c1"), call("c2")], "toolUse", 7)],
  });
  await piWrite(root, { kind: "k", model: [user("between", 8)] });
  await piWrite(root, { kind: "k", model: [result("c2"), result("stray")] });
  const omitted = await piWrite(root, message("r2", "omit me"));
  const replaced = await piWrite(root, message("r3", "replace me"));
  await piWrite(root, { kind: "k", data: { note: 1 } });
  await piWrite(root, {
    kind: "k",
    edits: [
      { target: omitted, action: "omit" },
      { target: replaced, action: "replace", messages: [user("first edit")] },
    ],
  });
  await piWrite(root, {
    kind: "k",
    edits: [
      { target: replaced, action: "replace", messages: [user("newest edit")] },
    ],
    model: [user("carrier")],
  });
  await piWrite(root, {
    kind: "pi.compaction",
    head: calls,
    model: [user("summary")],
  });
  await piWrite(root, {
    kind: "pi.system",
    model: [{ role: "system", content: "new", timestamp: 3 }],
  });
  await piWrite(root, {
    kind: "pi.assistant",
    model: [assistant([{ type: "text", text: "failed" }], "error")],
  });
  await piWrite(root, {
    kind: "pi.assistant",
    model: [assistant([{ type: "text", text: "stopped" }], "aborted")],
  });
  await piWrite(root, {
    kind: "pi.assistant",
    model: [assistant([call("c3")], "toolUse", 11)],
  });
  await piWrite(root, message("r4", "after"));
  const log = await openLog(dir);
  await importFromPi(log, pi);

  const expected = await root.context(C);
  expect(expected.head).toBeDefined();
  expect(await log.context(C)).toEqual(expected);
});

test("importing again copies nothing, and an import that fails midway leaves nothing", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  await piWrite(root, message("r1", "one"));
  await piWrite(root, message("r2", "two"));
  const log = await openLog(dir);
  const store = chatLogStore(log);
  const append = store.append;
  let calls = 0;
  const failing = spyOn(store, "append").mockImplementation((entry) => {
    if (++calls === 2) {
      throw new Error("disk full");
    }

    return append(entry);
  });

  await expect(importFromPi(log, pi)).rejects.toThrow("disk full");
  failing.mockRestore();
  expect(await all(log)).toEqual([]);

  expect(await importFromPi(log, pi)).toEqual({ imported: 2 });
  expect(await importFromPi(log, pi)).toEqual({ imported: 0 });
  expect(await all(log)).toEqual(await all(root));
});

test("a later import gives Pi entries below the log's newest ID new IDs and remaps head and edits", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  const first = await piWrite(root, message("r1", "one"));
  const log = await openLog(dir);
  await importFromPi(log, pi);

  for (let index = 0; index < 20; index++) {
    await logWrite(
      log,
      `axon-${index}`,
      message(`axon-${index}`, `axon ${index}`),
    );
  }
  const newest = (await all(log)).at(-1)!.id;
  const edited = await piWrite(root, {
    kind: "k",
    edits: [{ target: first, action: "omit" }],
    model: [user("edit")],
  });
  const kept = await piWrite(root, message("r2", "kept"));
  await piWrite(root, {
    kind: "pi.compaction",
    head: kept,
    model: [user("summary")],
  });
  expect(edited).toBeLessThan(newest);

  expect(await importFromPi(log, pi)).toEqual({ imported: 3 });
  const added = (await all(log)).filter((entry) => entry.id > newest);
  expect(added).toEqual([
    expect.objectContaining({
      id: newest + 1,
      edits: [{ target: first, action: "omit" }],
    }),
    expect.objectContaining({
      id: newest + 2,
      data: { requestId: "r2", text: "kept" },
    }),
    expect.objectContaining({ id: newest + 3, head: newest + 2 }),
  ]);
  const context = await log.context(C);
  expect(context.entries.map((entry) => Number(entry.id))).toEqual([
    newest + 3,
    newest + 2,
  ]);
  expect(await importFromPi(log, pi)).toEqual({ imported: 0 });
});

test("entries exported to Pi do not come back on the next import", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  await piWrite(root, message("r1", "from Pi"));
  const log = await openLog(dir);
  await importFromPi(log, pi);
  await logWrite(log, "a1", message("a1", "from Axon", { engine: "axon" }));
  await logWrite(log, "axon-reply:a1", {
    kind: AXON_REPLY_ENTRY,
    data: { requestId: "a1", text: "hi", outcome: "completed", tools: [] },
    model: [assistant([{ type: "text", text: "hi" }])],
  });
  expect(needsExport(log)).toBe(true);

  expect(await exportToPi(log, pi, MODEL)).toEqual({ exported: 2 });
  expect(needsExport(log)).toBe(false);
  expect((await all(root)).map((entry) => entry.data)).toEqual([
    { requestId: "r1", text: "from Pi" },
    { requestId: "a1", text: "from Axon", engine: "axon" },
    { requestId: "a1", text: "hi", outcome: "completed", tools: [] },
  ]);

  await piWrite(root, message("r2", "back on Pi"));
  expect(await importFromPi(log, pi)).toEqual({ imported: 1 });
  expect((await all(log)).map((entry) => entry.data)).toEqual([
    { requestId: "r1", text: "from Pi" },
    { requestId: "a1", text: "from Axon", engine: "axon" },
    { requestId: "a1", text: "hi", outcome: "completed", tools: [] },
    { requestId: "r2", text: "back on Pi" },
  ]);
});

test("an export retried after a crash writes each entry to Pi once", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const log = await openLog(dir);
  await logWrite(log, "a1", message("a1", "one"));
  await logWrite(log, "a2", message("a2", "two"));
  const crash = spyOn(chatLogStore(log), "markExported").mockImplementationOnce(
    () => {
      throw new Error("crash");
    },
  );

  await expect(exportToPi(log, pi, MODEL)).rejects.toThrow("crash");
  crash.mockRestore();
  expect(await exportToPi(log, pi, MODEL)).toEqual({ exported: 2 });
  expect(await exportToPi(log, pi, MODEL)).toEqual({ exported: 0 });

  const root = await pi.root(C);
  expect((await all(root)).map((entry) => entry.data)).toEqual([
    { requestId: "a1", text: "one" },
    { requestId: "a2", text: "two" },
  ]);
});

test("an Axon turn without a reply reaches Pi with an outcome-unknown marker", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const log = await openLog(dir);
  await logWrite(log, "done", message("done", "answered", { engine: "axon" }));
  await logWrite(log, "axon-reply:done", {
    kind: AXON_REPLY_ENTRY,
    data: { requestId: "done", text: "ok", outcome: "completed", tools: [] },
    model: [assistant([{ type: "text", text: "ok" }])],
  });
  await logWrite(log, "open", message("open", "cut off", { engine: "axon" }));

  await exportToPi(log, pi, MODEL);
  await exportToPi(log, pi, MODEL);

  const replies = (await all(await pi.root(C))).filter(
    (entry) => entry.kind === AXON_REPLY_ENTRY,
  );
  expect(replies.map((entry) => entry.data)).toEqual([
    expect.objectContaining({ requestId: "done", outcome: "completed" }),
    expect.objectContaining({
      requestId: "open",
      outcome: "failed",
      error: "unknown",
    }),
  ]);
});

function heldTool() {
  const state = { runs: 0, started: Promise.withResolvers<void>() };
  const tool = defineTool({
    name: "held",
    description: "Waits until the harness closes",
    parameters: Type.Object({}),
    execute: async (_args, _api, context) => {
      state.runs++;
      state.started.resolve();
      await new Promise((resolve) =>
        context.abortSignal?.addEventListener("abort", resolve),
      );
      throw new Error("stopped");
    },
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "held", tools: [tool] }));

  return { state, registry };
}

function fauxModels(
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);

  return { faux, models };
}

async function interruptedPi(path: string) {
  const first = heldTool();
  const before = fauxModels([
    fauxAssistantMessage(fauxToolCall("held", {}), { stopReason: "toolUse" }),
  ]);
  const running = await Harness.open(
    await openNodeSqliteStorage(path),
    { models: before.models, registry: first.registry },
    C,
  );
  const root = await running.root(C, {
    agent: { model: { provider: "faux", modelId: "test" } },
  });
  running.resume();
  await root.submit(
    {
      type: "input",
      requestId: "p1",
      content: "start",
      entry: { kind: MESSAGE_ENTRY, data: { requestId: "p1", text: "start" } },
    },
    C,
  );
  await first.state.started.promise;
  await root.submit(
    {
      type: "input",
      requestId: "p2",
      content: "queued",
      entry: { kind: MESSAGE_ENTRY, data: { requestId: "p2", text: "queued" } },
    },
    C,
  );
  await running.close(C);
}

test("a Pi turn running at import is kept, marked unknown, and never runs again in Pi", async () => {
  const dir = dataDir();
  const path = piPath(dir);
  await interruptedPi(path);

  const pi = await openPi(path);
  const log = await openLog(dir);
  await importFromPi(log, pi);
  await pi.close(C);

  const entries = await all(log);
  expect(
    entries
      .filter((entry) => entry.kind === MESSAGE_ENTRY)
      .map((entry) => entry.data),
  ).toEqual([
    { requestId: "p1", text: "start" },
    { requestId: "p2", text: "queued" },
  ]);
  expect(
    entries.find(
      (entry) =>
        entry.kind === MESSAGE_ENTRY && entry.model?.[0]?.content === "queued",
    ),
  ).toBeDefined();
  expect(
    entries
      .filter((entry) => entry.kind === AXON_REPLY_ENTRY)
      .map((entry) => entry.data),
  ).toEqual([
    expect.objectContaining({
      requestId: "p1",
      outcome: "failed",
      error: "unknown",
    }),
    expect.objectContaining({
      requestId: "p2",
      outcome: "failed",
      error: "unknown",
    }),
  ]);

  const second = heldTool();
  const after = fauxModels([fauxAssistantMessage("ran again")]);
  const resumed = await openPi(path, {
    models: after.models,
    registry: second.registry,
  });
  resumed.resume();
  await resumed.waitForIdle(C);
  expect(after.faux.state.callCount).toBe(0);
  expect(second.state.runs).toBe(0);

  expect(await exportToPi(log, resumed, MODEL)).toEqual({ exported: 3 });
  expect(after.faux.state.callCount).toBe(0);
  const piEntries = await all(await resumed.root(C));
  expect(
    piEntries
      .filter((entry) => entry.kind === MESSAGE_ENTRY)
      .map((entry) => entry.data),
  ).toEqual([
    { requestId: "p1", text: "start" },
    { requestId: "p2", text: "queued" },
  ]);
  expect(await importFromPi(log, resumed)).toEqual({
    imported: expect.any(Number),
  });
  const reimported = (await all(log)).filter(
    (entry) => entry.kind === MESSAGE_ENTRY,
  );
  expect(reimported).toHaveLength(2);
});

test("an export right after the import waits for the stopped Pi turn before writing", async () => {
  const dir = dataDir();
  const path = piPath(dir);
  await interruptedPi(path);
  const log = await openLog(dir);
  const stopped = await openPi(path);
  await importFromPi(log, stopped);
  await stopped.close(C);
  const after = fauxModels([fauxAssistantMessage("ran again")]);
  const pi = await openPi(path, {
    models: after.models,
    registry: heldTool().registry,
  });

  expect(await exportToPi(log, pi, MODEL)).toEqual({ exported: 3 });
  expect(after.faux.state.callCount).toBe(0);
  expect((await pi.inspect(C)).submissions).toEqual([]);
});

test("the rollback command exports every bot's log into its Pi file", async () => {
  const dir = dataDir();
  const log = await openLog(dir, "bot-a");
  await logWrite(log, "a1", message("a1", "hello", { engine: "axon" }));
  await logWrite(log, "axon-reply:a1", {
    kind: AXON_REPLY_ENTRY,
    data: { requestId: "a1", text: "hi", outcome: "completed", tools: [] },
    model: [assistant([{ type: "text", text: "hi" }])],
  });
  await (await openLog(dir, "bot-b")).entries({}, 1, undefined, C);
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }

  expect(await exportAllToPi(dir)).toEqual([
    { agentId: "bot-a", exported: 2 },
    { agentId: "bot-b", exported: 0 },
  ]);
  expect(await exportAllToPi(dir)).toEqual([
    { agentId: "bot-a", exported: 0 },
    { agentId: "bot-b", exported: 0 },
  ]);
  const pi = await openPi(piPath(dir, "bot-a"));
  expect((await all(await pi.root(C))).map((entry) => entry.kind)).toEqual([
    MESSAGE_ENTRY,
    AXON_REPLY_ENTRY,
  ]);
});

test("an export that crashed after Pi wrote an entry is linked, not copied back, by the next import", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const log = await openLog(dir);
  await logWrite(log, "a1", message("a1", "one"));
  await logWrite(log, "a2", message("a2", "two"));
  const crash = spyOn(chatLogStore(log), "markExported").mockImplementationOnce(
    () => {
      throw new Error("crash");
    },
  );

  await expect(exportToPi(log, pi, MODEL)).rejects.toThrow("crash");
  crash.mockRestore();
  const before = await all(log);

  expect(await importFromPi(log, pi)).toEqual({ imported: 0 });
  expect(await all(log)).toEqual(before);
  expect(await exportToPi(log, pi, MODEL)).toEqual({ exported: 1 });
  expect(await importFromPi(log, pi)).toEqual({ imported: 0 });

  const root = await pi.root(C);
  expect((await all(root)).map((entry) => entry.data)).toEqual([
    { requestId: "a1", text: "one" },
    { requestId: "a2", text: "two" },
  ]);
  expect(await all(log)).toEqual(before);
});

test("a Pi entry whose edit or head refers to an entry the log lacks fails the import and changes nothing", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  const first = await piWrite(root, message("r1", "one"));
  const log = await openLog(dir);
  const store = chatLogStore(log);
  store.setMeta("pi_through", String(first));
  await logWrite(log, "x1", message("x1", "unrelated"));
  const before = await all(log);
  await piWrite(root, {
    kind: "k",
    edits: [{ target: first, action: "omit" }],
    model: [user("edit")],
  });

  await expect(importFromPi(log, pi)).rejects.toThrow(
    `refers to entry ${first}`,
  );
  expect(await all(log)).toEqual(before);
  expect(store.meta("pi_through")).toBe(String(first));
});

test("a Pi-era input keeps its request ID, so a retry on the log finds it", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  await piWrite(root, message("r1", "one"));
  const log = await openLog(dir);
  await importFromPi(log, pi);
  const imported = await all(log);

  expect(await logWrite(log, "r1", message("r1", "one"))).toBe(
    Number(imported[0]!.id),
  );
  expect(await all(log)).toEqual(imported);
});

test("a queued Pi write without a request ID is imported once across repeated imports", async () => {
  const dir = dataDir();
  const pi = await openPi(piPath(dir));
  const root = await pi.root(C);
  await piWrite(root, message("r1", "one"));
  const queued = {
    id: 99,
    conversationId: root.id,
    type: "write",
    status: "queued",
  } as unknown as SubmissionRecord;
  const inspect = pi.inspect.bind(pi);
  spyOn(pi, "inspect").mockImplementation(async (context) => ({
    ...(await inspect(context)),
    submissions: [queued],
  }));
  spyOn(pi, "snapshot").mockImplementation((async () => ({
    items: [{ id: 99, mode: "write", entry: { kind: "note", data: { n: 1 } } }],
  })) as unknown as Harness["snapshot"]);
  // A crash before Pi withdraws the write leaves it queued for the next import.
  spyOn(pi, "abortSubmission").mockImplementation(async () => "not_found");
  const log = await openLog(dir);

  expect(await importFromPi(log, pi)).toEqual({ imported: 2 });
  expect(await importFromPi(log, pi)).toEqual({ imported: 0 });
  expect(
    (await all(log))
      .filter((entry) => entry.kind === "note")
      .map((entry) => entry.data),
  ).toEqual([{ n: 1 }]);
});

test("the rollback command exports the other bots when one fails, and exits nonzero", async () => {
  const dir = dataDir();
  for (const agentId of ["bot-a", "bot-b"]) {
    const log = await openLog(dir, agentId);
    await logWrite(log, "a1", message("a1", "hello", { engine: "axon" }));
  }
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
  await Bun.write(piPath(dir, "bot-a"), "not a database, synthetic");

  const results = await exportAllToPi(dir);
  expect(results).toEqual([
    { agentId: "bot-a", failed: expect.any(String) },
    { agentId: "bot-b", exported: 1 },
  ]);

  const command = Bun.spawn(
    [process.execPath, join(import.meta.dir, "rollback.ts"), dir],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(await command.exited).toBe(1);
  expect(await new Response(command.stderr).text()).toContain("bot-a: failed");
});
