import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { Effect, Layer, ManagedRuntime } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import {
  LearnedChangeRepository,
  learnedProfileWriter,
} from "../bot-store/learned-changes";
import { defineBotTool } from "../bot-ports/bot-tools";
import type { BotTool } from "../bot-ports/bot-tools";
import { coordinationExtension } from "../bot-messaging/coordination";
import type { BotMessaging } from "../bot-messaging/bot-messaging";
import { readProfile } from "../bot-store/profile-folder";
import { profileFileTools } from "../bots/profile-file-tools";
import { reactionExtension } from "../bots/reaction";
import { agentInput } from "../contract/agents";
import { conversationIdOf } from "../shared/entry-ids";
import { ProductDatabase } from "../shared/product-database";
import { scriptedGuest } from "../../test/fixtures/scripted-guest";
import { computerUseTool } from "../bot-desktop/computer-use";
import type { DesktopTurn } from "../bot-desktop/computer-use";
import type { WorkspaceEnv } from "../workspaces/workspace-env";
import { AXON_TOOL_ENTRY } from "../transcript/entries";
import {
  MAX_TEXT_BYTES,
  axonDeliver,
  axonToolRequest,
  axonToolset,
} from "./client-tools";
import type { AxonDelivery } from "./client-tools";

const host = { conversationId: conversationIdOf(1) };
const signal = () => new AbortController().signal;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const parameters = Type.Object({ query: Type.String({ minLength: 1 }) });

const tool = (
  name: string,
  execute: BotTool<typeof parameters>["execute"] = async () => ({
    output: [{ type: "text", text: name }],
  }),
  extra: Partial<BotTool<typeof parameters>> = {},
): BotTool =>
  defineBotTool({
    name,
    description: `${name} tool`,
    parameters,
    execute,
    ...extra,
  }) as BotTool;

test("declares only Crumble tools with a policy, as plain JSON Schema with read-only flags", () => {
  const tools = [
    tool("history_search"),
    tool("schedule"),
    tool("coding"),
    tool("bash"),
    tool("codemode"),
    tool("read_file"),
    tool("read_file", undefined, { description: "duplicate" }),
    tool("web_search"),
    tool("send_file"),
    tool("mcp_12345678_list_issues"),
  ];

  const { declarations } = axonToolset(tools, host);

  expect(declarations).toEqual([
    {
      name: "history_search",
      description: "history_search tool",
      parameters: {
        type: "object",
        properties: { query: { type: "string", minLength: 1 } },
        required: ["query"],
      },
      read_only: true,
    },
    expect.objectContaining({ name: "schedule", read_only: false }),
    expect.objectContaining({
      name: "read_file",
      description: "read_file tool",
      read_only: true,
    }),
    expect.objectContaining({ name: "web_search", read_only: true }),
    expect.objectContaining({
      name: "mcp_12345678_list_issues",
      read_only: false,
    }),
  ]);
  expect(
    declarations.flatMap((each) =>
      Object.getOwnPropertySymbols(each.parameters),
    ),
  ).toEqual([]);
  expect(
    axonToolset(tools, {
      ...host,
      env: {} as WorkspaceEnv,
      deliver: async () => {},
    }).declarations.map((each) => each.name),
  ).toContain("send_file");
});

test("offers send_file and desktop_screenshot only when the chat can show their result", () => {
  const tools = [tool("send_file"), tool("desktop_screenshot")];
  const names = (extra: Partial<Parameters<typeof axonToolset>[1]>) =>
    axonToolset(tools, { ...host, ...extra }).declarations.map(
      ({ name, read_only }) => [name, read_only],
    );
  const deliver = async () => {};

  expect(names({ env: {} as WorkspaceEnv })).toEqual([]);
  expect(names({ deliver })).toEqual([["desktop_screenshot", false]]);
  expect(names({ env: {} as WorkspaceEnv, deliver })).toEqual([
    ["send_file", false],
    ["desktop_screenshot", false],
  ]);
});

test("offers computer_use only on the owner's turns with the bot's workspace, as a writing tool", async () => {
  const tools: Array<BotTool> = [computerUseTool()];
  const env = {} as WorkspaceEnv;

  expect(axonToolset(tools, { ...host, owner: true }).declarations).toEqual([]);
  expect(
    axonToolset(tools, {
      ...host,
      env,
      owner: true,
    }).declarations.map(({ name, read_only }) => [name, read_only]),
  ).toEqual([["computer_use", false]]);

  for (const owner of [false, undefined]) {
    const untrusted = axonToolset(tools, { ...host, env, owner });

    expect(untrusted.declarations).toEqual([]);
    expect(
      await untrusted.call("computer_use", { tool: "list_windows" }, signal()),
    ).toEqual({
      content: [{ type: "text", text: "Tool computer_use is not available." }],
      is_error: true,
    });
  }
});

test("computer_use drives the desktop only after it starts each turn", async () => {
  const guest = scriptedGuest({ list_windows: [{ windows: [] }] });
  const events: Array<string> = [];
  let next: () => Promise<DesktopTurn> = async () => ({
    release: () => events.push("released"),
  });
  const toolset = axonToolset(
    [
      computerUseTool({
        begin: async () => {
          events.push("begin");

          return next();
        },
      }),
    ],
    { ...host, env: guest.shell as WorkspaceEnv, owner: true },
  );
  const listWindows = () =>
    toolset.call("computer_use", { tool: "list_windows" }, signal(), "c1");

  expect(await listWindows()).toMatchObject({ is_error: false });
  expect(guest.calls.map((each) => each.tool)).toEqual(["list_windows"]);
  expect(events).toEqual(["begin", "released"]);

  next = async () => {
    throw new Error("no desktop image");
  };
  expect(await listWindows()).toEqual({
    content: [
      {
        type: "text",
        text: "The bot desktop could not start: no desktop image",
      },
    ],
    is_error: true,
  });
  expect(guest.calls).toHaveLength(1);
  expect(events.filter((each) => each === "released")).toHaveLength(1);
});

test("a delivered tool's successful result goes to the chat once, under its Axon call ID", async () => {
  const delivered: Array<AxonDelivery> = [];
  let refuse = false;
  const toolset = axonToolset(
    [
      tool("desktop_screenshot", async () =>
        refuse
          ? {
              output: [{ type: "text", text: "not running" }],
              isError: true,
            }
          : {
              output: [
                { type: "text", text: "Shown to the owner." },
                { type: "image", data: "AAAA", mimeType: "image/jpeg" },
              ],
              details: { mimeType: "image/jpeg", size: 3 },
            },
      ),
      tool("history_search"),
    ],
    {
      ...host,
      deliver: async (delivery) => {
        delivered.push(delivery);
      },
    },
  );

  expect(
    await toolset.call("desktop_screenshot", { query: "q" }, signal(), "c1"),
  ).toEqual({
    content: [
      { type: "text", text: "Shown to the owner." },
      { type: "image", name: "image-1.jpg", data: "AAAA" },
    ],
    is_error: false,
  });
  expect(delivered).toEqual([
    {
      callId: "c1",
      name: "desktop_screenshot",
      args: { query: "q" },
      output: [
        { type: "text", text: "Shown to the owner." },
        { type: "image", data: "AAAA", mimeType: "image/jpeg" },
      ],
      details: { mimeType: "image/jpeg", size: 3 },
    },
  ]);

  await toolset.call("history_search", { query: "q" }, signal(), "c2");
  refuse = true;
  expect(
    await toolset.call("desktop_screenshot", { query: "q" }, signal(), "c3"),
  ).toMatchObject({ is_error: true });
  expect(delivered).toHaveLength(1);

  refuse = false;
  await toolset.call("desktop_screenshot", { query: "q" }, signal());
  await toolset.call("desktop_screenshot", { query: "q" }, signal());
  const generated = delivered.slice(1).map((each) => each.callId);
  expect(new Set(generated).size).toBe(2);
  expect(generated).not.toContain("c1");
});

test("a result the chat could not save tells the model not to run the tool again", async () => {
  const toolset = axonToolset(
    [
      tool("send_file", async () => ({
        output: [{ type: "text", text: "File sent." }],
        details: { id: "f" },
      })),
    ],
    {
      ...host,
      env: {} as WorkspaceEnv,
      deliver: async () => {
        throw new Error("disk full");
      },
    },
  );

  expect(
    await toolset.call("send_file", { query: "report.txt" }, signal(), "c1"),
  ).toEqual({
    content: [
      {
        type: "text",
        text: "send_file ran, but the chat could not show the result: disk full. Tell the owner instead of calling send_file again.",
      },
    ],
    is_error: true,
  });
});

test("writes a delivery as one Pi entry holding a matching tool call and result", async () => {
  const writes: Array<unknown> = [];
  let status = "done";
  const conversation = {
    submit: async (draft: unknown) => {
      writes.push(draft);
      return { wait: async () => ({ status }) };
    },
  } as unknown as Parameters<typeof axonDeliver>[0];
  const deliver = axonDeliver(
    conversation,
    { provider: "soma", model: "m" },
    "request-1",
  );
  const delivery: AxonDelivery = {
    callId: "call:1",
    name: "send_file",
    args: { path: "report.txt" },
    output: [{ type: "text", text: "File sent." }],
    details: { id: "f", name: "report.txt" },
  };

  await deliver(delivery);

  expect(writes).toEqual([
    {
      type: "write",
      requestId: axonToolRequest("request-1", "call:1"),
      entry: {
        kind: AXON_TOOL_ENTRY,
        data: { requestId: "request-1", engine: "axon" },
        model: [
          expect.objectContaining({
            role: "assistant",
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                id: "axon_call_1",
                name: "send_file",
                arguments: { path: "report.txt" },
              },
            ],
          }),
          expect.objectContaining({
            role: "toolResult",
            toolCallId: "axon_call_1",
            toolName: "send_file",
            content: [{ type: "text", text: "File sent." }],
            details: { id: "f", name: "report.txt" },
            isError: false,
          }),
        ],
      },
    },
  ]);

  status = "unanswered";
  await expect(deliver(delivery)).rejects.toThrow("the chat did not save it");
});

test("returns a tool's output, or says it had none", async () => {
  const toolset = axonToolset(
    [
      tool("history_search", async ({ query }) => ({
        output: [
          { type: "text", text: `found ${query}` },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      })),
      tool("history_read", async () => ({})),
    ],
    host,
  );

  expect(
    await toolset.call("history_search", { query: "tea" }, signal()),
  ).toEqual({
    content: [
      { type: "text", text: "found tea" },
      { type: "image", name: "image-1.png", data: "AAAA" },
    ],
    is_error: false,
  });
  expect(await toolset.call("history_read", { query: "x" }, signal())).toEqual({
    content: [{ type: "text", text: "(no output)" }],
    is_error: false,
  });
});

test("reports thrown errors, error results, and unknown tools as errors", async () => {
  const toolset = axonToolset(
    [
      tool("history_search", async () => {
        throw new Error("index unavailable");
      }),
      tool("history_read", async () => ({
        output: [{ type: "text", text: "no such entry" }],
        isError: true,
      })),
    ],
    host,
  );

  expect(
    await toolset.call("history_search", { query: "a" }, signal()),
  ).toEqual({
    content: [{ type: "text", text: "index unavailable" }],
    is_error: true,
  });
  expect(await toolset.call("history_read", { query: "a" }, signal())).toEqual({
    content: [{ type: "text", text: "no such entry" }],
    is_error: true,
  });
  expect(await toolset.call("react", {}, signal())).toEqual({
    content: [{ type: "text", text: "Tool react is not available." }],
    is_error: true,
  });
});

test("rejects invalid arguments before execution and applies the tool's repair", async () => {
  const seen: Array<unknown> = [];
  const toolset = axonToolset(
    [
      tool(
        "history_search",
        async (args) => {
          seen.push(args);
          return { output: [] };
        },
        {
          prepareArguments: (args) =>
            typeof args === "string" ? { query: args } : (args as never),
        },
      ),
    ],
    host,
  );

  const invalid = await toolset.call("history_search", { query: "" }, signal());
  expect(invalid.is_error).toBe(true);
  expect(invalid.content[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining("Invalid arguments for history_search"),
  });
  expect(await toolset.call("history_search", [1], signal())).toMatchObject({
    is_error: true,
  });
  expect(seen).toEqual([]);

  expect(await toolset.call("history_search", "tea", signal())).toEqual({
    content: [{ type: "text", text: "(no output)" }],
    is_error: false,
  });
  expect(seen).toEqual([{ query: "tea" }]);
});

test("cancels a running call when its signal aborts and passes the abort to the tool", async () => {
  let toolSignal: AbortSignal | undefined;
  const toolset = axonToolset(
    [
      tool(
        "web_search",
        (_args, _call, context) =>
          new Promise(() => {
            toolSignal = context.abortSignal;
          }),
      ),
    ],
    host,
  );
  const controller = new AbortController();

  const pending = toolset.call("web_search", { query: "a" }, controller.signal);
  controller.abort();

  expect(await pending).toEqual({
    content: [{ type: "text", text: "The tool call was cancelled." }],
    is_error: true,
  });
  expect(toolSignal?.aborted).toBe(true);
});

test("caps text at 1 MiB without splitting a character", async () => {
  const toolset = axonToolset(
    [
      tool("web_extract", async () => ({
        output: [
          { type: "text", text: "é".repeat(MAX_TEXT_BYTES) },
          { type: "text", text: "dropped" },
        ],
      })),
    ],
    host,
  );

  const { content } = await toolset.call(
    "web_extract",
    { query: "a" },
    signal(),
  );

  expect(content).toHaveLength(1);
  const text = content[0]?.type === "text" ? content[0].text : "";
  expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
    MAX_TEXT_BYTES,
  );
  expect(text).toEndWith("[Output truncated at 1 MiB.]");
  expect(text).not.toContain("�");
});

test("edits the bot's memory and avatar on disk through the profile file tools", async () => {
  const directory = mkdtempSync(join(tmpdir(), "axon-client-tools-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const runtime = ManagedRuntime.make(
    Layer.merge(
      AgentRepository.layer(directory),
      LearnedChangeRepository.layer,
    ).pipe(Layer.provideMerge(ProductDatabase.layer(directory))),
  );
  cleanups.push(() => runtime.dispose());
  const repo = await runtime.runPromise(AgentRepository);
  const writeProfile = learnedProfileWriter(
    repo,
    await runtime.runPromise(LearnedChangeRepository),
  );
  const agent = await runtime.runPromise(
    repo.create(
      agentInput.parse({ name: "Aster", memory: "Likes tea.\n" }),
      "self",
    ),
  );
  const tools = profileFileTools(agent, {
    currentAgent: (snapshot) => runtime.runSync(repo.get(snapshot.id)),
    readProfileFile: (id, path) =>
      runtime.runSync(repo.readProfileFile(id, path)),
    writeProfile: (id, patch, expected, by) =>
      runtime.runPromise(
        writeProfile(id, patch, expected, by).pipe(Effect.orDie),
      ),
  });
  const toolset = axonToolset(tools, host);

  expect(
    toolset.declarations.map(({ name, read_only }) => [name, read_only]),
  ).toEqual([
    ["read_file", true],
    ["write_file", false],
    ["edit_file", false],
  ]);
  expect(
    await toolset.call(
      "edit_file",
      { path: "MEMORY.md", oldText: "tea", newText: "coffee" },
      signal(),
    ),
  ).toEqual({
    content: [{ type: "text", text: "Saved MEMORY.md" }],
    is_error: false,
  });
  expect(runtime.runSync(repo.get(agent.id))?.memory).toBe("Likes coffee.\n");
  expect(
    await toolset.call(
      "write_file",
      {
        path: "avatar.json",
        content: JSON.stringify({ ...agent.avatar, color: "#123456" }),
      },
      signal(),
    ),
  ).toEqual({
    content: [{ type: "text", text: "Saved avatar.json" }],
    is_error: false,
  });
  const onDisk = readProfile(join(directory, "profiles"), agent.id);
  expect(onDisk.avatar).toEqual({ ...agent.avatar, color: "#123456" });
  expect(onDisk.memory).toBe("Likes coffee.\n");
  expect(
    JSON.parse(
      (
        await toolset.call("read_file", { path: "avatar.json" }, signal())
      ).content
        .map((each) => (each.type === "text" ? each.text : ""))
        .join(""),
    ).color,
  ).toBe("#123456");
  expect(
    await toolset.call("read_file", { path: "SOUL.md", extra: true }, signal()),
  ).toMatchObject({ is_error: true });
});

test("offers every Crumble tool on an owner's turn, and withholds workspace and owner tools from turns without them", () => {
  const names = [
    "read_file",
    "write_file",
    "history_search",
    "web_search",
    "event_payload",
    "list_bots",
    "delegation_status",
    "delegate",
    "ask_bot",
    "schedule",
    "react",
    "show",
    "mark_question",
    "request_credential",
    "request_login",
    "request_bot",
    "desktop_screenshot",
    "send_file",
    "workspace_packages",
    "computer_use",
    "mcp_12345678_list_issues",
  ];
  const tools = names.map((name) => tool(name));
  const offered = (extra: Partial<Parameters<typeof axonToolset>[1]>) =>
    axonToolset(tools, { ...host, ...extra }).declarations.map(
      ({ name, read_only }) => [name, read_only],
    );
  const deliver = async () => {};

  expect(offered({ env: {} as WorkspaceEnv, deliver, owner: true })).toEqual([
    ["read_file", true],
    ["write_file", false],
    ["history_search", true],
    ["web_search", true],
    ["event_payload", true],
    ["list_bots", true],
    ["delegation_status", true],
    ["delegate", false],
    ["ask_bot", false],
    ["schedule", false],
    ["react", false],
    ["show", false],
    ["mark_question", false],
    ["request_credential", false],
    ["request_login", false],
    ["request_bot", false],
    ["desktop_screenshot", false],
    ["send_file", false],
    ["workspace_packages", false],
    ["computer_use", false],
    ["mcp_12345678_list_issues", false],
  ]);
  expect(
    offered({ deliver, owner: true })
      .map(([name]) => name)
      .filter((name) =>
        ["send_file", "workspace_packages", "computer_use"].includes(
          String(name),
        ),
      ),
  ).toEqual([]);
  expect(
    offered({ env: {} as WorkspaceEnv, deliver }).map(([name]) => name),
  ).not.toContain("computer_use");
  expect(offered({ env: {} as WorkspaceEnv }).map(([name]) => name)).toEqual(
    names.filter(
      (name) =>
        ![
          "react",
          "show",
          "mark_question",
          "request_credential",
          "request_login",
          "request_bot",
          "desktop_screenshot",
          "send_file",
          "computer_use",
        ].includes(name),
    ),
  );
});

test("a reaction goes to the chat with its emoji, and tells the model to end its turn", async () => {
  const delivered: Array<AxonDelivery> = [];
  const toolset = axonToolset(reactionExtension().tools ?? [], {
    ...host,
    deliver: async (delivery) => {
      delivered.push(delivery);
    },
  });

  expect(await toolset.call("react", { emoji: "👍" }, signal(), "c1")).toEqual({
    content: [
      {
        type: "text",
        text: "Reacted. End your turn now, without writing a reply.",
      },
    ],
    is_error: false,
  });
  expect(delivered).toEqual([
    {
      callId: "c1",
      name: "react",
      args: { emoji: "👍" },
      output: [
        {
          type: "text",
          text: "Reacted. End your turn now, without writing a reply.",
        },
      ],
      details: { emoji: "👍" },
    },
  ]);

  expect(
    await toolset.call("react", { emoji: "two words" }, signal(), "c2"),
  ).toMatchObject({ is_error: true });
  expect(delivered).toHaveLength(1);
});

test("delegate sends its task once per Axon call, keyed by the call ID", async () => {
  const sent: Array<{ recipient: string; requestId: string }> = [];
  const messaging = {
    send: (_agentId: string, input: { recipient: string; requestId: string }) =>
      Effect.sync(() => {
        sent.push({ recipient: input.recipient, requestId: input.requestId });

        return {
          executionId: `run-${input.requestId}`,
          agentId: input.recipient,
          agent: "Helper",
          status: "queued",
        };
      }),
  } as unknown as BotMessaging["Service"];
  const agent = { id: "bot-1" } as Parameters<typeof coordinationExtension>[0];
  const toolset = axonToolset(
    coordinationExtension(agent, messaging).tools ?? [],
    host,
  );
  const delegate = (callId: string) =>
    toolset.call(
      "delegate",
      { agentId: "bot-2", task: "Summarize the report." },
      signal(),
      callId,
    );

  expect(await delegate("axon-call-7")).toEqual({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          executionId: "run-axon-call-7",
          agentId: "bot-2",
          agent: "Helper",
          status: "queued",
        }),
      },
    ],
    is_error: false,
  });
  await delegate("axon-call-7");
  await delegate("axon-call-8");

  expect(sent).toEqual([
    { recipient: "bot-2", requestId: "axon-call-7" },
    { recipient: "bot-2", requestId: "axon-call-7" },
    { recipient: "bot-2", requestId: "axon-call-8" },
  ]);
});
