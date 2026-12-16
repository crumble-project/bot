import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Effect, Layer, ManagedRuntime } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import {
  LearnedChangeRepository,
  learnedProfileWriter,
} from "../bot-store/learned-changes";
import { profileFileTools } from "../bots/profile-file-tools";
import { agentInput } from "../contract/agents";
import { conversationIdOf } from "../shared/entry-ids";
import { ProductDatabase } from "../shared/product-database";
import { MAX_TEXT_BYTES, axonToolset } from "./client-tools";

const host = { conversationId: conversationIdOf(1) };
const signal = () => new AbortController().signal;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const tool = (
  name: string,
  execute: ToolRegistration["execute"] = async () => ({
    output: [{ type: "text", text: name }],
  }),
  extra: Partial<ToolRegistration> = {},
): ToolRegistration =>
  defineTool({
    name,
    description: `${name} tool`,
    parameters: Type.Object({ query: Type.String({ minLength: 1 }) }),
    execute,
    ...extra,
  }) as ToolRegistration;

test("declares only allowlisted model tools, as plain JSON Schema with read-only flags", () => {
  const tools = [
    tool("history_search"),
    tool("schedule"),
    tool("react"),
    tool("coding"),
    tool("bash"),
    tool("codemode"),
    tool("read_file"),
    tool("read_file", undefined, { description: "duplicate" }),
    tool("web_search", undefined, { callers: ["tools"] }),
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
    axonToolset(tools, { ...host, env: {} as ExecutionEnv }).declarations.map(
      (each) => each.name,
    ),
  ).toContain("send_file");
});

test("returns a tool's output, or its running output when the result omits it", async () => {
  const toolset = axonToolset(
    [
      tool("history_search", async ({ query }) => ({
        output: [
          { type: "text", text: `found ${query}` },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      })),
      tool("history_read", async (_args, api) => {
        api.output("streamed ");
        api.output(new TextEncoder().encode("bytes"));
        api.diagnostic({ severity: "warn", message: "partial" });
        return {};
      }),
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
    content: [
      { type: "text", text: "streamed bytes" },
      { type: "text", text: "[warn] partial" },
    ],
    is_error: false,
  });
});

test("reports thrown errors, error results, unknown tools, and unsupported api members as errors", async () => {
  const toolset = axonToolset(
    [
      tool("history_search", async () => {
        throw new Error("index unavailable");
      }),
      tool("history_read", async () => ({
        output: [{ type: "text", text: "no such entry" }],
        isError: true,
      })),
      tool("web_search", async (_args, api) => {
        await api.agent(undefined as never);
        return {};
      }),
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
  expect(await toolset.call("web_search", { query: "a" }, signal())).toEqual({
    content: [
      {
        type: "text",
        text: "ToolExecutionApi.agent is unavailable to tools that run on Axon.",
      },
    ],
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
        (_args, _api, context) =>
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

test("edits the bot's memory through the profile file tools", async () => {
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
    await toolset.call("read_file", { path: "SOUL.md", extra: true }, signal()),
  ).toMatchObject({ is_error: true });
});
