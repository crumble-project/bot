import { expect, spyOn, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { Harness, LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { legacyJobs, legacyJobsDoc } from "../../test/fixtures/legacy-jobs";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { until } from "../../test/support/until";
import { AgentRuntime } from "./runtime";

const bot: Agent = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Builder",
  avatar: defaultAvatarDefinition("builder"),
  description: "",
  instructions: "You are Builder",
  memory: "",
  provider: "faux" as any,
  model: "test-model",
  tools: [],
  mcpServers: [],
  delegates: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const REPAIR = "Repair the login form.";
const TESTS = "Also add tests.";
const BOOK = "Open the booking page.";
const JOB_INPUTS = [REPAIR, TESTS, BOOK];

const call = (kind: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(kind, args)], { stopReason: "toolUse" });

async function setup() {
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const jobRequests: Array<string> = [];
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "test-model" }],
    tokensPerSecond: 200,
  });

  const route: FauxResponseStep = (context) => {
    const last = context.messages.findLast(
      (message) => message.role !== "system",
    );
    const text =
      typeof last?.content === "string"
        ? last.content
        : JSON.stringify(last?.content ?? "");

    if (last?.role === "toolResult") {
      return fauxAssistantMessage([fauxText("Job is on it.")]);
    }

    if (JOB_INPUTS.some((input) => text.includes(input))) {
      jobRequests.push(text);

      return fauxAssistantMessage([fauxText("x".repeat(40_000))]);
    }

    if (text.includes("start a job")) {
      return call("coding", {
        action: "start",
        name: "fix-login",
        message: REPAIR,
      });
    }

    if (text.includes("add tests")) {
      return call("coding", {
        action: "send",
        name: "fix-login",
        message: TESTS,
        followUp: true,
      });
    }

    if (text.includes("book a table")) {
      return call("desktop", {
        action: "start",
        name: "book",
        message: BOOK,
      });
    }

    return fauxAssistantMessage([fauxText("ok")]);
  };

  faux.setResponses(Array.from({ length: 50 }, () => route));
  const models = createModels();
  models.setProvider(faux.provider);

  const open = (legacy: boolean) =>
    new AgentRuntime(
      dir,
      runtimeCallbacks({
        models,
        extensions: () =>
          legacy ? [legacyJobs("coding"), legacyJobs("desktop")] : [],
      }),
    );

  return { open, jobRequests };
}

const jobConversations = async (harness: Harness) => {
  const ids: Array<ConversationId> = [];

  for (const kind of ["coding", "desktop"] as const) {
    const state = await harness.snapshot(
      legacyJobsDoc(kind),
      BACKGROUND_CONTEXT,
    );
    ids.push(
      ...Object.values(state?.jobs ?? {}).map((job) => job.conversationId),
    );
  }

  return ids;
};

const working = async (harness: Harness, id: ConversationId) =>
  (await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.run !== undefined;

const entriesOf = async (harness: Harness, id: ConversationId) => {
  const job = await harness.conversation(id, BACKGROUND_CONTEXT);
  const page = await job?.entries({}, 100, undefined, BACKGROUND_CONTEXT);

  return [...(page?.items ?? [])];
};

const records = async (harness: Harness, ids: ReadonlyArray<number>) =>
  Promise.all(
    ids.map((id) => harness.getTask(id as never, BACKGROUND_CONTEXT)),
  );

// Leaves a store whose coding and desktop jobs were cut off mid-run, with one follow-up still queued.
async function seedStore(change?: (harness: Harness) => Promise<void>) {
  const { open, jobRequests } = await setup();
  const first = open(true);
  const chat = await first.openChat(bot);

  for (const [text, id] of [
    ["Please start a job", "r1"],
    ["Please book a table", "r2"],
    ["Please add tests", "r3"],
  ]) {
    await first.wait(await first.submit(bot, chat, text!, id!), bot);
  }
  const before = await first.documents(bot);
  const jobs = await jobConversations(before);

  expect(jobs).toHaveLength(2);
  await until(async () =>
    (await before.inspect(BACKGROUND_CONTEXT)).submissions.some(
      (submission) => submission.status === "queued",
    ),
  );
  await until(async () =>
    (await Promise.all(jobs.map((id) => working(before, id)))).every(Boolean),
  );
  const inspected = await before.inspect(BACKGROUND_CONTEXT);
  const legacyTasks = inspected.tasks
    .map(({ record }) => record)
    .filter(
      (record) =>
        record.kind.startsWith("crumble.") ||
        jobs.includes(record.conversationId),
    );
  const queued = inspected.submissions.filter(
    (submission) => submission.status === "queued",
  );

  expect(legacyTasks.map((record) => record.kind)).toEqual(
    expect.arrayContaining(["crumble.coding-job-reporter", "pi.generation"]),
  );
  expect(queued.map((submission) => submission.conversationId)).toEqual([
    jobs[0]!,
  ]);
  const entriesBefore = await Promise.all(
    jobs.map((id) => entriesOf(before, id)),
  );
  await change?.(before);
  const requestsBefore = jobRequests.length;
  await first.close();

  return {
    open,
    jobRequests,
    chat,
    jobs,
    legacyTasks,
    queued,
    entriesBefore,
    requestsBefore,
  };
}

const stopped = async (harness: Harness, ids: ReadonlyArray<number>) => {
  await until(async () =>
    (await records(harness, ids)).every(
      (record) => record?.state.status === "terminal",
    ),
  );

  return (await records(harness, ids)).map((record) =>
    record?.state.status === "terminal" ? record.state.outcome.status : "live",
  );
};

// Wraps every harness the runtime opens, so a test can fail its calls and see it closed.
function watchHarnesses(wrap: (harness: Harness) => void) {
  const open = Harness.open;
  const opened: Array<{ closed: boolean }> = [];
  const spy = spyOn(Harness, "open").mockImplementation(async (...args) => {
    const harness = await open(...args);
    const seen = { closed: false };
    const close = harness.close.bind(harness);
    harness.close = (context) => {
      seen.closed = true;
      return close(context);
    };
    opened.push(seen);
    wrap(harness);

    return harness;
  });

  return { opened, restore: () => spy.mockRestore() };
}

test("a store with jobs cut off mid-run opens without restarting them and keeps their history", async () => {
  const {
    open,
    jobRequests,
    chat,
    jobs,
    legacyTasks,
    queued,
    entriesBefore,
    requestsBefore,
  } = await seedStore();

  const second = open(false);
  const reopened = await second.documents(bot);
  const reply = await second.wait(
    await second.submit(bot, chat, "Hello again", "r4"),
    bot,
  );

  expect(reply.status).toBe("done");
  await Bun.sleep(200);
  expect(jobRequests).toHaveLength(requestsBefore);
  const ids = legacyTasks.map((record) => Number(record.id));
  expect(await stopped(reopened, ids)).toEqual(
    ids.map(() => expect.stringMatching(/^(aborted|orphaned)$/)),
  );
  await expect(
    (await reopened.submission(queued[0]!.id, BACKGROUND_CONTEXT))!.status(
      BACKGROUND_CONTEXT,
    ),
  ).resolves.toMatchObject({ status: "unanswered", reason: "aborted" });

  const history = (await second.history(bot)).messages;
  expect(history.map((message) => message.content)).toContain("ok");
  expect(
    history.filter((message) => message.toolName === "coding").length,
  ).toBeGreaterThan(0);
  for (const [index, id] of jobs.entries()) {
    expect(await entriesOf(reopened, id)).toEqual(
      expect.arrayContaining(entriesBefore[index] ?? []),
    );
  }
  const settled = await reopened.inspect(BACKGROUND_CONTEXT);
  const settledTasks = await records(reopened, ids);
  await second.close();

  const third = open(false);
  const again = await third.documents(bot);

  expect(await records(again, ids)).toEqual(settledTasks);
  expect((await again.inspect(BACKGROUND_CONTEXT)).submissions).toEqual(
    settled.submissions,
  );
  expect(jobRequests).toHaveLength(requestsBefore);
  await third.close();
}, 30_000);

test("a bot whose old jobs cannot be stopped stays closed and opens on retry without restarting them", async () => {
  const { open, jobRequests, legacyTasks, requestsBefore } = await seedStore();
  let failures = 1;
  const watch = watchHarnesses((harness) => {
    const abortTask = harness.abortTask.bind(harness);
    harness.abortTask = (id, context) =>
      failures-- > 0
        ? Promise.reject(new Error("disk is busy"))
        : abortTask(id, context);
  });
  const second = open(false);

  try {
    await expect(second.documents(bot)).rejects.toMatchObject({
      _tag: "Unavailable",
      message: expect.stringContaining("disk is busy"),
    });
    expect(watch.opened).toEqual([{ closed: true }]);
    await Bun.sleep(200);
    expect(jobRequests).toHaveLength(requestsBefore);

    const reopened = await second.documents(bot);
    const ids = legacyTasks.map((record) => Number(record.id));

    expect(watch.opened).toEqual([{ closed: true }, { closed: false }]);
    expect(await stopped(reopened, ids)).toEqual(
      ids.map(() => expect.stringMatching(/^(aborted|orphaned)$/)),
    );
    await Bun.sleep(200);
    expect(jobRequests).toHaveLength(requestsBefore);
  } finally {
    watch.restore();
    await second.close();
  }
}, 30_000);

test("a bot whose old job list is unreadable stays closed instead of restarting its jobs", async () => {
  const { open, jobRequests, requestsBefore } = await seedStore((harness) =>
    harness.commit(async (tx) => {
      const state = await tx.doc(legacyJobsDoc("coding"));
      (state.jobs as Record<string, unknown>)["lost"] = { name: "lost" };
    }, BACKGROUND_CONTEXT),
  );
  const watch = watchHarnesses(() => {});
  const second = open(false);

  try {
    await expect(second.documents(bot)).rejects.toMatchObject({
      _tag: "Unavailable",
      message: expect.stringContaining('the coding job "lost"'),
    });
    expect(watch.opened).toEqual([{ closed: true }]);
    await Bun.sleep(200);
    expect(jobRequests).toHaveLength(requestsBefore);
  } finally {
    watch.restore();
    await second.close();
  }
}, 30_000);
