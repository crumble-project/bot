import { afterEach, expect, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { createModels } from "@earendil-works/pi-ai";
import type { Context, Message } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { JOB_FAILURE_EVENT } from "../contract/tools";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { jobCardName } from "../transcript/tool-results";
import type { JobAsked } from "./job-types";
import { WORKSPACE_NOTES_FILE } from "./workspace-notes";
import { codingPlugin } from "./coding";
import { jobExtensions } from "../plugins/plugins";
import { inertCredentials } from "../../test/support/job-wiring";
import type { Agent } from "../contract/agents";
import { testAPI } from "../../test/support/api";
import { codingJobsResponse, historyResponse } from "../contract/api-responses";
import type { RuntimeCallbacks } from "../bots/runtime";
import { AxonAgentRuntime } from "../axon/axon-agent-runtime";
import { standaloneScheduler } from "../automations/scheduler-test-support";
import { standaloneBots } from "../bots/bots-test-support";
import { Store } from "../../test/support/store";
import { Library } from "../files/library";
import type { AvailableSkill } from "../skills/skill-library";
import type { BotSkills } from "../skills/skills";
import type { Workspaces } from "../workspaces/workspace";
import { DesktopNotConfigured } from "../workspaces/workspace-errors";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { until } from "../../test/support/until";
import {
  axonTest as test,
  canRunAxon,
  contentText,
} from "../../test/support/axon-runtime";
import { resolveRealAxonBin } from "../../test/support/axon-bin";

setDefaultTimeout(30_000);

const axonBin = canRunAxon ? resolveRealAxonBin().axonBin : "";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

class ReadCountingEnv extends NodeExecutionEnv {
  constructor(
    cwd: string,
    private readonly onRead: () => void,
  ) {
    super({ cwd });
  }

  override openBinaryReader(
    ...args: Parameters<NodeExecutionEnv["openBinaryReader"]>
  ) {
    this.onRead();

    return super.openBinaryReader(...args);
  }
}

class DirectoryWorkspaces implements Workspaces {
  readonly synced: string[] = [];
  reads = 0;
  envs = 0;
  readonly desktop = false;
  machine = true;

  constructor(readonly dir: string) {}

  running(_agentId: string) {
    return this.machine;
  }

  env(_agentId: string): ExecutionEnv {
    this.envs++;

    return new ReadCountingEnv(this.dir, () => this.reads++);
  }

  sync(agentId: string) {
    return Effect.sync(() => void this.synced.push(agentId));
  }

  restart(_agentId: string) {
    return Effect.void;
  }

  remove(_agentId: string) {
    return Effect.void;
  }

  openDesktop(_agentId: string) {
    return Effect.fail(
      new DesktopNotConfigured({ message: "No bot desktop in this test" }),
    );
  }

  startDesktop(_agentId: string) {
    return Effect.void;
  }

  desktopRunning(_agentId: string) {
    return false;
  }

  outdated() {
    return [];
  }

  keepAwake(_agentId: string) {
    return () => {};
  }
}

const messageText = (message: Message) =>
  contentText(message.content).replace(/^\[message [^\]]*\]\n/, "");

const toolsOf = (context: Context) =>
  context.messages.flatMap((message) =>
    message.role === "system"
      ? (message.toolsAdded ?? []).map((tool) => tool.name)
      : [],
  );

const systemOf = (context: Context) =>
  context.messages
    .filter((message) => message.role === "system")
    .map((message) => contentText(message.content))
    .join("\n");

const call = (name: string, args: Record<string, string>) =>
  fauxAssistantMessage(fauxToolCall(name, args), {
    stopReason: "toolUse",
  });

function jobReply(last: Message) {
  if (last.role === "user")
    return call("bash", { command: "echo hello > hello.txt" });

  if (last.role === "toolResult" && last.toolName === "bash")
    return call("write", { path: "notes.txt", content: "notes" });

  return fauxAssistantMessage([fauxText("Wrote hello.txt and notes.txt.")]);
}

function botReply(last: Message, text: string) {
  if (text.startsWith("[coding job"))
    return fauxAssistantMessage([fauxText("The job is finished.")]);

  if (text === "Check it" || text === "Stop it")
    return call("coding", {
      action: text === "Check it" ? "status" : "stop",
      name: "builder",
    });

  if (last.role === "toolResult")
    return fauxAssistantMessage([fauxText("Started.")]);

  return call("coding", {
    action: "start",
    name: "builder",
    message: "Create the files.",
  });
}

type Role = "bot" | "job";

function script(
  options: {
    offered?: Map<Role, string[]>;
    systems?: Map<Role, string>;
    beforeJob?: (signal: AbortSignal | undefined) => Promise<void>;
  } = {},
): FauxResponseFactory {
  return async (context, streamOptions) => {
    const tools = toolsOf(context);
    const job = tools.includes("ask_owner");
    options.offered?.set(job ? "job" : "bot", tools);
    options.systems?.set(job ? "job" : "bot", systemOf(context));

    const last = context.messages.findLast(
      (message) => message.role !== "system",
    )!;

    if (job) {
      await options.beforeJob?.(streamOptions?.signal);

      return jobReply(last);
    }

    return botReply(last, messageText(last));
  };
}

function setup(
  dir: string,
  tools: string[] = ["coding"],
  instructions = "",
  memory = "",
) {
  const store = new Store(dir);
  cleanups.push(() => store.close());

  const agent = store.createAgent(
    {
      name: "Builder",
      description: "",
      instructions,
      memory,
      provider: "faux",
      model: "chat",
      enabled: true,
      tools,
      mcpServers: [],
      delegates: [],
    },
    "00000000-0000-4000-8000-000000000401",
  );

  return { store, agent };
}

function open(
  dir: string,
  workspaces: DirectoryWorkspaces,
  steps: FauxResponseFactory,
  agent: Agent,
  callbacks: Partial<
    Pick<RuntimeCallbacks, "readMemory" | "skillLibrary" | "library">
  > = {},
) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
  faux.setResponses(Array.from({ length: 40 }, () => steps));
  const models = createModels();
  models.setProvider(faux.provider);

  const coding = agent.tools.includes("coding");
  const kinds = codingPlugin(workspaces, inertCredentials).jobKinds ?? [];

  const runtime = new AxonAgentRuntime(
    dir,
    runtimeCallbacks({
      ...callbacks,
      models,
      extensions: (current) => jobExtensions(kinds, current).chat,
      jobExtensions: (current) => jobExtensions(kinds, current).job,
    }),
    {
      axonBin,
      cwd: coding ? workspaces.dir : dir,
      ...(coding && { guest: { axonBin, cwd: workspaces.dir } }),
      workspaces,
    },
  );

  return { runtime, agent };
}

const reports = async (runtime: AxonAgentRuntime, agent: Agent, chat: string) =>
  (await runtime.snapshot(agent, chat)).messages.filter(
    (message) => message.origin?.kind === "coding",
  );

test("a coding job works in the workspace and reports to the bot's chat once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(dir);
  const workspaces = new DirectoryWorkspaces(workspace);
  await Bun.write(join(workspace, ".keep"), "");
  const offered = new Map<Role, string[]>();
  const { runtime } = open(dir, workspaces, script({ offered }), agent);
  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);

  await until(async () =>
    (await runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === "The job is finished.",
    ),
  );

  const report = (await reports(runtime, agent, chat))[0]!;
  expect(report.content).toBe("Wrote hello.txt and notes.txt.");
  expect(report.origin?.name).toBe("builder");

  const contents = (await runtime.snapshot(agent, chat)).messages.map(
    (message) => message.content,
  );

  expect(contents).not.toContain("Create the files.");
  expect(
    contents.filter((content) =>
      content.includes("Wrote hello.txt and notes.txt."),
    ),
  ).toHaveLength(1);
  expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hello\n");
  expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("notes");

  expect(workspaces.synced).toEqual([agent.id, agent.id]);

  expect(offered.get("bot")).toContain("coding");
  expect(offered.get("job")).toContain("ask_owner");
  expect(offered.get("job")).not.toContain("coding");
});

test("starting a job gives the chat a card with the job's name, status, and conversation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(dir);
  await Bun.write(join(workspace, ".keep"), "");
  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script(),
    agent,
  );
  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);

  const started = (await runtime.snapshot(agent, chat)).messages.find(
    (message) => message.toolName === "coding",
  );

  expect(started?.toolDetails).toMatchObject({
    name: "builder",
    status: "working",
    conversationId: expect.stringContaining(`${agent.id}:`),
  });
});

test("starting a job ends the bot's turn without a reply of its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(dir);
  await Bun.write(join(workspace, ".keep"), "");
  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script(),
    agent,
  );
  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);

  const contents = (await runtime.snapshot(agent, chat)).messages.map(
    (message) => message.content,
  );

  expect(contents).not.toContain("Started.");
});

test("a coding job reads its bot's library", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coding-library-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { agent, store } = setup(dir);
  const library = store.run(Library);
  const uploaded = await Effect.runPromise(
    library.upload(
      { kind: "bot", agentId: agent.id },
      {
        name: "requirements.txt",
        mimeType: "text/plain",
        body: new Blob(["Use the library requirements."]).stream(),
      },
    ),
  );
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  let read = "";
  const steps: FauxResponseFactory = (context) => {
    const tools = context.messages.flatMap((message) =>
      message.role === "system"
        ? (message.toolsAdded ?? []).map((tool) => tool.name)
        : [],
    );
    const last = context.messages.findLast(
      (message) => message.role !== "system",
    )!;
    if (tools.includes("ask_owner")) {
      if (last.role === "user")
        return call("library", { action: "read", id: uploaded.file.id });
      read = messageText(last);
      return fauxAssistantMessage("Read the requirements.");
    }
    return botReply(last, messageText(last));
  };
  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    steps,
    agent,
    { library },
  );
  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);
  await runtime.submit(agent, chat, "Read the requirements", "library-job");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);
  expect(read).toContain("Use the library requirements.");
});

const releaseSkill: AvailableSkill = {
  id: "release",
  name: "Release",
  description: "Cut a release of the app",
  instructions: "Tag from main, never from a branch.",
  documents: [],
  scope: "own",
};

function learnedSkills(used: string[]): BotSkills["Service"] {
  const unsupported = () => Effect.die(new Error("read-only library"));

  return {
    available: () => Effect.succeed([releaseSkill]),
    used: (skill) => Effect.sync(() => void used.push(skill.name)),
    own: () => Effect.succeed([]),
    create: unsupported,
    update: unsupported,
    remove: unsupported,
    transaction: (effect) => effect,
  };
}

async function learnedJob(viewSkill: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(
    dir,
    ["coding"],
    "Write commit messages in English.",
    "- The owner deploys with Fly.io.\n- The team uses pnpm.",
  );
  await Bun.write(join(workspace, ".keep"), "");
  const offered = new Map<Role, string[]>();
  const systems = new Map<Role, string>();
  const used: string[] = [];
  const recorded = script({ offered, systems });

  const steps: FauxResponseFactory = async (context, ...rest) => {
    const reply = await recorded(context, ...rest);

    const job = toolsOf(context).includes("ask_owner");

    const last = context.messages.findLast(
      (message) => message.role !== "system",
    )!;

    if (viewSkill && job && last.role === "user")
      return call("skill", { action: "view", name: "Release" });

    return messageText(last) === "We release from the staging branch."
      ? fauxAssistantMessage([fauxText("Noted, staging it is.")])
      : reply;
  };

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    steps,
    agent,
    {
      skillLibrary: learnedSkills(used),
    },
  );

  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);

  await runtime.wait(
    await runtime.submit(
      agent,
      chat,
      "We release from the staging branch.",
      "req-0",
    ),
    agent,
  );
  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);

  return { runtime, agent, systems, offered, used };
}

test("a coding job starts with its bot's memory, skills, and latest chat, and nothing else of the chat", async () => {
  const { runtime, agent, systems, offered } = await learnedJob(false);
  const job = systems.get("job")!;

  expect(job).toContain("Write commit messages in English.");
  expect(job).toContain("Release: Cut a release of the app");
  expect(job).toContain("- The owner deploys with Fly.io.");
  expect(job).toContain("- The team uses pnpm.");

  expect(job).toContain(
    "Owner: We release from the staging branch.\n\nBot: Noted, staging it is.",
  );
  expect(job).toContain("Build it");
  expect(job).not.toContain("Create the files.");
  expect(job).not.toContain("builder");

  expect(offered.get("job")).not.toContain("skill_manage");
  expect(offered.get("job")).not.toContain("memory");
  expect(offered.get("job")).not.toContain("coding");

  const history = await runtime.jobHistory(agent, "coding", "builder");

  expect(history.messages.map((message) => message.content)).not.toContain(
    "We release from the staging branch.",
  );
});

test("a coding job can load its bot's skills, and the library records the use", async () => {
  const { offered, used } = await learnedJob(true);

  expect(used).toEqual(["Release"]);
  expect(offered.get("job")).toContain("skill");
});

test("only starting a job shows its card in the chat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(dir);
  await Bun.write(join(workspace, ".keep"), "");

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script(),
    agent,
  );

  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);

  const answered = async (count: number) =>
    (await runtime.snapshot(agent, chat)).messages.filter(
      (message) => message.content === "Started.",
    ).length === count;

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);
  await runtime.submit(agent, chat, "Check it", "req-2");
  await until(() => answered(1));
  await runtime.submit(agent, chat, "Stop it", "req-3");
  await until(() => answered(2));

  const { messages } = await runtime.snapshot(agent, chat);
  const results = messages.filter((message) => message.toolName === "coding");

  expect(results.map((message) => jobCardName("coding", message))).toEqual([
    "builder",
    undefined,
    undefined,
  ]);
});

test("a bot without the coding tool is offered none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { agent } = setup(dir, []);
  const offered = new Map<Role, string[]>();
  const workspaces = new DirectoryWorkspaces(join(dir, "workspace"));

  const { runtime } = open(
    dir,
    workspaces,
    (context, options, state, model) => {
      void script({ offered })(context, options, state, model);

      return fauxAssistantMessage([fauxText("Plain answer.")]);
    },
    agent,
  );

  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);
  await runtime.submit(agent, chat, "Build it", "req-1");

  await until(async () =>
    (await runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === "Plain answer.",
    ),
  );

  expect(offered.get("bot")).not.toContain("coding");
  expect(workspaces.envs).toBe(0);
  expect(existsSync(join(dir, "workspace"))).toBe(false);
});

function directScript(
  offered: string[][],
  systems: string[],
): FauxResponseFactory {
  return async (context) => {
    offered.push(toolsOf(context));
    systems.push(systemOf(context));

    const last = context.messages.findLast(
      (message) => message.role !== "system",
    )!;

    if (last.role === "toolResult")
      return fauxAssistantMessage([fauxText("Done.")]);

    return messageText(last).includes("Write")
      ? call("write", { path: "direct.txt", content: "direct" })
      : fauxAssistantMessage([fauxText("Hi.")]);
  };
}

async function directWork() {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { agent } = setup(dir);
  const workspaces = new DirectoryWorkspaces(workspace);
  const offered: string[][] = [];
  const systems: string[] = [];

  const { runtime } = open(
    dir,
    workspaces,
    directScript(offered, systems),
    agent,
  );

  cleanups.push(() => runtime.close());

  const say = async (conversation: string, text: string) =>
    runtime.wait(
      await runtime.submit(agent, conversation, text, `req-${text}`),
      agent,
    );

  return { runtime, agent, workspace, workspaces, offered, systems, say };
}

test("the bot works in its workspace itself, in its chat", async () => {
  const { runtime, agent, workspace, workspaces, offered, say } =
    await directWork();

  const chat = await runtime.openChat(agent);
  await say(chat, "Write it");

  expect(readFileSync(join(workspace, "direct.txt"), "utf8")).toBe("direct");
  expect(workspaces.synced).toEqual([agent.id]);
  expect(offered.at(-1)).toEqual(
    expect.arrayContaining(["read", "write", "edit", "bash", "coding"]),
  );
});

test("the chat's prompt never boots a stopped workspace, and shows its notes while it runs", async () => {
  const { runtime, agent, workspace, workspaces, systems, say } =
    await directWork();

  await Bun.write(join(workspace, WORKSPACE_NOTES_FILE), "pnpm is at ~/bin.\n");
  workspaces.machine = false;
  const chat = await runtime.openChat(agent);
  await say(chat, "Hello");

  expect(workspaces.reads).toBe(0);
  expect(systems.at(-1)).toContain(
    "Its notes are in /workspace/.crumble/notes.md: read them before you work there.\n</workspace>",
  );

  workspaces.machine = true;
  await say(chat, "Hello again");

  expect(workspaces.reads).toBeGreaterThan(0);
  expect(systems.at(-1)).toContain(
    "kept in /workspace/.crumble/notes.md. Use them instead of rediscovering, and fix a line that proves wrong.\npnpm is at ~/bin.\nWhen you learn",
  );
});

test("a job that fails shows the owner why, and tells the bot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(dir);
  await Bun.write(join(workspace, ".keep"), "");

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script({
      beforeJob: async () => {
        throw new Error("The model is down");
      },
    }),
    agent,
  );

  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () =>
    (await runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === "The job is finished.",
    ),
  );

  const [failure] = await reports(runtime, agent, chat);

  expect(failure?.role).toBe("event");
  expect(failure?.kind).toBe(JOB_FAILURE_EVENT);
  expect(failure?.origin?.name).toBe("builder");
  expect(failure?.content).toStartWith("coding job builder failed: ");
});

test("a restart while a job works does not report twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { agent } = setup(dir);
  const workspaces = new DirectoryWorkspaces(workspace);

  let working!: () => void;
  const started = new Promise<void>((resolve) => (working = resolve));

  const first = open(
    dir,
    workspaces,
    script({
      beforeJob: (signal) => {
        working();

        return new Promise<void>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    }),
    agent,
  );

  const chat = await first.runtime.openChat(agent);
  await first.runtime.submit(agent, chat, "Build it", "req-1");
  await started;
  await first.runtime.close();

  const second = open(dir, workspaces, script(), agent);
  cleanups.push(() => second.runtime.close());
  await second.runtime.openChat(agent);

  await until(async () =>
    (await second.runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === "The job is finished.",
    ),
  );

  expect(await reports(second.runtime, agent, chat)).toHaveLength(1);
  expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("notes");
});

const token = "t".repeat(40);

function serve(store: Store, runtime: AxonAgentRuntime) {
  const service = standaloneBots(store, runtime);

  const scheduler = standaloneScheduler(store.runtime, (a, p, r, s) =>
    service.dispatch(a, p, r, s),
  );

  const app = testAPI(service, token, { scheduler });

  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);

    headers.set("authorization", `Bearer ${token}`);

    return app.request(path, { ...init, headers });
  };
}

test("clients list a bot's coding jobs and page through a job's work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { store, agent } = setup(dir);

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script(),
    agent,
  );

  cleanups.push(() => runtime.close());
  const get = serve(store, runtime);
  const chat = await runtime.openChat(agent);

  expect(
    await (await get(`/v1/agents/${agent.id}/coding-jobs`)).json(),
  ).toEqual({ jobs: [] });

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);

  const started = (await runtime.snapshot(agent, chat)).messages.find(
    (message) => message.toolName === "coding",
  );

  const list = async () =>
    codingJobsResponse.parse(
      await (await get(`/v1/agents/${agent.id}/coding-jobs`)).json(),
    );

  await until(async () => (await list()).jobs[0]?.status === "idle");

  const { jobs } = await list();

  expect(jobs).toEqual([
    {
      name: "builder",
      conversationId: expect.any(String),
      status: "idle",
      model: { provider: "faux", model: "chat" },
      usage: { models: { "faux/chat": expect.any(Object) }, tools: {} },
    },
  ]);

  expect(started?.toolDetails).toMatchObject({
    conversationId: jobs[0]!.conversationId,
  });

  const history = async (query = "") =>
    historyResponse.parse(
      await (
        await get(`/v1/agents/${agent.id}/coding-jobs/builder/history${query}`)
      ).json(),
    );

  const all = await history();
  expect(all.hasMore).toBe(false);

  expect(all.messages[0]).toMatchObject({
    role: "user",
    content: "Create the files.",
  });

  expect(
    all.messages
      .filter((message) => message.role === "toolResult")
      .map((message) => message.toolName),
  ).toEqual(["bash", "write"]);

  expect(all.messages.at(-1)).toMatchObject({
    role: "assistant",
    content: "Wrote hello.txt and notes.txt.",
  });

  const newest = await history("?limit=2");
  expect(newest.hasMore).toBe(true);
  expect(newest.messages.at(-1)).toEqual(all.messages.at(-1)!);

  const older = await history(
    `?limit=100&before=${encodeURIComponent(newest.oldestEntryId!)}`,
  );

  expect([...older.messages, ...newest.messages]).toEqual(all.messages);

  const chatHistory = historyResponse.parse(
    await (await get(`/v1/agents/${agent.id}/chat/history`)).json(),
  );

  expect(
    chatHistory.messages.some(
      (message) => message.content === "Create the files.",
    ),
  ).toBe(false);

  expect(
    (await get(`/v1/agents/${agent.id}/coding-jobs/missing/history`)).status,
  ).toBe(404);

  expect((await get(`/v1/agents/nobody/coding-jobs`)).status).toBe(404);

  expect(
    (await get(`/v1/agents/nobody/coding-jobs/builder/history`)).status,
  ).toBe(404);
});

test("the coding job list reports each job's token usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { store, agent } = setup(dir);

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script(),
    agent,
  );

  cleanups.push(() => runtime.close());
  const get = serve(store, runtime);
  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () => (await reports(runtime, agent, chat)).length === 1);
  await until(
    async () =>
      codingJobsResponse.parse(
        await (await get(`/v1/agents/${agent.id}/coding-jobs`)).json(),
      ).jobs[0]?.status === "idle",
  );

  const { jobs } = codingJobsResponse.parse(
    await (await get(`/v1/agents/${agent.id}/coding-jobs`)).json(),
  );

  expect(jobs[0]?.usage).toEqual({
    models: { "faux/chat": expect.any(Object) },
    tools: {},
  });
});

test("a working coding job's history shows the steps it finished", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { store, agent } = setup(dir);
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script({ beforeJob: async () => void (++calls === 2 && (await held)) }),
    agent,
  );

  cleanups.push(() => runtime.close());
  const get = serve(store, runtime);
  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(() => calls === 2);

  const history = historyResponse.parse(
    await (
      await get(`/v1/agents/${agent.id}/coding-jobs/builder/history`)
    ).json(),
  );

  expect(history.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "toolResult",
  ]);

  release();
  await until(async () => (await reports(runtime, agent, chat)).length === 1);
});

function askingScript(): FauxResponseFactory {
  return async (context) => {
    const tools = context.messages.flatMap((message) =>
      message.role === "system"
        ? (message.toolsAdded ?? []).map((tool) => tool.name)
        : [],
    );

    const last = context.messages.findLast(
      (message) => message.role !== "system",
    )!;

    if (!tools.includes("ask_owner")) return botReply(last, messageText(last));

    if (last.role === "user" && messageText(last).includes("answered"))
      return fauxAssistantMessage([fauxText(`Used ${messageText(last)}`)]);

    return fauxAssistantMessage(
      fauxToolCall("ask_owner", {
        question: "Which color?",
        options: ["blue", "red"],
        multiple: true,
      }),
      { stopReason: "toolUse" },
    );
  };
}

test("a job's question waits through a restart, and the owner's answer resumes the job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { store, agent } = setup(dir);
  const workspaces = new DirectoryWorkspaces(workspace);

  const first = open(dir, workspaces, askingScript(), agent);
  const chat = await first.runtime.openChat(agent);
  await first.runtime.submit(agent, chat, "Build it", "req-1");

  await until(
    async () =>
      (await first.runtime.jobs(agent, "coding"))[0]?.question !== undefined,
  );

  const questionCards = async () =>
    (await first.runtime.snapshot(agent, chat)).messages.filter(
      (message) => message.kind === "job-question",
    );

  await until(async () => (await questionCards()).length === 1);
  const cards = await questionCards();

  expect(cards.map((card) => card.content)).toEqual(["Which color?"]);
  expect(await reports(first.runtime, agent, chat)).toHaveLength(0);
  await first.runtime.close();

  const second = open(dir, workspaces, askingScript(), agent);
  cleanups.push(() => second.runtime.close());
  await second.runtime.openChat(agent);
  const [job] = await second.runtime.jobs(agent, "coding");

  expect(job?.question).toMatchObject({
    text: "Which color?",
    options: ["blue", "red"],
    multiple: true,
  });
  expect(cards[0]?.jobQuestion?.options).toEqual(["blue", "red"]);
  const request = serve(store, second.runtime);

  const answer = (questionId: string, text: string) =>
    request(`/v1/agents/${agent.id}/coding-jobs/builder/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ questionId, text }),
    });

  expect((await answer("older", "red")).status).toBe(409);
  expect((await answer(job!.question!.id, "blue")).status).toBe(204);

  await until(async () =>
    (await second.runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === "The job is finished.",
    ),
  );
  expect(
    (await second.runtime.jobs(agent, "coding"))[0]?.question,
  ).toBeUndefined();
  expect(
    (await reports(second.runtime, agent, chat)).map(
      (message) => message.content,
    ),
  ).toEqual(["Used The owner answered your question: blue"]);
});

test("a job keeps the bot turn that sent its work through a restart, until its report is answered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await Bun.write(join(workspace, ".keep"), "");
  const { agent } = setup(dir);
  const workspaces = new DirectoryWorkspaces(workspace);
  const asked: JobAsked[] = [];

  const first = open(dir, workspaces, askingScript(), agent);
  cleanups.push(
    first.runtime.onJobQuestion(async (question) => void asked.push(question)),
  );
  const chat = await first.runtime.openChat(agent);
  const turn = await first.runtime.submit(agent, chat, "Build it", "req-1");

  await until(
    async () =>
      (await first.runtime.jobs(agent, "coding"))[0]?.question !== undefined,
  );
  await until(async () => asked.length === 1);
  expect(asked[0]).toMatchObject({ agentId: agent.id, name: "builder" });
  expect(asked[0]?.turn).toEqual([turn]);
  await first.runtime.close();

  const second = open(dir, workspaces, askingScript(), agent);
  cleanups.push(() => second.runtime.close());
  await second.runtime.openChat(agent);

  expect(await second.runtime.turnWork(agent, turn)).toEqual({
    open: true,
    reports: [],
  });
  const [job] = await second.runtime.jobs(agent, "coding");

  expect(
    await second.runtime.answerJob(agent, "coding", {
      name: "builder",
      questionId: job!.question!.id,
      text: "blue",
    }),
  ).toBe(true);

  await until(
    async () => (await second.runtime.turnWork(agent, turn))?.open === false,
  );
  const work = await second.runtime.turnWork(agent, turn);

  expect(work?.reports).toHaveLength(1);
  expect(await second.runtime.response(agent, chat, work!.reports[0]!)).toEqual(
    ["The job is finished."],
  );
});

async function promptSections(notes?: string) {
  const dir = mkdtempSync(join(tmpdir(), "bot-coding-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const { agent } = setup(dir);
  await Bun.write(join(workspace, ".keep"), "");

  if (notes !== undefined)
    await Bun.write(join(workspace, WORKSPACE_NOTES_FILE), notes);

  const systems = new Map<Role, string>();

  const { runtime } = open(
    dir,
    new DirectoryWorkspaces(workspace),
    script({ systems }),
    agent,
  );

  cleanups.push(() => runtime.close());
  const chat = await runtime.openChat(agent);
  await runtime.submit(agent, chat, "Build it", "req-1");
  await until(async () =>
    (await runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === "The job is finished.",
    ),
  );

  return systems;
}

test("a coding job's prompt has the workspace notes and asks to keep them; the bot's chat has none", async () => {
  const systems = await promptSections(
    "oxlint needs vm.max_map_count=262144.\n",
  );

  const notes = systems.get("job");

  expect(notes).toContain(
    [
      "<workspace_notes>",
      "Facts earlier jobs of this bot learned about this workspace, kept in /workspace/.crumble/notes.md. Use them instead of rediscovering, and fix a line that proves wrong.",
      "oxlint needs vm.max_map_count=262144.",
      "When you learn something a later job would otherwise rediscover",
    ].join("\n"),
  );
  expect(notes).toContain("never write secrets in them.");
  expect(systems.get("bot")).not.toContain("<workspace_notes>");
});

test("a coding job in a workspace without notes is told where to start them", async () => {
  const systems = await promptSections();

  expect(systems.get("job")).toContain(
    "<workspace_notes>\nNo notes yet: jobs of this bot keep facts about this workspace in /workspace/.crumble/notes.md. When you learn",
  );
});
