import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { afterEach, expect, test } from "bun:test";
import type { AxonProcess } from "./rpc";
import { readUsage, recordUsage } from "./usage-ledger";

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function storage() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-usage-"));
  directories.push(directory);

  return directory;
}

const model = { provider: "soma", model: "m1" };

const wire = (input: number, output: number, cost: number) => ({
  input,
  output,
  cache_read: 0,
  cache_write: 0,
  reasoning: 0,
  cost,
});

// An Axon process whose `state` reports `usage`, or fails when it is an
// Error, as a process that already exited does.
function axon(sessionId: string, usage: JsonValue | Error): AxonProcess {
  return {
    sessionId,
    state: {},
    exited: Promise.resolve(0),
    request: async (method) => {
      if (method !== "state") {
        throw new Error(`unexpected ${method}`);
      }

      if (usage instanceof Error) {
        throw usage;
      }

      return { session_id: sessionId, usage };
    },
    onNotification: () => () => {},
    finished: () => Promise.reject(new Error("no operation")),
    shutdown: async () => {},
    kill: () => {},
  };
}

test("a bot Axon never reported usage for has no record, not a zero one", async () => {
  expect(await readUsage(storage())).toBeUndefined();
});

test("the bot's session counts only its growth, however often it is recorded", async () => {
  const dir = storage();

  await recordUsage(dir, axon("s1", wire(100, 20, 0.5)), model, "session");
  // A retried turn or a restart resumes the same session: same total.
  await recordUsage(dir, axon("s1", wire(100, 20, 0.5)), model, "session");
  await recordUsage(dir, axon("s1", wire(130, 30, 0.75)), model, "session");

  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 160, cost: 0.75 } },
    tools: {},
    complete: true,
  });
});

test("a new session counts whole, under the model the bot then runs on", async () => {
  const dir = storage();

  await recordUsage(dir, axon("s1", wire(100, 0, 1)), model, "session");
  await recordUsage(
    dir,
    axon("s2", wire(40, 2, 0.25)),
    { provider: "soma", model: "m2" },
    "session",
  );

  expect((await readUsage(dir))?.models).toEqual({
    "soma/m1": { tokens: 100, cost: 1 },
    "soma/m2": { tokens: 42, cost: 0.25 },
  });
});

test("each aside counts whole, beside the session, and changes running together all land", async () => {
  const dir = storage();

  await Promise.all([
    recordUsage(dir, axon("s1", wire(100, 0, 1)), model, "session"),
    recordUsage(dir, axon("a1", wire(10, 5, 0.25)), model, "aside"),
    recordUsage(dir, axon("a2", wire(10, 5, 0.25)), model, "aside"),
  ]);
  await recordUsage(dir, axon("s1", wire(100, 0, 1)), model, "session");

  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 130, cost: 1.5 } },
    tools: {},
    complete: true,
  });
});

test("a lost aside marks the record incomplete instead of counting zero", async () => {
  const dir = storage();

  await recordUsage(dir, axon("s1", wire(100, 0, 1)), model, "session");
  await recordUsage(dir, axon("a1", new Error("exited")), model, "aside");

  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 100, cost: 1 } },
    tools: {},
    complete: false,
  });
});

test("an unreadable session total is left for the session's next recording", async () => {
  const dir = storage();

  await recordUsage(dir, axon("s1", wire(100, 0, 1)), model, "session");
  await recordUsage(dir, axon("s1", new Error("exited")), model, "session");
  await recordUsage(dir, axon("s1", { input: "?" }), model, "session");
  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 100, cost: 1 } },
    tools: {},
    complete: false,
  });

  await recordUsage(dir, axon("s1", wire(150, 0, 1.5)), model, "session");
  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 150, cost: 1.5 } },
    tools: {},
    complete: true,
  });
});

test("an unread session total is missing until the same session catches up", async () => {
  const dir = storage();

  await recordUsage(dir, axon("s1", new Error("exited")), model, "session");
  expect(await readUsage(dir)).toEqual({
    models: {},
    tools: {},
    complete: false,
  });

  await recordUsage(dir, axon("s1", wire(50, 0, 0.5)), model, "session");
  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 50, cost: 0.5 } },
    tools: {},
    complete: true,
  });
});

test("a new session while the old one's growth is pending marks the record incomplete", async () => {
  const dir = storage();

  await recordUsage(dir, axon("s1", wire(100, 0, 1)), model, "session");
  await recordUsage(dir, axon("s1", new Error("exited")), model, "session");
  await recordUsage(dir, axon("s2", wire(10, 0, 0.1)), model, "session");
  // The lost growth stays lost, even when s2 is recorded again.
  await recordUsage(dir, axon("s2", wire(10, 0, 0.1)), model, "session");

  expect(await readUsage(dir)).toEqual({
    models: { "soma/m1": { tokens: 110, cost: 1.1 } },
    tools: {},
    complete: false,
  });
});
