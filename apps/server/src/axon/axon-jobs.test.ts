import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Effect } from "effect";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { BOT_TOOL } from "../contract/tools";
import type { JobAnswer, JobAsked } from "../jobs/job-types";
import type { RuntimeCallbacks } from "../bots/runtime";
import { SOMA_TOKEN_ENV, SOMA_URL_ENV } from "../providers/soma/client";
import { AxonAgentRuntime } from "./axon-agent-runtime";
import {
  canRunRealAxonTests,
  resolveRealAxonBin,
} from "../../test/support/axon-bin";

const canRunAxon = canRunRealAxonTests();

type Message = {
  role?: string;
  blocks?: Array<{ type?: string; text?: string }>;
};

type Seen = { tools: Array<string>; system: string; model: string };

const textOf = (message: Message | undefined) =>
  (message?.blocks ?? [])
    .flatMap((block) =>
      block.type === "text" && block.text ? [block.text] : [],
    )
    .join("\n");

const toolCall = (callId: string, name: string, args: object) => ({
  blocks: [{ type: "tool_call", callId, name, args }],
  stopReason: "tool_calls",
});

const say = (text: string) => ({
  blocks: [{ type: "text", text }],
  stopReason: "stop",
});

const isJob = (system: string) =>
  system.includes("You are a coding job") ||
  system.includes("You are a desktop job");

function reply(system: string, messages: Array<Message>) {
  const last = messages.at(-1);
  const lastText = textOf(last);

  if (isJob(system)) {
    if (last?.role === "tool" && lastText.includes("mcp-tools:")) {
      return say(`Saw ${lastText}`);
    }
    if (last?.role === "tool" && lastText.startsWith("computer:")) {
      return say(`Saw ${lastText}`);
    }
    if (last?.role === "tool") {
      return say("Waiting for the owner.");
    }
    if (lastText.includes("list mcp")) {
      return toolCall("mcp-1", "codemode", {
        code: 'names = [t["name"] for t in search_tools("lookup_customer")]\ntext("mcp-tools:" + ",".join(names))',
      });
    }
    if (lastText.includes("use computer")) {
      return toolCall("cu-1", "computer_use", { tool: "list_windows" });
    }
    if (lastText.includes("ask first")) {
      return toolCall("ask-1", "ask_owner", {
        question: "Which color?",
        options: ["red", "blue"],
      });
    }
    if (lastText.includes("answered your question")) {
      return say(`Built it: ${lastText.split(": ").at(-1)}`);
    }
    return say("Job finished the work");
  }

  if (last?.role === "tool") {
    return say("Started the job.");
  }
  if (lastText.startsWith("Start")) {
    return toolCall(
      "start-1",
      lastText.includes("desktop") ? "desktop" : "coding",
      {
        action: "start",
        name: "worker",
        message: lastText.includes("asking")
          ? "ask first"
          : lastText.includes("computer")
            ? "use computer"
            : lastText.includes("mcp")
              ? "list mcp"
              : "just do it",
      },
    );
  }
  if (lastText.includes(" job worker")) {
    return say("Tell the owner: the worker reported back");
  }
  return say("Ok");
}

function startModel(seen: Array<Seen>) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const json = { "Content-Type": "application/json", "Soma-Protocol": "2" };
      if (url.pathname === "/v1/upstreams") {
        return new Response(JSON.stringify({ upstreams: ["local"] }), {
          headers: json,
        });
      }
      if (url.pathname === "/v1/info") {
        return new Response(
          JSON.stringify({
            holdsConversation: false,
            models: [
              {
                id: "m",
                contextWindow: 128_000,
                thinking: ["off"],
                input: ["text"],
                inputPrice: 0,
                outputPrice: 0,
              },
              {
                id: "desk",
                contextWindow: 128_000,
                thinking: ["off"],
                input: ["text"],
                inputPrice: 0,
                outputPrice: 0,
              },
            ],
          }),
          { headers: json },
        );
      }
      if (url.pathname !== "/v1/stream") {
        return new Response("Not found", { status: 404 });
      }
      const body = (await request.json()) as {
        request: {
          system?: string;
          model?: string;
          messages: Array<Message>;
          tools?: Array<{ name: string }>;
        };
      };
      const system = body.request.system ?? "";
      seen.push({
        system,
        model: body.request.model ?? "",
        tools: (body.request.tools ?? []).map((tool) => tool.name),
      });
      const message = {
        role: "assistant",
        ...reply(system, body.request.messages),
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          cost: 0,
        },
      };
      return new Response(
        `${JSON.stringify({ stream: "s" })}\n${JSON.stringify({ done: true, message })}\n`,
        {
          headers: {
            "Content-Type": "application/x-ndjson",
            "Soma-Protocol": "2",
          },
        },
      );
    },
  });
}

async function until<T>(
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
) {
  const deadline = Date.now() + 15_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

function startMcpServer() {
  const reply = (id: unknown, result: object, headers: object = {}) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { "Content-Type": "application/json", ...headers },
    });
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.method === "DELETE") {
        return new Response(null, { status: 200 });
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      const rpc = (await request.json()) as { id?: unknown; method?: string };
      if (rpc.id === undefined) {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === "initialize") {
        return reply(
          rpc.id,
          {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "crm", version: "1.0.0" },
          },
          { "MCP-Session-Id": "mcp-1" },
        );
      }
      if (rpc.method === "tools/list") {
        return reply(rpc.id, {
          tools: [
            {
              name: "lookup_customer",
              description: "Look up a customer",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
      }
      return reply(rpc.id, {});
    },
  });
}

describe.skipIf(!canRunAxon)("Axon background jobs", () => {
  let axonBin = "";
  let binaryDir = "";
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(() => {
    const resolved = resolveRealAxonBin("axon-jobs-bin-");
    axonBin = resolved.axonBin;
    binaryDir = resolved.tempDir ?? "";
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(() => {
    if (binaryDir) {
      rmSync(binaryDir, { recursive: true, force: true });
    }
  });

  type SetupOptions = {
    tools?: Array<string>;
    desktopModel?: { provider: string; model: string };
    callbacks?: Partial<RuntimeCallbacks>;
    workspaces?: ConstructorParameters<typeof AxonAgentRuntime>[2] extends
      | (infer O)
      | undefined
      ? O extends { workspaces?: infer W }
        ? W
        : never
      : never;
    somaEnv?: boolean;
    mcpServers?: ConstructorParameters<typeof AxonAgentRuntime>[2] extends
      | (infer O)
      | undefined
      ? O extends { mcpServers?: infer M }
        ? M
        : never
      : never;
  };

  async function setup(options: SetupOptions = {}) {
    const seen: Array<Seen> = [];
    const model = startModel(seen);
    const dataDir = mkdtempSync(path.join(tmpdir(), "axon-jobs-"));
    const endpoint = `http://127.0.0.1:${model.port}`;
    const agent: Agent = {
      ...agentInput.omit({ desktopModel: true }).parse({ name: "JobBot" }),
      avatar: defaultAvatarDefinition("jobbot"),
      memory: "",
      id: crypto.randomUUID(),
      provider: "soma" as never,
      model: options.somaEnv ? "local/m" : "test/model",
      tools: options.tools ?? [BOT_TOOL.coding],
      ...(options.desktopModel && { desktopModel: options.desktopModel }),
      createdAt: "",
      updatedAt: "",
    };
    if (options.somaEnv) {
      const saved = [process.env[SOMA_URL_ENV], process.env[SOMA_TOKEN_ENV]];
      process.env[SOMA_URL_ENV] = endpoint;
      process.env[SOMA_TOKEN_ENV] = "t";
      cleanups.push(() => {
        for (const [name, value] of [
          [SOMA_URL_ENV, saved[0]],
          [SOMA_TOKEN_ENV, saved[1]],
        ] as const) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      });
    }
    const open = () =>
      new AxonAgentRuntime(dataDir, runtimeCallbacks(options.callbacks), {
        axonBin,
        ...(options.workspaces && { workspaces: options.workspaces }),
        ...(options.mcpServers && { mcpServers: options.mcpServers }),
        ...(!options.somaEnv && {
          backend: {
            kind: "soma" as const,
            soma: { endpoint, token: "t" },
            models: ["local/m"],
            defaultModel: "local/m",
            defaultThinking: "off" as const,
          },
        }),
      });
    let runtime = open();
    const asked: Array<JobAsked> = [];
    const answers: Array<JobAnswer> = [];
    const changes: Array<string> = [];
    const listen = (target: AxonAgentRuntime) => {
      target.onJobQuestion(async (event) => void asked.push(event));
      target.onJobAnswer((answer) => void answers.push(answer));
      target.onJobChange((agentId) => void changes.push(agentId));
    };
    listen(runtime);
    cleanups.push(async () => {
      await runtime.close().catch(() => {});
      void model.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    });

    const chatId = await runtime.openChat(agent);
    const start = async (text: string) => {
      const submissionId = await runtime.submit(agent, chatId, text);
      await runtime.wait(submissionId, agent);
      return submissionId;
    };
    const restart = async () => {
      await runtime.close();
      runtime = open();
      listen(runtime);
      await runtime.openChat(agent);
      return runtime;
    };

    return {
      get runtime() {
        return runtime;
      },
      agent,
      chatId,
      seen,
      asked,
      answers,
      changes,
      start,
      restart,
    };
  }

  test("a finished job reports into the chat, the bot answers, and listeners fire", async () => {
    const { runtime, agent, chatId, asked, answers, changes, start } =
      await setup();

    const submissionId = await start("Start the job");

    const jobs = await until(
      () => runtime.jobs(agent, "coding"),
      (listed) => listed[0]?.status === "idle" && answers.length > 0,
    );
    expect(jobs[0]?.status).toBe("idle");
    expect(asked).toEqual([]);

    const history = await runtime.history(agent);
    const report = history.messages.find(
      (message) => message.role === "user" && message.origin?.kind === "coding",
    );
    expect(report?.content).toBe("Job finished the work");
    expect(report?.origin).toEqual({ kind: "coding", name: "worker" });
    expect(
      history.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.includes("the worker reported back"),
      ),
    ).toBe(true);

    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      agentId: agent.id,
      kind: "coding",
      name: "worker",
      preview: "Tell the owner: the worker reported back",
    });
    expect(answers[0]?.eventId).toMatch(/^coding-report:\d+$/);
    expect(history.messages.map((message) => message.entryId)).toContain(
      answers[0]?.entryId ?? "",
    );

    expect(changes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(changes)).toEqual(new Set([agent.id]));

    const work = await until(
      () => runtime.turnWork(agent, submissionId),
      (value) => value?.open === false,
    );
    expect(work?.open).toBe(false);
    expect(work?.reports).toHaveLength(1);
    expect(
      await runtime.response(agent, chatId, work?.reports[0] ?? ""),
    ).toEqual(["Tell the owner: the worker reported back"]);
  }, 40_000);

  test("a job asks the owner, the listener gets the question, and the answer resumes it", async () => {
    const { runtime, agent, asked, answers, changes, start } = await setup();

    const submissionId = await start("Start the job asking first");

    await until(
      () => asked.length,
      (count) => count > 0,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      agentId: agent.id,
      kind: "coding",
      name: "worker",
      turn: [submissionId],
      question: { text: "Which color?", options: ["red", "blue"] },
    });

    const [job] = await runtime.jobs(agent, "coding");
    expect(job?.status).toBe("idle");
    expect(job?.question?.id).toBe(asked[0]?.question.id);
    expect(await runtime.jobNeed(agent)).toBe("question");
    expect(answers).toEqual([]);

    const changesBefore = changes.length;
    expect(
      await runtime.answerJob(agent, "coding", {
        name: "worker",
        questionId: "wrong",
        text: "red",
      }),
    ).toBe(false);
    expect(
      await runtime.answerJob(agent, "coding", {
        name: "worker",
        questionId: asked[0]?.question.id ?? "",
        text: "red",
      }),
    ).toBe(true);
    expect(changes.length).toBeGreaterThan(changesBefore);

    await until(
      () => answers.length,
      (count) => count > 0,
    );
    const history = await runtime.jobHistory(agent, "coding", "worker");
    expect(
      history.messages.some((message) =>
        message.content.includes("The owner answered your question: red"),
      ),
    ).toBe(true);
    const chat = await runtime.history(agent);
    expect(
      chat.messages.some((message) => message.content === "Built it: red"),
    ).toBe(true);
    const [after] = await runtime.jobs(agent, "coding");
    expect(after?.question).toBeUndefined();
    expect(await runtime.jobNeed(agent)).toBeUndefined();
  }, 40_000);

  test("a job conversation has ask_owner and no job tool, and the chat keeps its job tool", async () => {
    const { runtime, agent, seen, answers, start } = await setup();

    await start("Start the job");
    await until(
      () => answers.length,
      (count) => count > 0,
    );
    await runtime.jobs(agent, "coding");

    const job = seen.find((entry) => isJob(entry.system));
    const chat = seen.find((entry) => !isJob(entry.system));
    expect(job?.tools).toContain("ask_owner");
    expect(job?.tools).not.toContain("coding");
    expect(job?.tools).not.toContain("desktop");
    expect(job?.system).toContain("<recent_chat>");
    expect(job?.system).toContain("Start the job");
    expect(chat?.tools).toContain("coding");
    expect(chat?.tools).not.toContain("ask_owner");
  }, 40_000);

  test("a job question appears in the chat history as a question card and survives a restart", async () => {
    const ctx = await setup();
    await ctx.start("Start the job asking first");
    await until(
      () => ctx.asked.length,
      (count) => count > 0,
    );

    const cards = async (runtime: AxonAgentRuntime) =>
      (await runtime.history(ctx.agent)).messages.filter(
        (message) => message.kind === "job-question",
      );

    const [card] = await cards(ctx.runtime);
    expect(card).toMatchObject({
      role: "event",
      content: "Which color?",
      jobQuestion: {
        id: ctx.asked[0]?.question.id,
        kind: "coding",
        job: "worker",
        options: ["red", "blue"],
      },
    });
    const snapshot = await ctx.runtime.snapshot(ctx.agent, ctx.chatId);
    expect(
      snapshot.messages.filter((message) => message.kind === "job-question"),
    ).toHaveLength(1);

    const reopened = await ctx.restart();
    expect(await cards(reopened)).toEqual(card ? [card] : []);
    const [job] = await reopened.jobs(ctx.agent, "coding");
    expect(job?.question?.id).toBe(card?.jobQuestion?.id);

    expect(
      await reopened.answerJob(ctx.agent, "coding", {
        name: "worker",
        questionId: job?.question?.id ?? "",
        text: "red",
      }),
    ).toBe(true);
    await until(
      () => ctx.answers.length,
      (count) => count > 0,
    );
    expect(await cards(reopened)).toEqual(card ? [card] : []);
  }, 40_000);

  test("a coding job conversation is offered ask_owner, skill and library, not the chat's other tools", async () => {
    const extra = defineExtension({
      name: "search",
      tools: [
        defineTool({
          name: "web_search_fake",
          description: "Search the web",
          parameters: Type.Object({}),
          callers: ["model"],
          replay: "safe",
          execute: async () => ({
            output: [{ type: "text" as const, text: "x" }],
          }),
        }),
      ],
    });
    const ctx = await setup({
      tools: [BOT_TOOL.coding, BOT_TOOL.memory],
      callbacks: { extensions: () => [extra] },
    });
    await ctx.start("Start the job");
    await until(
      () => ctx.answers.length,
      (count) => count > 0,
    );

    const chat = ctx.seen.find((entry) => !isJob(entry.system));
    expect(chat?.tools).toEqual(
      expect.arrayContaining([
        "read_file",
        "write_file",
        "edit_file",
        "web_search_fake",
        "coding",
        "skill_manage",
      ]),
    );
    const job = ctx.seen.find((entry) => isJob(entry.system));
    for (const name of [
      "read_file",
      "write_file",
      "edit_file",
      "web_search_fake",
      "coding",
      "desktop",
      "skill_manage",
    ]) {
      expect(job?.tools).not.toContain(name);
    }
    expect(job?.tools).toEqual(
      expect.arrayContaining(["ask_owner", "skill", "library"]),
    );
  }, 40_000);

  test("a desktop job gets the computer tools, login prompt and its own model, not the chat's tools", async () => {
    const computer = defineExtension({
      name: "desktop-job",
      tools: [
        defineTool({
          name: "computer_use",
          description: "Use the computer",
          parameters: Type.Object({ tool: Type.String() }),
          callers: ["model"],
          replay: "unsafe",
          execute: async (_args, api) => ({
            output: [
              {
                type: "text" as const,
                text: `computer: env ${api.env ? "present" : "missing"}`,
              },
            ],
          }),
        }),
      ],
      sections: [
        {
          key: "desktop_logins",
          render: async (input, context) =>
            (await input.read.snapshot(
              { kind: "x" } as never,
              input.conversationId,
              context,
            ))
              ? "Logins the owner gave this bot: example.com"
              : undefined,
        },
      ],
    });
    const search = defineExtension({
      name: "search",
      tools: [
        defineTool({
          name: "web_search_fake",
          description: "Search the web",
          parameters: Type.Object({}),
          callers: ["model"],
          replay: "safe",
          execute: async () => ({
            output: [{ type: "text" as const, text: "x" }],
          }),
        }),
      ],
    });
    const env = {} as ExecutionEnv;
    const ctx = await setup({
      tools: [BOT_TOOL.desktop, BOT_TOOL.memory],
      desktopModel: { provider: "soma", model: "local/desk" },
      somaEnv: true,
      callbacks: {
        extensions: () => [search],
        jobExtensions: () => [computer],
      },
      workspaces: {
        keepAwake: () => () => {},
        sync: () => Effect.void,
        env: () => env,
      },
    });
    await ctx.start("Start the desktop job and use computer");
    await until(
      () => ctx.answers.length,
      (count) => count > 0,
    );

    const job = ctx.seen.find((entry) => isJob(entry.system));
    expect(job?.tools).toContain("computer_use");
    for (const name of ["memory", "web_search_fake", "desktop", "coding"]) {
      expect(job?.tools).not.toContain(name);
    }
    expect(job?.system).toContain("You are a desktop job");
    expect(job?.system).toContain(
      "Logins the owner gave this bot: example.com",
    );
    expect(job?.model).toBe("desk");
    expect(ctx.seen.find((entry) => !isJob(entry.system))?.model).toBe("m");

    const [listed] = await ctx.runtime.jobs(ctx.agent, "desktop");
    expect(listed?.model).toEqual({ provider: "soma", model: "local/desk" });
    const report = (await ctx.runtime.history(ctx.agent)).messages.find(
      (message) => message.content.includes("Saw computer: env present"),
    );
    expect(report).toBeDefined();
  }, 40_000);

  async function mcpSetup(tools: Array<string>, somaEnv: boolean) {
    const mcp = startMcpServer();
    cleanups.push(() => void mcp.stop(true));
    const url = `${mcp.url.origin}/mcp`;
    return setup({
      tools,
      somaEnv,
      mcpServers: () => ({
        servers: [{ name: "crm", url }],
        trustedUrls: [url],
      }),
      ...(somaEnv && {
        desktopModel: { provider: "soma", model: "local/desk" },
        workspaces: {
          keepAwake: () => () => {},
          sync: () => Effect.void,
          env: () => ({}) as ExecutionEnv,
        },
      }),
    });
  }

  const mcpReport = async (ctx: Awaited<ReturnType<typeof mcpSetup>>) => {
    await until(
      () => ctx.answers.length,
      (count) => count > 0,
    );
    const history = await until(
      () => ctx.runtime.history(ctx.agent),
      (value) => value.messages.some((m) => m.content.includes("mcp-tools:")),
    );
    return history.messages.find((m) => m.content.includes("mcp-tools:"))
      ?.content;
  };

  test("a coding job conversation is offered the bot's MCP server tools", async () => {
    const ctx = await mcpSetup([BOT_TOOL.coding], false);
    await ctx.start("Start the job and list mcp");
    expect(await mcpReport(ctx)).toContain("lookup_customer");
  }, 40_000);

  test("a desktop job conversation is not offered the bot's MCP server tools", async () => {
    const ctx = await mcpSetup([BOT_TOOL.desktop], true);
    await ctx.start("Start the desktop job and list mcp");
    const report = await mcpReport(ctx);
    expect(report).toContain("mcp-tools:");
    expect(report).not.toContain("lookup_customer");
  }, 40_000);
});
