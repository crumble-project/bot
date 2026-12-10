import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, ManagedRuntime } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { stationTools } from "./station-tools";
import { ProductDatabase } from "../shared/product-database";
import { stationStore, STATION_RETENTION_MS } from "./station-store";
import { makeStationBackend } from "./station-backend";
import type { StationJob } from "./station-client";
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of close.splice(0)) await cleanup();
});
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "station-backend-"));
  const runtime = ManagedRuntime.make(ProductDatabase.layer(dir));
  close.push(async () => {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = await runtime.runPromise(stationStore);
  let unavailable = false,
    accepted = false;
  const attempts: unknown[] = [];
  const requests: unknown[] = [],
    published: unknown[] = [],
    answers: unknown[] = [];
  const received = new Map<string, string>();
  let job: StationJob = {
    id: "job",
    sessionId: null,
    status: "running",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    question: null,
    result: null,
    summary: null,
    failure: null,
  };
  const backend = makeStationBackend({
    owner: "account",
    store,
    client: {
      start: async (input) => {
        attempts.push(input);
        if (unavailable) throw new Error("offline");
        accepted = true;
        requests.push(input);
        return job;
      },
      get: async () => job,
      events: async () => ({
        events: accepted
          ? [
              {
                id: 8,
                jobId: "job",
                type: "terminal",
                data: { transcript: "private" },
              },
            ]
          : [],
      }),
      stop: async () => (job = { ...job, status: "stopped" }),
      answer: async (_owner, _id, input) => {
        answers.push(input);
        return {
          question_id: input.question_id,
          reason: "answered",
          duplicate: false,
        };
      },
    },
    git: {
      snapshot: async (input) => ({
        baseRef: input.ref ?? "trunk",
        base: "initial",
        bundle: "bundle",
      }),
      publishResult: async (input) => {
        published.push(input);
        return {
          kind: "review",
          base: "initial",
          patch: "cGF0Y2g=",
          sha256: "digest",
          reason: "Unsigned",
        };
      },
    },
    deliver: async (_row, delivery, text) => {
      received.set(delivery.key, text);
      return delivery.key;
    },
  });
  const caller = {
    agentId: "bot",
    taskId: "task",
    conversationId: "chat",
    context: BACKGROUND_CONTEXT,
  };
  const start = {
    action: "start" as const,
    id: "job",
    owner: "org",
    repo: "repo",
    ref: "trunk",
    model: "model",
    prompt: "Task",
    reporter: undefined,
  };
  return {
    ...backend,
    store,
    requests,
    published,
    received,
    answers,
    attempts,
    caller,
    start,
    run: Effect.runPromise,
    offline: (value: boolean) => {
      unavailable = value;
    },
    complete: (updatedAt = Date.now()) => {
      job = {
        ...job,
        status: "completed",
        updatedAt,
        summary: "Done",
        result: {
          kind: "patch",
          base: "initial",
          patch: "cGF0Y2g=",
          sha256: "digest",
        },
      };
    },
  };
}
test("a coding job starts with the bot's canonical Soma chat model without model input", async () => {
  const f = await fixture();
  const model = { provider: "soma", model: "chatgpt/gpt-6.1-sol" };
  const models = createModels();
  models.setProvider(
    fauxProvider({ provider: "soma", models: [{ id: model.model }] }).provider,
  );
  const tool = stationTools(
    "bot",
    { ...f.io, reporter: async () => undefined },
    model,
  ).tools![0]!;
  await tool.execute(
    { action: "start", owner: "org", repo: "repo", prompt: "Task" },
    {
      taskId: "task",
      conversationId: "chat",
      models,
    } as unknown as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  );
  expect(f.requests).toEqual([
    expect.objectContaining({ model: model.model, prompt: "Task" }),
  ]);
});

test("a non-Soma bot receives instructions to change its chat model before Station is contacted", async () => {
  const f = await fixture();
  const tool = stationTools(
    "bot",
    { ...f.io, reporter: async () => undefined },
    { provider: "openai", model: "gpt-6.1-sol" },
  ).tools![0]!;
  await expect(
    tool.execute(
      { action: "start", owner: "org", repo: "repo", prompt: "Task" },
      {
        taskId: "task",
        conversationId: "chat",
        models: createModels(),
      } as unknown as ToolExecutionApi,
      BACKGROUND_CONTEXT,
    ),
  ).rejects.toThrow("choose a Soma chat model in this bot's settings");
  expect(f.attempts).toEqual([]);
  expect(await f.run(f.store.list("account", "bot"))).toEqual([]);
});

test("a retry with no ref retains its resolved base branch", async () => {
  const f = await fixture();
  const { ref: _ref, ...start } = f.start;
  f.offline(true);
  await expect(f.io.start(start, f.caller)).rejects.toThrow("offline");
  f.offline(false);
  await f.io.start(start, f.caller);
  expect(await f.run(f.store.get("account", "job"))).toMatchObject({
    ref: "trunk",
  });
  expect(f.requests).toEqual([
    {
      owner: "account",
      id: "job",
      base: "initial",
      bundle: "bundle",
      prompt: "Task",
      model: "model",
    },
  ]);
});

test("an explicit retry uses the reserved start and discards its accepted payload", async () => {
  const f = await fixture();
  f.offline(true);
  await expect(f.io.start(f.start, f.caller)).rejects.toThrow("offline");
  f.offline(false);
  await f.io.start(f.start, f.caller);
  expect(f.requests).toEqual([
    {
      owner: "account",
      id: "job",
      base: "initial",
      bundle: "bundle",
      prompt: "Task",
      model: "model",
    },
  ]);
  expect(await f.run(f.store.get("account", "job"))).toMatchObject({
    start: null,
    ref: "trunk",
    base: "initial",
    digest: expect.any(String),
  });
});
test("publishes the retained target once before delivering a terminal result", async () => {
  const f = await fixture();
  await f.io.start(f.start, f.caller);
  f.complete();
  await f.run(f.poll);
  await f.run(f.poll);
  expect(f.published).toEqual([
    {
      agentId: "bot",
      jobId: "job",
      summary: "Done",
      target: { repository: "org/repo", base: "initial", baseRef: "trunk" },
      result: {
        kind: "patch",
        base: "initial",
        patch: "cGF0Y2g=",
        sha256: "digest",
      },
    },
  ]);
  expect([...f.received.values()]).toEqual([
    "Done\nPatch retained for review: Unsigned",
  ]);
  expect(await f.run(f.api.list("bot"))).toMatchObject([
    { status: "completed", patch: { text: "patch" } },
  ]);
  expect(
    JSON.stringify(await f.run(f.api.history("bot", "job", {}))),
  ).not.toContain("private");
});
test("rejects another bot's job name", async () => {
  const f = await fixture();
  await f.io.start(f.start, f.caller);
  await expect(f.run(f.api.cancel("other", "job"))).rejects.toThrow(
    "Unknown Station job",
  );
  expect(await f.run(f.api.list("other"))).toEqual([]);
});
test("forwards owner answers as text without inventing choice indexes", async () => {
  const f = await fixture();
  await f.io.start(f.start, f.caller);
  await f.run(
    f.api.answer("bot", { name: "job", questionId: "q", text: "Neither" }),
  );
  expect(f.answers).toEqual([{ question_id: "q", text: "Neither" }]);
});
test("polling never retries a failed start or presents it as queued", async () => {
  const f = await fixture();
  f.offline(true);
  await expect(f.io.start(f.start, f.caller)).rejects.toThrow("offline");
  f.offline(false);
  await f.run(f.poll);
  await f.run(f.poll);
  expect(f.attempts).toHaveLength(1);
  expect(await f.run(f.api.list("bot"))).toMatchObject([{ status: "failed" }]);
  expect((await f.run(f.store.get("account", "job")))?.start).toMatchObject({
    bundle: "bundle",
    prompt: "Task",
  });
  await f.io.start(f.start, f.caller);
  expect(f.attempts).toHaveLength(2);
});
test("a changed start is rejected instead of becoming another retry", async () => {
  const f = await fixture();
  f.offline(true);
  await expect(f.io.start(f.start, f.caller)).rejects.toThrow("offline");
  f.offline(false);
  await expect(
    f.io.start({ ...f.start, prompt: "Changed" }, f.caller),
  ).rejects.toThrow("Station start changed");
  expect(f.attempts).toHaveLength(1);
});
test("replaying an accepted start returns the existing job without restarting it", async () => {
  const f = await fixture();
  const first = await f.io.start(f.start, f.caller);
  expect(await f.io.start(f.start, f.caller)).toEqual(first);
  expect(f.attempts).toHaveLength(1);
  const row = await f.run(f.store.get("account", "job"));
  expect(row?.start).toBeNull();
  expect(JSON.stringify(row)).not.toContain("bundle");
});
test("reporter answers retain the exact selection payload", async () => {
  const f = await fixture();
  await f.io.start(
    { ...f.start, reporter: { agentId: "reporter", executionId: "execution" } },
    f.caller,
  );
  const input = {
    action: "answer" as const,
    id: "job",
    question_id: "q",
    selected: [1, 2],
  };
  await expect(f.io.answer(input, f.caller)).rejects.toThrow(
    "Unknown reporter job",
  );
  expect(f.answers).toEqual([]);
  await f.io.answer(input, { ...f.caller, agentId: "reporter" });
  expect(f.answers).toEqual([{ question_id: "q", selected: [1, 2] }]);
});
test("API cancellation and tool stop both retain the authoritative stopped card", async () => {
  const f = await fixture();
  await f.io.start(f.start, f.caller);
  await f.run(f.api.cancel("bot", "job"));
  expect(await f.run(f.api.list("bot"))).toMatchObject([
    { status: "cancelled" },
  ]);
  expect(await f.io.stop("job", f.caller)).toEqual({
    id: "job",
    status: "stopped",
  });
});
test("polling scrubs stored results at the retention boundary while keeping receipts and mappings", async () => {
  const f = await fixture();
  await f.io.start(f.start, f.caller);
  const finished = Date.now();
  f.complete(finished);
  await f.run(f.poll);
  const clock = await f.run(Clock.Clock);
  const pollAt = (time: number) =>
    f.run(
      f.poll.pipe(
        Effect.provideService(
          Clock.Clock,
          Object.create(clock, {
            currentTimeMillis: { value: Effect.succeed(time) },
          }),
        ),
      ),
    );
  await pollAt(finished + STATION_RETENTION_MS - 1);
  expect((await f.run(f.store.get("account", "job")))?.card?.result?.kind).toBe(
    "patch",
  );
  await pollAt(finished + STATION_RETENTION_MS);
  expect(await f.run(f.store.get("account", "job"))).toMatchObject({
    start: null,
    base: "initial",
    ref: "trunk",
    digest: expect.any(String),
    card: { result: null, status: "completed" },
  });
  const deliveries = await f.run(f.store.history("account", "job"));
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]).toMatchObject({
    job: { result: null },
    receipt: expect.any(String),
  });
  expect(f.published).toHaveLength(1);
});
test("an expired result fetched from Station is not persisted or published again", async () => {
  const f = await fixture();
  await f.io.start(f.start, f.caller);
  f.complete(Date.now() - STATION_RETENTION_MS);
  await f.run(f.poll);
  expect((await f.run(f.store.get("account", "job")))?.card?.result).toBeNull();
  expect(
    (await f.run(f.store.history("account", "job")))[0]?.job.result,
  ).toBeNull();
  expect(f.published).toEqual([]);
});
