import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  Type,
} from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { startScriptedSomaServer } from "../../test/support/scripted-soma";
import type { AvailableSkill } from "../skills/skill-library";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { Store } from "../../test/support/store";
import { AgentRepository } from "../bot-store/agent-repository";
import { readProfile } from "../bot-store/profile-folder";
import { BOT_TOOL } from "../contract/tools";
import { formatEntryId } from "../shared/entry-ids";
import { AxonAgentRuntime } from "./axon-agent-runtime";

import {
  canRunRealAxonTests,
  resolveRealAxonBin,
} from "../../test/support/axon-bin";

const canRunAxon = canRunRealAxonTests();

let binaryDir = "";
let axonBin = "";
const tempDirs: Array<string> = [];
const openRuntimes: Array<AxonAgentRuntime> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    ...agentInput.omit({ desktopModel: true }).parse({ name: "AxonBot" }),
    avatar: defaultAvatarDefinition("axonbot"),
    memory: "",
    id: crypto.randomUUID(),
    provider: "soma" as never,
    model: "test/model",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

function trackRuntime(runtime: AxonAgentRuntime): AxonAgentRuntime {
  openRuntimes.push(runtime);
  return runtime;
}

beforeAll(() => {
  if (!canRunAxon) {
    return;
  }
  const resolved = resolveRealAxonBin("axon-runtime-cutover-bin-");
  axonBin = resolved.axonBin;
  binaryDir = resolved.tempDir ?? "";
});

afterEach(async () => {
  while (openRuntimes.length > 0) {
    const runtime = openRuntimes.pop();
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  if (binaryDir) {
    rmSync(binaryDir, { recursive: true, force: true });
  }
});

describe.skipIf(!canRunAxon)("AxonAgentRuntime with real axon binary", () => {
  test("runs openChat -> submit -> wait -> snapshot -> history -> response -> close lifecycle", async () => {
    const dataDir = makeTempDir("crumble-axon-lifecycle-");
    const workDir = makeTempDir("crumble-axon-cwd-");
    const agent = makeAgent();
    const otherAgent = makeAgent();

    const runtime = trackRuntime(
      new AxonAgentRuntime(dataDir, runtimeCallbacks(), {
        axonBin,
        cwd: workDir,
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [{ type: "text", text: "Hello from Axon runtime" }],
              usage: { input: 12, output: 6, cost: 0.001 },
            },
          ],
        },
      }),
    );

    const conversationId = await runtime.openChat(agent);
    expect(conversationId).toBe(formatEntryId(agent.id, 1));
    expect(runtime.activeSessionCount()).toBe(1);
    expect(existsSync(path.join(dataDir, "axon", conversationId))).toBe(true);

    const submissionId = await runtime.submit(
      agent,
      conversationId,
      "Ping Axon",
      "req-1",
    );
    const settled = await runtime.wait(submissionId, agent);
    expect(settled.status).toBe("done");

    const replies = await runtime.response(agent, conversationId, submissionId);
    expect(replies).toContain("Hello from Axon runtime");

    const snapshot = await runtime.snapshot(agent, conversationId);
    expect(snapshot.conversationId).toBe(conversationId);
    expect(snapshot.status).toBe("idle");
    expect(
      snapshot.messages.some(
        (m) => m.role === "user" && m.content.includes("Ping Axon"),
      ),
    ).toBe(true);
    expect(
      snapshot.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Hello from Axon runtime"),
      ),
    ).toBe(true);

    const history = await runtime.history(agent);
    expect(history.messages.length).toBeGreaterThanOrEqual(2);
    expect(history.oldestEntryId).not.toBeNull();

    await expect(runtime.snapshot(otherAgent, conversationId)).rejects.toThrow(
      "Conversation belongs to a different agent",
    );

    await runtime.close();
    expect(runtime.activeSessionCount()).toBe(0);
  });

  test("runs a tool whose schema lists several types for one parameter", async () => {
    const dataDir = makeTempDir("crumble-axon-schema-");
    const agent = makeAgent();
    const notes: Array<unknown> = [];
    const noteTool = defineTool({
      name: "save_note",
      description: "Save a note",
      parameters: Type.Object({
        note: Type.Unsafe<string | null>({ type: ["string", "null"] }),
        tags: Type.Unsafe<Array<string>>({
          type: "array",
          items: { type: ["string", "null"] },
        }),
      }),
      execute: async (args) => {
        notes.push(args);
        return { output: [{ type: "text", text: "saved" }] };
      },
    });
    const runtime = trackRuntime(
      new AxonAgentRuntime(
        dataDir,
        runtimeCallbacks({
          extensions: () => [
            defineExtension({ name: "notes", tools: [noteTool] }),
          ],
        }),
        {
          axonBin,
          cwd: makeTempDir("crumble-axon-schema-cwd-"),
          backend: {
            kind: "scripted",
            replies: [
              {
                blocks: [
                  {
                    type: "tool_call",
                    call_id: "note-1",
                    name: "save_note",
                    args: { note: "milk", tags: ["shop"] },
                  },
                ],
              },
              { blocks: [{ type: "text", text: "Saved." }] },
            ],
          },
        },
      ),
    );

    const conversationId = await runtime.openChat(agent);
    const settled = await runtime.wait(
      await runtime.submit(agent, conversationId, "Remember milk"),
      agent,
    );

    expect(settled.status).toBe("done");
    expect(notes).toEqual([{ note: "milk", tags: ["shop"] }]);
  });

  test("starts a new session when the saved session id is unknown to Axon", async () => {
    const dataDir = makeTempDir("crumble-axon-stale-session-");
    const agent = makeAgent();
    const conversationId = formatEntryId(agent.id, 1);
    const sessionIdFile = path.join(
      dataDir,
      "axon",
      conversationId,
      "session-id",
    );
    const staleId = "01a25af0-6a29-7824-b538-f450b1fcb94e";
    mkdirSync(path.dirname(sessionIdFile), { recursive: true });
    writeFileSync(sessionIdFile, `${staleId}\n`);
    const runtime = trackRuntime(
      new AxonAgentRuntime(dataDir, runtimeCallbacks(), {
        axonBin,
        cwd: makeTempDir("crumble-axon-stale-session-cwd-"),
        backend: {
          kind: "scripted",
          replies: [{ blocks: [{ type: "text", text: "Fresh start" }] }],
        },
      }),
    );

    const submissionId = await runtime.submit(agent, conversationId, "Hello");
    const settled = await runtime.wait(submissionId, agent);

    expect(settled.status).toBe("done");
    expect(
      await runtime.response(agent, conversationId, submissionId),
    ).toContain("Fresh start");
    expect(readFileSync(sessionIdFile, "utf8").trim()).not.toBe(staleId);
  });

  test("executes its scoped avatar edit through Axon client tools without optional grants", async () => {
    const directory = makeTempDir("crumble-axon-avatar-");
    const store = new Store(directory);
    const stored = store.createAgent(
      agentInput.parse({ name: "Aster", tools: [] }),
    );
    const agent = { ...stored, model: "local/m" };
    const repo = store.run(AgentRepository);
    const token = "avatar-test-token";
    using soma = startScriptedSomaServer({
      token,
      replies: [
        {
          blocks: [
            {
              type: "tool_call",
              callId: "avatar-edit",
              name: "write_file",
              args: {
                path: "avatar.json",
                content: JSON.stringify({ ...agent.avatar, color: "#123456" }),
              },
            },
          ],
        },
        { blocks: [{ type: "text", text: "Saved." }] },
      ],
    });
    const runtime = trackRuntime(
      new AxonAgentRuntime(
        directory,
        runtimeCallbacks({
          currentAgent: (snapshot) => store.getAgent(snapshot.id),
          writeProfile: (id, patch, expected) =>
            store.runtime.runPromise(repo.update(id, patch, expected)),
        }),
        {
          axonBin,
          backend: {
            kind: "soma",
            soma: { endpoint: soma.url, token },
            models: ["local/m"],
            defaultModel: "local/m",
            defaultThinking: "off",
          },
        },
      ),
    );
    try {
      const conversation = await runtime.openChat(agent);
      expect(
        (
          await runtime.wait(
            await runtime.submit(agent, conversation, "Change your body color"),
            agent,
          )
        ).status,
      ).toBe("done");
      expect(
        readProfile(path.join(directory, "profiles"), agent.id).avatar.color,
      ).toBe("#123456");
    } finally {
      await runtime.close();
      store.close();
    }
  });

  test.each(["replaced", "cleared"] as const)(
    "refreshes the Soma prompt in an open chat when memory and skills are %s",
    async (change) => {
      const original = makeAgent({
        name: "Copper Finch",
        instructions: "Write in copper ink.",
        model: "local/m",
        memory: "The workshop opens at sunrise.",
      });
      const edited = {
        ...original,
        name: "Silver Wren",
        instructions: "Write in silver ink.",
      };
      const oldMemory = "The workshop opens at sunrise.";
      const newMemory = "The workshop opens at noon.";
      const skill = (name: string): AvailableSkill => ({
        id: name,
        name,
        scope: "own",
        description: "",
        instructions: "Check the workshop.",
        documents: [],
      });
      const oldSkill = skill("copper-inventory");
      const newSkill = skill("silver-inventory");
      let profile = original;
      let skills = [oldSkill];
      const callbacks = runtimeCallbacks();
      const prompts: string[] = [];
      const token = "profile-test-token";
      using soma = startScriptedSomaServer({
        token,
        onStream: ({ system }) => prompts.push(system),
        replies: [
          { blocks: [{ type: "text", text: "First reply" }] },
          { blocks: [{ type: "text", text: "Second reply" }] },
        ],
      });
      const runtime = trackRuntime(
        new AxonAgentRuntime(
          makeTempDir("crumble-axon-profile-"),
          {
            ...callbacks,
            currentAgent: () => profile,
            readProfileFile: () => {
              throw new Error(
                "Prompt configuration must use the admitted profile",
              );
            },
            skillLibrary: {
              ...callbacks.skillLibrary,
              available: () => Effect.succeed(skills),
            },
          },
          {
            axonBin,
            backend: {
              kind: "soma",
              soma: { endpoint: soma.url, token },
              models: ["local/m"],
              defaultModel: "local/m",
              defaultThinking: "off",
            },
          },
        ),
      );
      const conversation = await runtime.openChat({
        ...original,
        name: "Stale bootstrap bot",
        instructions: "Stale bootstrap instructions.",
        memory: "Stale bootstrap memory.",
      });
      async function turn(message: string) {
        const submission = await runtime.submit(profile, conversation, message);
        expect((await runtime.wait(submission, profile)).status).toBe("done");
      }
      await turn("First turn");
      profile = {
        ...edited,
        memory: change === "cleared" ? "" : newMemory,
      };
      skills = change === "cleared" ? [] : [newSkill];
      await turn("Second turn");

      expect(prompts).toHaveLength(2);
      function expectOnce(prompt: string, marker: string) {
        expect(prompt.split(marker).length - 1, marker).toBe(1);
      }
      const [before, after] = prompts as [string, string];
      expect(before).not.toContain("Stale bootstrap");
      for (const marker of [
        `You are ${original.name}`,
        original.instructions,
        oldMemory,
        oldSkill.name,
      ]) {
        expectOnce(before, marker);
      }
      for (const marker of [
        original.name,
        original.instructions,
        oldMemory,
        oldSkill.name,
      ]) {
        expect(after).not.toContain(marker);
      }
      for (const marker of [
        `You are ${edited.name}`,
        edited.instructions,
        ...(change === "replaced" ? [newMemory, newSkill.name] : []),
      ]) {
        expectOnce(after, marker);
      }
    },
  );

  test("abort stops an in-flight turn and prevents auto-continue on resume", async () => {
    const dataDir = makeTempDir("crumble-axon-abort-");
    const workDir = makeTempDir("crumble-axon-abort-cwd-");
    const agent = makeAgent();

    const toolStarted = Promise.withResolvers<void>();
    const toolAborted = Promise.withResolvers<void>();

    const slowTool = defineTool({
      name: "hold_turn",
      description: "Wait until aborted",
      parameters: Type.Object({}),
      execute: async (_args, _api, ctx) => {
        toolStarted.resolve();
        await new Promise<void>((resolve) => {
          const signal = ctx.abortSignal;
          if (!signal || signal.aborted) {
            toolAborted.resolve();
            resolve();
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              toolAborted.resolve();
              resolve();
            },
            { once: true },
          );
        });
        return { output: [{ type: "text", text: "cancelled" }] };
      },
    });

    const callbacks = runtimeCallbacks({
      extensions: () => [defineExtension({ name: "hold", tools: [slowTool] })],
    });

    const runtime1 = trackRuntime(
      new AxonAgentRuntime(dataDir, callbacks, {
        axonBin,
        cwd: workDir,
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "call-hold-1",
                  name: "hold_turn",
                  args: {},
                },
              ],
            },
            {
              blocks: [{ type: "text", text: "should not reach after abort" }],
            },
          ],
        },
      }),
    );

    const conversationId = await runtime1.openChat(agent);
    const sub1 = await runtime1.submit(
      agent,
      conversationId,
      "Start slow tool",
      "req-abort-1",
    );

    await toolStarted.promise;
    await runtime1.abort(agent, conversationId);
    await toolAborted.promise;

    const settled1 = await runtime1.wait(sub1, agent);
    expect(settled1.status).toBe("unanswered");
    if (settled1.status === "unanswered") {
      expect(settled1.reason).toBe("aborted");
    }

    await runtime1.close();
    expect(runtime1.activeSessionCount()).toBe(0);

    const runtime2 = trackRuntime(
      new AxonAgentRuntime(dataDir, runtimeCallbacks(), {
        axonBin,
        cwd: workDir,
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [{ type: "text", text: "Fresh turn after abort" }],
            },
          ],
        },
      }),
    );

    await runtime2.openChat(agent);
    const snapAfterReopen = await runtime2.snapshot(agent, conversationId);
    expect(snapAfterReopen.status).toBe("idle");

    const sub2 = await runtime2.submit(
      agent,
      conversationId,
      "Continue explicitly",
      "req-abort-2",
    );
    const settled2 = await runtime2.wait(sub2, agent);
    expect(settled2.status).toBe("done");
    expect(await runtime2.response(agent, conversationId, sub2)).toContain(
      "Fresh turn after abort",
    );

    await runtime2.deleteAgent(agent.id);
    expect(runtime2.activeSessionCount()).toBe(0);
    expect(existsSync(path.join(dataDir, "axon", conversationId))).toBe(false);
  });

  test("coding bot wires guest bridge and invokes workspace keepAwake and sync hooks", async () => {
    const dataDir = makeTempDir("crumble-axon-coding-");
    const workDir = makeTempDir("crumble-axon-coding-cwd-");
    const agent = makeAgent({ tools: [BOT_TOOL.memory, BOT_TOOL.coding] });

    let keepAwakeCalls = 0;
    let releaseCalls = 0;
    let syncCalls = 0;

    const runtime = trackRuntime(
      new AxonAgentRuntime(dataDir, runtimeCallbacks(), {
        axonBin,
        cwd: workDir,
        guest: {
          axonBin,
          cwd: workDir,
        },
        workspaces: {
          keepAwake: () => {
            keepAwakeCalls += 1;
            return () => {
              releaseCalls += 1;
            };
          },
          sync: () =>
            Effect.sync(() => {
              syncCalls += 1;
            }),
        },
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "call-write-1",
                  name: "write",
                  args: {
                    path: "hello.txt",
                    content: "written via guest bridge\n",
                  },
                },
              ],
            },
            {
              blocks: [{ type: "text", text: "Wrote hello.txt" }],
            },
          ],
        },
      }),
    );

    const conversationId = await runtime.openChat(agent);
    const sub = await runtime.submit(
      agent,
      conversationId,
      "Write hello.txt",
      "req-coding-1",
    );
    const settled = await runtime.wait(sub, agent);
    expect(settled.status).toBe("done");
    expect(readFileSync(path.join(workDir, "hello.txt"), "utf8")).toBe(
      "written via guest bridge\n",
    );

    await runtime.close();
    expect(keepAwakeCalls).toBeGreaterThanOrEqual(1);
    expect(releaseCalls).toBe(keepAwakeCalls);
    expect(syncCalls).toBeGreaterThanOrEqual(1);
  });

  test("routes non-Soma providers through the local Soma bridge", async () => {
    const dataDir = makeTempDir("axon-local-bridge-");
    const agent = makeAgent({
      provider: "custom" as never,
      model: "demo",
    });

    const provider = createProvider<"openai-completions">({
      id: "custom",
      name: "Custom",
      baseUrl: "http://127.0.0.1:1/v1",
      auth: {
        apiKey: {
          name: "Custom Local",
          check: async () => ({ type: "api_key", source: "custom-local" }),
          resolve: async () => ({
            auth: { apiKey: "custom-local" },
            source: "custom-local",
          }),
        },
      },
      models: [
        {
          id: "demo",
          name: "Demo",
          api: "openai-completions",
          provider: "custom",
          baseUrl: "http://127.0.0.1:1/v1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
      api: {
        stream(model) {
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            const message = {
              role: "assistant" as const,
              content: [
                { type: "text" as const, text: "Hello from local bridge" },
              ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 4,
                output: 6,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 10,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            };
            stream.push({ type: "start", partial: message });
            stream.push({
              type: "text_delta",
              contentIndex: 0,
              delta: "Hello from local bridge",
              partial: message,
            });
            stream.push({ type: "done", reason: "stop", message });
            stream.end();
          });
          return stream;
        },
        streamSimple(model) {
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            const message = {
              role: "assistant" as const,
              content: [
                { type: "text" as const, text: "Hello from local bridge" },
              ],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 4,
                output: 6,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 10,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            };
            stream.push({ type: "start", partial: message });
            stream.push({
              type: "text_delta",
              contentIndex: 0,
              delta: "Hello from local bridge",
              partial: message,
            });
            stream.push({ type: "done", reason: "stop", message });
            stream.end();
          });
          return stream;
        },
      },
    });

    const models = createModels();
    models.setProvider(provider);
    const runtime = trackRuntime(
      new AxonAgentRuntime(dataDir, runtimeCallbacks({ models }), {
        axonBin,
      }),
    );

    const chatId = await runtime.openChat(agent);
    const submissionId = await runtime.submit(agent, chatId, "Hi bridge");
    const outcome = await runtime.wait(submissionId, agent);
    expect(outcome).toMatchObject({ status: "done" });

    const replies = await runtime.response(agent, chatId, submissionId);
    expect(replies).toContain("Hello from local bridge");
    const snapshot = await runtime.snapshot(agent, chatId);
    expect(
      snapshot.messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Hello from local bridge"),
      ),
    ).toBe(true);
  });

  test("wires coding and desktop job tools end-to-end through AxonAgentRuntime", async () => {
    const dataDir = makeTempDir("axon-jobs-e2e-");
    const agent = makeAgent({
      tools: [BOT_TOOL.coding, BOT_TOOL.desktop],
    });
    const token = "job-test-token";
    const toolResults: Array<string> = [];
    const zeroUsage = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: 0,
    };

    const somaServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const headers = {
          "Content-Type": "application/json",
          "Soma-Protocol": "2",
        };
        if (url.pathname === "/v1/upstreams") {
          return new Response(JSON.stringify({ upstreams: ["local"] }), {
            status: 200,
            headers,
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
              ],
            }),
            { status: 200, headers },
          );
        }
        if (url.pathname === "/v1/stream") {
          const body = (await request.json()) as {
            request: {
              messages: Array<{
                role?: string;
                blocks?: Array<{ type?: string; text?: string }>;
              }>;
            };
          };
          const messages = body.request.messages;
          const isJobTurn = messages.some(
            (m) =>
              m.role === "user" &&
              m.blocks?.some(
                (b) => b.type === "text" && b.text?.includes("Run job task"),
              ),
          );

          let message: Record<string, unknown>;
          if (isJobTurn) {
            message = {
              role: "assistant",
              blocks: [{ type: "text", text: "Job completed" }],
              stopReason: "stop",
              usage: zeroUsage,
            };
          } else {
            const seenResults = messages.filter((m) => m.role === "tool");
            for (const res of seenResults) {
              const text = (res.blocks ?? [])
                .flatMap((b) => (b.type === "text" && b.text ? [b.text] : []))
                .join("\n");
              if (text && !toolResults.includes(text)) {
                toolResults.push(text);
              }
            }
            message =
              seenResults.length === 0
                ? {
                    role: "assistant",
                    blocks: [
                      {
                        type: "tool_call",
                        callId: "job-call-1",
                        name: "coding",
                        args: {
                          action: "start",
                          name: "worker",
                          message: "Run job task",
                        },
                      },
                    ],
                    stopReason: "tool_calls",
                    usage: zeroUsage,
                  }
                : seenResults.length === 1
                  ? {
                      role: "assistant",
                      blocks: [
                        {
                          type: "tool_call",
                          callId: "job-call-2",
                          name: "coding",
                          args: { action: "status", name: "worker" },
                        },
                      ],
                      stopReason: "tool_calls",
                      usage: zeroUsage,
                    }
                  : {
                      role: "assistant",
                      blocks: [{ type: "text", text: "Checked worker." }],
                      stopReason: "stop",
                      usage: zeroUsage,
                    };
          }

          const lines = `${JSON.stringify({ stream: "s1" })}\n${JSON.stringify({ done: true, message })}\n`;
          return new Response(lines, {
            status: 200,
            headers: {
              "Content-Type": "application/x-ndjson",
              "Soma-Protocol": "2",
            },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const runtime = trackRuntime(
        new AxonAgentRuntime(dataDir, runtimeCallbacks(), {
          axonBin,
          backend: {
            kind: "soma",
            soma: { endpoint: `http://127.0.0.1:${somaServer.port}`, token },
            models: ["local/m"],
            defaultModel: "local/m",
            defaultThinking: "off",
          },
        }),
      );

      const chatId = await runtime.openChat(agent);
      const submissionId = await runtime.submit(
        agent,
        chatId,
        "Start a coding job",
      );
      const outcome = await runtime.wait(submissionId, agent);
      expect(outcome).toMatchObject({ status: "done" });

      const deadline = Date.now() + 10_000;
      while (toolResults.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(toolResults[1]).toMatch(/^worker: (working|idle)/);

      let listed = await runtime.jobs(agent, "coding");
      while (listed[0]?.status !== "idle" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        listed = await runtime.jobs(agent, "coding");
      }

      expect(listed).toEqual([
        {
          name: "worker",
          conversationId: formatEntryId(agent.id, 2),
          status: "idle",
          model: { provider: agent.provider, model: agent.model },
          usage: expect.any(Object),
        },
      ]);

      const jobHistory = await runtime.jobHistory(agent, "coding", "worker");
      expect(
        jobHistory.messages.some(
          (m) => m.role === "user" && m.content.includes("Run job task"),
        ),
      ).toBe(true);
      expect(
        jobHistory.messages.some(
          (m) => m.role === "assistant" && m.content.includes("Job completed"),
        ),
      ).toBe(true);
    } finally {
      somaServer.stop(true);
    }
  }, 30_000);
});
