import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Store } from "../../test/support/store";
import { standaloneBots } from "./bots-test-support";
import type { AgentRuntimeService } from "./runtime";
import type { StationJob, StationJobApi } from "../jobs/station-api";
import { Conflict } from "../shared/errors";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

function fixture(connected = true) {
  const dir = mkdtempSync(join(tmpdir(), "station-api-"));
  const store = new Store(dir);
  const agent = store.createAgent({
    name: "Builder",
    description: "",
    instructions: "",
    provider: "openai",
    model: "gpt-4.1",
    enabled: true,
    tools: [],
    mcpServers: [],
    delegates: [],
  });
  const job: StationJob = {
    name: "build",
    conversationId: "station:build",
    status: "question",
    question: {
      id: "q1",
      text: "Which?",
      askedAt: 1,
      options: ["First", "Second"],
    },
  };
  const station: StationJobApi = {
    list: () => Effect.succeed([{ ...job }]),
    history: (_id, _name, options) =>
      Effect.succeed({
        messages: [
          {
            id: "private",
            entryId: "private",
            role: "assistant",
            content: "private transcript",
            replyReferences: [],
          },
        ],
        items: options.before
          ? []
          : [{ kind: "reply", id: "event:1", text: "Projected update" }],
        hasMore: !options.before,
        oldestEntryId: options.before ? null : "event:1",
      }),
    answer: (_id, answer) =>
      Effect.gen(function* () {
        if (answer.questionId !== job.question?.id)
          return yield* new Conflict({ message: "Question changed" });
        job.question = undefined;
        job.status = "working";
      }),
    cancel: () =>
      Effect.sync(() => {
        job.status = "cancelled";
        job.question = undefined;
      }),
  };
  const bots = standaloneBots(
    store,
    { close: async () => {} } as AgentRuntimeService,
    connected ? station : undefined,
  );
  cleanups.push(async () => {
    await bots.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { bots, agent };
}

test("lists retained coding jobs but leaves desktop unavailable", async () => {
  const { bots, agent } = fixture();
  expect(await bots.jobs(agent.id, "coding")).toMatchObject([
    { name: "build", status: "question" },
  ]);
  expect(await bots.jobs(agent.id, "desktop")).toEqual([]);
});

test("returns projected history without the Station transcript", async () => {
  const { bots, agent } = fixture();
  const page = await bots.jobHistory(agent.id, "coding", "build", {});
  expect(page).toEqual({
    messages: [],
    items: [{ kind: "reply", id: "event:1", text: "Projected update" }],
    hasMore: true,
    oldestEntryId: "event:1",
  });
  expect(
    (await bots.jobHistory(agent.id, "coding", "build", { before: "event:1" }))
      .items,
  ).toEqual([]);
});

test("answers the current question and resumes the job", async () => {
  const { bots, agent } = fixture();
  await bots.answerJob(agent.id, "coding", {
    name: "build",
    questionId: "q1",
    text: "First",
  });
  expect(await bots.jobs(agent.id, "coding")).toMatchObject([
    { status: "working", question: undefined },
  ]);
});

test("rejects stale answers without changing the waiting job", async () => {
  const { bots, agent } = fixture();
  await expect(
    bots.answerJob(agent.id, "coding", {
      name: "build",
      questionId: "old",
      text: "First",
    }),
  ).rejects.toThrow("Question changed");
  expect(await bots.jobs(agent.id, "coding")).toMatchObject([
    { status: "question", question: { id: "q1" } },
  ]);
});

test("Stop retains the cancelled job", async () => {
  const { bots, agent } = fixture();
  await bots.cancelJob(agent.id, "build");
  expect(await bots.jobs(agent.id, "coding")).toMatchObject([
    { name: "build", status: "cancelled" },
  ]);
});

test("rejects unknown bots before accessing retained jobs", async () => {
  const { bots } = fixture();
  await expect(bots.jobs("missing", "coding")).rejects.toThrow(
    "Agent not found",
  );
  await expect(bots.cancelJob("missing", "build")).rejects.toThrow(
    "Agent not found",
  );
});

test("unconfigured Station does not accept answers or Stop", async () => {
  const { bots, agent } = fixture(false);
  expect(await bots.jobs(agent.id, "coding")).toEqual([]);
  await expect(bots.cancelJob(agent.id, "build")).rejects.toThrow(
    "unavailable",
  );
  await expect(
    bots.answerJob(agent.id, "coding", {
      name: "build",
      questionId: "q1",
      text: "First",
    }),
  ).rejects.toThrow("unavailable");
});
