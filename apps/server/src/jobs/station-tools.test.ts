import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { MAX_MESSAGE_CHARS } from "../shared/limits";
import { stationJobId, stationTools } from "./station-tools";
import type { StationToolIO, StationReporter } from "./station-tools";

const start = {
  action: "start",
  owner: "crumble-project",
  repo: "bot",
  prompt: "Fix the parser",
};
const chatModel = { provider: "soma", model: "chatgpt/gpt-6.1-sol" };

function setup(model = chatModel) {
  const saved = new Map<string, Parameters<StationToolIO["start"]>[0]>();
  const answers = new Map<string, Array<number> | string>();
  const stopped = new Set<string>();
  const receipts = new Map<string, StationReporter>();
  const io: StationToolIO = {
    reporter: async (api) => receipts.get(String(api.conversationId)),
    start: async (input) => {
      saved.set(input.id, saved.get(input.id) ?? input);
      return { id: input.id, status: "running" };
    },
    status: async (id) => ({
      id,
      status: stopped.has(id) ? "stopped" : "running",
    }),
    stop: async (id) => {
      stopped.add(id);
      return { id, status: "stopped" };
    },
    answer: async (input, caller) => {
      if (saved.get(input.id)?.reporter?.agentId !== caller.agentId) {
        throw new Error("Not the reporter");
      }
      answers.set(input.question_id, input.text ?? [...input.selected!]);
      return {
        question_id: input.question_id,
        selected: answers.get(input.question_id)!,
      };
    },
  };
  const models = createModels();
  models.setProvider(
    fauxProvider({ provider: "soma", models: [{ id: chatModel.model }] })
      .provider,
  );
  const api = (taskId: string, conversationId: string) =>
    ({
      taskId,
      conversationId,
      models,
    }) as unknown as ToolExecutionApi;
  function tool(agentId: string) {
    return stationTools(agentId, io, model).tools![0]!;
  }
  async function run(
    args: unknown,
    agentId = "worker",
    taskId = "12",
    conversationId = "7",
  ) {
    const result = await tool(agentId).execute(
      args as never,
      api(taskId, conversationId),
      BACKGROUND_CONTEXT,
    );
    const item = result.output?.[0];
    if (!item || item.type !== "text") throw new Error("No text result");
    return JSON.parse(item.text);
  }
  return { saved, answers, receipts, run, models, api, tool, io };
}

test("Pi dispatches a registered coding job and returns its receipt to the model", async () => {
  const f = setup();
  const faux = fauxProvider({
    provider: "soma",
    models: [{ id: chatModel.model }],
  });
  let received = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("coding_job", start), {
      stopReason: "toolUse",
    }),
    (context) => {
      received = JSON.stringify(context.messages);
      return fauxAssistantMessage("started");
    },
  ]);
  f.models.setProvider(faux.provider);
  const extension = stationTools("worker", f.io, chatModel);
  const schema = extension.tools![0]!.parameters as unknown as {
    oneOf: Array<{
      properties: { action: { const: string }; model?: unknown };
      required: string[];
    }>;
  };
  const startSchema = schema.oneOf.find(
    (branch) => branch.properties.action.const === "start",
  )!;
  expect(startSchema.required).not.toContain("ref");
  expect(startSchema.required).not.toContain("model");
  expect(startSchema.properties).not.toHaveProperty("model");
  const registry = createRegistry();
  registry.install(extension);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: f.models, registry },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    await root.configure(
      {
        model: { provider: "soma", modelId: chatModel.model },
        tools: extension.tools!,
      },
      BACKGROUND_CONTEXT,
    );
    const submission = await root.submit(
      { type: "input", content: "Start the coding job" },
      BACKGROUND_CONTEXT,
    );
    harness.resume();
    expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
    const job = [...f.saved.values()][0];
    expect(job?.prompt).toBe(start.prompt);
    expect(job?.ref).toBeUndefined();
    expect(received).toContain(job!.id);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("replayed starts retain their job identity across extension recreation", async () => {
  const f = setup();
  const first = await f.run(start);
  const second = await f.run(start);
  expect(first).toEqual({
    id: stationJobId("worker", "12"),
    status: "running",
  });
  expect(second).toEqual(first);
  expect([...f.saved.keys()]).toEqual([first.id]);
});

test("different bots and Pi tasks cannot share a job identity", async () => {
  const f = setup();
  const ids = await Promise.all([
    f.run(start),
    f.run(start, "other"),
    f.run(start, "worker", "13"),
  ]);
  expect(new Set(ids.map((result) => result.id)).size).toBe(3);
  expect(stationJobId("a:b", "c")).not.toBe(stationJobId("a", "b:c"));
});

test("starts carry the reporter from trusted conversation receipts", async () => {
  const f = setup();
  f.receipts.set("7", { agentId: "reporter", executionId: "delegation-1" });
  const result = await f.run(start);
  expect(f.saved.get(result.id)).toMatchObject({
    owner: "crumble-project",
    repo: "bot",
    prompt: "Fix the parser",
    reporter: { agentId: "reporter", executionId: "delegation-1" },
  });
});

test("an explicitly requested branch reaches dispatch unchanged", async () => {
  const f = setup();
  const result = await f.run({ ...start, ref: "release/v1" });
  expect(f.saved.get(result.id)?.ref).toBe("release/v1");
});

test("owner chat starts do not invent a reporter", async () => {
  const f = setup();
  const result = await f.run(start);
  expect(f.saved.get(result.id)?.reporter).toBeUndefined();
});

test.each(["sonnet", "claude-sonnet-4-6", "soma/anthropic/claude-sonnet-4-6"])(
  "rejects undiscovered or aliased model %s",
  async (model) => {
    const f = setup({ provider: "soma", model });
    await expect(f.run(start)).rejects.toThrow("choose a Soma chat model");
    expect([...f.saved.values()]).toEqual([]);
  },
);

test("a matching model ID advertised only by another provider cannot authorize a Station start", async () => {
  const f = setup();
  f.models.setProvider(fauxProvider({ provider: "soma", models: [] }).provider);
  f.models.setProvider(
    fauxProvider({ provider: "openai", models: [{ id: chatModel.model }] })
      .provider,
  );
  await expect(f.run(start)).rejects.toThrow("choose a Soma chat model");
});

test.each([
  { ...start, owner: undefined },
  { ...start, repo: "" },
  { ...start, repo: "../private" },
  { ...start, prompt: " " },
  { ...start, prompt: "x".repeat(MAX_MESSAGE_CHARS + 1) },
  { ...start, reporter: { agentId: "forged" } },
  { ...start, model: chatModel.model },
])("rejects invalid starts without submitting backend work", async (args) => {
  const f = setup();
  await expect(f.run(args)).rejects.toThrow();
  expect([...f.saved.values()]).toEqual([]);
});

test("accepts a prompt at the bounded task limit", async () => {
  const f = setup();
  const result = await f.run({
    ...start,
    prompt: "x".repeat(MAX_MESSAGE_CHARS),
  });
  expect(f.saved.get(result.id)?.prompt).toHaveLength(MAX_MESSAGE_CHARS);
});

test("stop reaches the backend and status reflects the stopped job", async () => {
  const f = setup();
  const { id } = await f.run(start);
  expect(await f.run({ action: "stop", id })).toEqual({
    id,
    status: "stopped",
  });
  expect(await f.run({ action: "status", id })).toEqual({
    id,
    status: "stopped",
  });
});

test("reporter answers carry text for the exact question", async () => {
  const f = setup();
  f.receipts.set("7", { agentId: "reporter", executionId: "delegation-1" });
  const { id } = await f.run(start);
  expect(
    await f.run(
      {
        action: "answer",
        id,
        question_id: "q-2",
        text: "Use the first and third options",
      },
      "reporter",
    ),
  ).toEqual({
    question_id: "q-2",
    selected: "Use the first and third options",
  });
  expect(f.answers.get("q-2")).toBe("Use the first and third options");
});

test("answer authorization uses the caller bot rather than model-supplied identity", async () => {
  const f = setup();
  f.receipts.set("7", { agentId: "reporter", executionId: "delegation-1" });
  const { id } = await f.run(start);
  await expect(
    f.run(
      { action: "answer", id, question_id: "q", text: "Use the first option" },
      "stranger",
    ),
  ).rejects.toThrow("Not the reporter");
  expect([...f.answers.values()]).toEqual([]);
});

test.each([
  {},
  { text: " " },
  { selected: [0] },
  { text: "First", selected: [0] },
])(
  "rejects reporter answers without exclusive nonblank text %j",
  async (answer) => {
    const f = setup();
    await expect(
      f.run({ action: "answer", id: "job", question_id: "q", ...answer }),
    ).rejects.toThrow();
    expect([...f.answers.values()]).toEqual([]);
  },
);

test("a cancelled invocation cannot start backend work", async () => {
  const f = setup();
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await expect(
    f.tool("worker").execute(start as never, f.api("12", "7"), {
      ...BACKGROUND_CONTEXT,
      abortSignal: controller.signal,
    }),
  ).rejects.toThrow("cancelled");
  expect([...f.saved.values()]).toEqual([]);
});
