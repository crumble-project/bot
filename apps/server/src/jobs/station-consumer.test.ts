import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedRuntime } from "effect";
import { ProductDatabase } from "../shared/product-database";
import { StationHttpError } from "./station-client";
import type { StationJob } from "./station-client";
import { makeStationConsumer } from "./station-backend";
import type { StationDeliveryHandler } from "./station-backend";
import { stationStore } from "./station-store";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const mapping = {
  owner: "account",
  id: "job",
  agentId: "bot",
  name: "edit",
  base: "base",
  repo: "/repo",
  reporter: "reporter",
};
const completed: StationJob = {
  id: "job",
  sessionId: "worker",
  status: "completed",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  question: null,
  result: { kind: "no-change", base: "base" },
  summary: "Done",
  failure: null,
};
const terminalEvent = {
  id: 8,
  jobId: "job",
  type: "terminal",
  data: { transcript: "must not be copied" },
};
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "station-consumer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const open = async () => {
    const runtime = ManagedRuntime.make(ProductDatabase.layer(dir));
    cleanups.push(() => runtime.dispose());
    const store = await runtime.runPromise(stationStore);
    return { runtime, store };
  };
  const initial = await open();
  await initial.runtime.runPromise(initial.store.reserve(mapping));
  return { ...initial, open };
}
const client = {
  events: async () => ({ events: [terminalEvent] }),
  get: async () => completed,
  answer: async () => ({
    question_id: "q",
    reason: "answered" as const,
    duplicate: false,
  }),
};
function receiver() {
  const inputs = new Map<string, unknown>();
  const publications = new Map<string, string>();
  const callbacks: StationDeliveryHandler = async (row, delivery) => {
    if (delivery.kind === "terminal")
      publications.set(delivery.key, delivery.job.summary!);
    inputs.set(delivery.key, {
      bot: row.agentId,
      reporter: row.reporter,
      job: delivery.job,
    });
    return `pi:${delivery.key}`;
  };
  return { callbacks, inputs, publications };
}

test("replaying a terminal page produces one durable Pi input", async () => {
  const { runtime, store } = await setup();
  const received = receiver();
  const consumer = makeStationConsumer(store, client, received.callbacks);
  await runtime.runPromise(consumer.poll("account"));
  await runtime.runPromise(consumer.poll("account"));
  expect([...received.inputs.keys()]).toEqual([
    JSON.stringify(["account", "job", "terminal"]),
  ]);
  expect(await runtime.runPromise(store.pending("account"))).toEqual([]);
  expect(await runtime.runPromise(store.cursor("account"))).toBe(8);
  expect((await runtime.runPromise(store.get("account", "job")))?.card).toEqual(
    completed,
  );
  expect([...received.inputs.values()]).toEqual([
    { bot: "bot", reporter: "reporter", job: completed },
  ]);
  expect(JSON.stringify([...received.inputs.values()])).not.toContain(
    "must not be copied",
  );
});

test("a crash after Pi submission reuses the delivery key after reopening", async () => {
  const { runtime, store, open } = await setup();
  const received = receiver();
  const consumer = makeStationConsumer(store, client, async (...args) => {
    await received.callbacks(...args);
    throw new Error("crash before receipt");
  });
  await expect(runtime.runPromise(consumer.poll("account"))).rejects.toThrow(
    "crash before receipt",
  );
  await runtime.dispose();
  const reopened = await open();
  const retry = makeStationConsumer(reopened.store, client, received.callbacks);
  expect(
    await reopened.runtime.runPromise(reopened.store.cursor("account")),
  ).toBe(8);
  await reopened.runtime.runPromise(retry.poll("account"));
  expect([...received.inputs.keys()]).toEqual([
    JSON.stringify(["account", "job", "terminal"]),
  ]);
  expect([...received.publications.values()]).toEqual(["Done"]);
  expect(
    await reopened.runtime.runPromise(reopened.store.pending("account")),
  ).toEqual([]);
});

test("job names and cursors stay isolated by account", async () => {
  const { runtime, store } = await setup();
  await runtime.runPromise(
    store.reserve({ ...mapping, owner: "other", repo: "/other" }),
  );
  const consumer = makeStationConsumer(store, client, receiver().callbacks);
  await runtime.runPromise(consumer.poll("account"));
  expect(await runtime.runPromise(store.cursor("other"))).toBe(0);
  expect(
    (await runtime.runPromise(store.list("other", "bot"))).map(
      (row) => row.repo,
    ),
  ).toEqual(["/other"]);
  expect(
    (await runtime.runPromise(store.get("other", "job")))?.card,
  ).toBeNull();
});

test("unknown job events advance the cursor without delivery", async () => {
  const { runtime, store } = await setup();
  const received = receiver();
  const consumer = makeStationConsumer(
    store,
    {
      ...client,
      events: async () => ({
        events: [{ ...terminalEvent, jobId: "unknown" }],
      }),
    },
    received.callbacks,
  );
  await runtime.runPromise(consumer.poll("account"));
  expect(await runtime.runPromise(store.cursor("account"))).toBe(8);
  expect([...received.inputs.values()]).toEqual([]);
});

test("a losing question answer returns the authoritative conflict", async () => {
  const { runtime, store } = await setup();
  const consumer = makeStationConsumer(
    store,
    {
      ...client,
      answer: async () => {
        throw new StationHttpError(
          409,
          "Already answered",
          "stale_question",
          "answered",
        );
      },
    },
    receiver().callbacks,
  );
  await expect(
    runtime.runPromise(
      consumer.answer("account", "job", { question_id: "q", selected: [0] }),
    ),
  ).rejects.toThrow("Question changed");
  expect((await runtime.runPromise(store.get("account", "job")))?.card).toEqual(
    completed,
  );
});

test("unavailable Station answers remain failures rather than conflicts", async () => {
  const { runtime, store } = await setup();
  const consumer = makeStationConsumer(
    store,
    {
      ...client,
      answer: async () => {
        throw new StationHttpError(503, "Unavailable");
      },
    },
    receiver().callbacks,
  );
  await expect(
    runtime.runPromise(
      consumer.answer("account", "job", { question_id: "q", selected: [0] }),
    ),
  ).rejects.toThrow("Unavailable");
});

test("an open question is delivered once using its question identity", async () => {
  const { runtime, store } = await setup();
  const waiting: StationJob = {
    ...completed,
    status: "waiting",
    result: null,
    question: {
      question_id: "q",
      operation_id: "op",
      question: "Which?",
      header: "Choice",
      choices: [{ label: "A", description: "First" }],
      multi: false,
    },
  };
  const received = receiver();
  const consumer = makeStationConsumer(
    store,
    {
      ...client,
      events: async () => ({
        events: [
          { ...terminalEvent, type: "question" },
          { ...terminalEvent, id: 9, type: "question" },
        ],
      }),
      get: async () => waiting,
    },
    received.callbacks,
  );
  await runtime.runPromise(consumer.poll("account"));
  expect([...received.inputs.keys()]).toEqual([
    JSON.stringify(["account", "job", "question", "q"]),
  ]);
  expect([...received.publications.values()]).toEqual([]);
});
