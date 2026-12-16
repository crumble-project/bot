import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { Context as ModelContext } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { axonDeliveryEntry } from "../axon/client-tools";
import { startAxon } from "../axon/rpc";
import type { AxonProcess } from "../axon/rpc";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { DESKTOP_SCREENSHOT_TOOL_NAME } from "../contract/tools";
import type { ResolvedFile } from "../files/message-files";
import { hostModels } from "../providers/providers";
import { somaProvider } from "../providers/soma/plugin";
import { startScriptedSomaServer } from "../../test/support/scripted-soma";
import { LOCAL_AXON_BIN } from "../../test/support/local-axon-guest";
import { agentRuntime, closeAgentRuntimes } from "../../test/support/runtime";
import { until } from "../../test/support/until";
import type { AgentRuntime } from "./runtime";
import type { TranscriptMessage } from "../transcript/transcript";

const axonTest = existsSync(LOCAL_AXON_BIN) ? test : test.skip;

const directories: Array<string> = [];

afterEach(async () => {
  await closeAgentRuntimes();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
const STALLED_GUEST = ["/bin/sh", "-c", "while read line; do :; done"];

const text = (value: string) => ({ blocks: [{ type: "text", text: value }] });

const makeAgent = (): Agent => ({
  ...agentInput.parse({ name: "Ada" }),
  avatar: defaultAvatarDefinition("ada"),
  memory: "",
  id: crypto.randomUUID(),
  provider: "faux" as never,
  model: "test",
  createdAt: "",
  updatedAt: "",
});

type Setup = {
  dataDir?: string;
  piAgents?: Set<string>;
  replies?: Array<JsonValue>;
  crashAtTool?: boolean;
};

function setup(options: Setup = {}) {
  const dataDir =
    options.dataDir ?? mkdtempSync(join(tmpdir(), "crumble-engine-switch-"));

  if (!options.dataDir) {
    directories.push(dataDir);
  }

  const settings = new Map<string, JsonValue>();
  const piAgents = options.piAgents ?? new Set<string>();
  const script = { replies: options.replies ?? [text("Hello from Axon.")] };
  const contexts: Array<ModelContext> = [];
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "test", input: ["text", "image"] }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const crash = (axon: AxonProcess) =>
    axon.onNotification((notification) => {
      if (
        notification.type === "event" &&
        notification["kind"] === "tool_start"
      ) {
        axon.kill();
      }
    });

  const runtime = agentRuntime(
    {
      models,
      existingFiles: (_agentId, ids) => Effect.succeed(new Set(ids)),
      axon: {
        bin: LOCAL_AXON_BIN,
        piAgents,
        settings: {
          get: async (key) => settings.get(key),
          set: async (key, value) => {
            settings.set(key, value);
          },
        },
        scriptedModel: () => ({ replies: script.replies }),
        ...(options.crashAtTool && {
          guest: async () => ({ command: STALLED_GUEST, revoke: () => {} }),
          start: async (launch) => {
            const process = await startAxon(launch);
            crash(process);
            return process;
          },
        }),
      },
    },
    { dataDir },
  );

  const piReplies = (...replies: Array<string>) =>
    faux.setResponses(
      replies.map((reply) => (context: ModelContext) => {
        contexts.push(context);
        return fauxAssistantMessage(reply);
      }),
    );

  return { runtime, faux, piAgents, script, contexts, piReplies, dataDir };
}

async function turn(
  runtime: AgentRuntime,
  agent: Agent,
  conversation: string,
  message: string,
  options: Parameters<AgentRuntime["submit"]>[4] = {},
) {
  const requestId = `request-${crypto.randomUUID()}`;
  const submissionId = await runtime.submit(
    agent,
    conversation,
    message,
    requestId,
    options,
  );

  return { submissionId, settled: await runtime.wait(submissionId, agent) };
}

const shown = (messages: Array<TranscriptMessage>) =>
  messages.map(({ role, content }) => [role, content]);

const entryNumber = (message: TranscriptMessage) =>
  Number(message.entryId.split(":").at(-1));

axonTest(
  "a Pi chat moves to Axon with its entry IDs, attachments, and reply targets",
  async () => {
    const f = setup();
    const agent = makeAgent();
    f.piAgents.add(agent.id);
    const chat = await f.runtime.openChat(agent);
    f.piReplies("A cat.");
    const image: ResolvedFile = {
      file: { id: "file-1", name: "cat.png", mimeType: "image/png", size: 4 },
      path: "/files/cat.png",
      content: { kind: "image", data: PNG },
    };
    const asked = await turn(f.runtime, agent, chat, "What is this?", {
      files: [image],
    });
    const root = await f.runtime.chat(agent);
    const screenshot = await root.submit(
      {
        type: "write",
        requestId: "screenshot",
        entry: axonDeliveryEntry(
          { provider: "faux", model: "test" },
          "request-screenshot",
          {
            callId: "s1",
            name: DESKTOP_SCREENSHOT_TOOL_NAME,
            args: {},
            output: [{ type: "image", data: PNG, mimeType: "image/png" }],
            details: undefined,
          },
        ),
      },
      BACKGROUND_CONTEXT,
    );
    await screenshot.wait(BACKGROUND_CONTEXT);

    const before = (await f.runtime.history(agent)).messages;
    const shot = before.find(
      (message) => message.toolName === DESKTOP_SCREENSHOT_TOOL_NAME,
    );
    const reply = before.find((message) => message.content === "A cat.");
    const pixels = await f.runtime.attachment(agent, String(shot?.entryId), 0);
    const quoted = await f.runtime.prepareInput(
      agent,
      "Really?",
      reply?.entryId,
    );

    f.piAgents.delete(agent.id);

    expect(await f.runtime.openChat(agent)).toBe(chat);
    expect((await f.runtime.history(agent)).messages).toEqual(before);
    expect(before.find((message) => message.role === "user")?.files).toEqual([
      image.file,
    ]);
    expect(await f.runtime.attachment(agent, String(shot?.entryId), 0)).toEqual(
      pixels,
    );
    expect(pixels.data.toString("base64")).toBe(PNG);
    expect(
      await f.runtime.prepareInput(agent, "Really?", reply?.entryId),
    ).toEqual(quoted);
    expect(await f.runtime.response(agent, chat, asked.submissionId)).toEqual([
      "A cat.",
    ]);

    const { submissionId } = await turn(f.runtime, agent, chat, "Thanks");
    expect(submissionId.startsWith("axon:")).toBe(true);
    const after = (await f.runtime.history(agent)).messages;
    expect(after.slice(0, before.length)).toEqual(before);
    const added = after.slice(before.length);
    expect(shown(added)).toEqual([
      ["user", "Thanks"],
      ["assistant", "Hello from Axon."],
    ]);
    expect(Math.min(...added.map(entryNumber))).toBeGreaterThan(
      Math.max(...before.map(entryNumber)),
    );

    const newest = await f.runtime.history(agent, { limit: 2 });
    expect(shown(newest.messages)).toEqual(shown(added));
    const older = await f.runtime.history(agent, {
      before: String(newest.oldestEntryId),
    });
    expect(older.messages).toEqual(before);
    expect(f.faux.state.callCount).toBe(1);
  },
);

axonTest(
  "a chat that goes Axon, Pi, Axon, Pi keeps one copy of each turn and never reruns an unsettled one",
  async () => {
    const piAgents = new Set<string>();
    const first = setup({ piAgents });
    const agent = makeAgent();
    const chat = await first.runtime.openChat(agent);
    await turn(first.runtime, agent, chat, "Remember: blue");
    await first.runtime.close();

    const crashed = setup({
      dataDir: first.dataDir,
      piAgents,
      crashAtTool: true,
      replies: [
        {
          blocks: [
            {
              type: "tool_call",
              call_id: "c1",
              name: "bash",
              args: { command: "rm -rf old" },
            },
          ],
        },
        text("never"),
      ],
    });
    const unsettled = await crashed.runtime.submit(
      agent,
      chat,
      "Delete the old folder",
      "request-unsettled",
    );
    await expect(crashed.runtime.wait(unsettled, agent)).rejects.toThrow();
    await crashed.runtime.close();

    piAgents.add(agent.id);
    const pi = setup({ dataDir: first.dataDir, piAgents });
    await expect(pi.runtime.wait(unsettled, agent)).rejects.toThrow(
      /now runs on Pi/,
    );
    expect(pi.faux.state.callCount).toBe(0);
    pi.piReplies("Checking the folder first.");
    await turn(pi.runtime, agent, chat, "Did it work?");

    expect(pi.faux.state.callCount).toBe(1);
    const sent = JSON.stringify(pi.contexts[0]?.messages ?? []);
    expect(sent).toContain("Remember: blue");
    expect(sent).toContain("Hello from Axon.");
    expect(sent).toContain("Delete the old folder");
    expect(sent.split("outcome of this request is unknown")).toHaveLength(2);
    const expected = [
      ["user", "Remember: blue"],
      ["assistant", "Hello from Axon."],
      ["user", "Delete the old folder"],
      ["user", "Did it work?"],
      ["assistant", "Checking the folder first."],
    ];
    expect(shown((await pi.runtime.history(agent)).messages)).toEqual(expected);

    piAgents.delete(agent.id);
    pi.script.replies = [text("Back on Axon.")];
    const recovered = await pi.runtime.wait(unsettled, agent);
    expect("reason" in recovered && recovered.reason).toBe("failed");
    await turn(pi.runtime, agent, chat, "And now?");
    const axonHistory = shown((await pi.runtime.history(agent)).messages);
    expect(axonHistory).toEqual([
      ...expected,
      ["user", "And now?"],
      ["assistant", "Back on Axon."],
    ]);

    piAgents.add(agent.id);
    expect(shown((await pi.runtime.history(agent)).messages)).toEqual(
      axonHistory,
    );
    expect(pi.faux.state.callCount).toBe(1);
  },
);

axonTest(
  "the bot moves only when the engine it leaves has nothing running",
  async () => {
    const f = setup();
    const agent = makeAgent();
    f.piAgents.add(agent.id);
    const chat = await f.runtime.openChat(agent);
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    f.faux.setResponses([
      async () => {
        started.resolve();
        await release.promise;
        return fauxAssistantMessage("Pi finished.");
      },
    ]);
    const running = f.runtime.submit(agent, chat, "Slow one", "request-slow");
    const submissionId = await running;
    await started.promise;

    f.piAgents.delete(agent.id);
    await expect(
      f.runtime.submit(agent, chat, "Now on Axon", "request-axon"),
    ).rejects.toThrow(/still answering on Pi/);

    f.piAgents.add(agent.id);
    release.resolve();
    expect((await f.runtime.wait(submissionId, agent)).status).toBe("done");

    f.piAgents.delete(agent.id);
    await turn(f.runtime, agent, chat, "Now on Axon");
    expect(shown((await f.runtime.history(agent)).messages)).toEqual([
      ["user", "Slow one"],
      ["assistant", "Pi finished."],
      ["user", "Now on Axon"],
      ["assistant", "Hello from Axon."],
    ]);
  },
);

axonTest(
  "after a restart, a Pi turn left unfinished runs to its end on Pi before the bot moves to Axon",
  async () => {
    const streams = { live: 0 };
    const stalled = startScriptedSomaServer({
      token: "token",
      replyDelayMs: 60_000,
      replies: [{ blocks: [{ type: "text", text: "too late" }] }],
    });
    const live = startScriptedSomaServer({
      token: "token",
      onStream: () => streams.live++,
      replies: [{ blocks: [{ type: "text", text: "Booked." }] }],
    });
    const somaModels = (url: string) =>
      hostModels(undefined, [
        { provider: somaProvider({ SOMA_URL: url, SOMA_TOKEN: "token" }) },
      ]);

    try {
      const dataDir = mkdtempSync(join(tmpdir(), "crumble-engine-switch-"));
      directories.push(dataDir);
      const agent = { ...makeAgent(), provider: "soma", model: "local/m" };
      const seed = agentRuntime(
        { models: somaModels(stalled.url) },
        { dataDir },
      );
      const chat = await seed.openChat(agent as Agent);
      await seed.submit(
        agent as Agent,
        chat,
        "Book the table",
        "request-pending",
      );
      await until(
        async () =>
          (await seed.snapshot(agent as Agent, chat)).status === "running",
      );
      await seed.close();

      const settings = new Map<string, JsonValue>();
      const restored = agentRuntime(
        {
          models: somaModels(live.url),
          axon: {
            bin: LOCAL_AXON_BIN,
            settings: {
              get: async (key) => settings.get(key),
              set: async (key, value) => {
                settings.set(key, value);
              },
            },
            scriptedModel: () => ({ replies: [text("On Axon now.")] }),
          },
        },
        { dataDir },
      );
      await expect(
        restored.submit(agent as Agent, chat, "Is it booked?", "request-axon"),
      ).rejects.toThrow(/still answering on Pi/);
      await until(() => streams.live === 1);
      await until(() =>
        restored.chat(agent as Agent).then(Boolean, () => false),
      );

      const { submissionId } = await turn(
        restored,
        agent as Agent,
        chat,
        "Is it booked?",
      );
      expect(submissionId.startsWith("axon:")).toBe(true);
      expect(shown((await restored.history(agent as Agent)).messages)).toEqual([
        ["user", "Book the table"],
        ["assistant", "Booked."],
        ["user", "Is it booked?"],
        ["assistant", "On Axon now."],
      ]);
      expect(streams.live).toBe(1);
    } finally {
      stalled[Symbol.dispose]();
      live[Symbol.dispose]();
    }
  },
);

axonTest(
  "after a restart, work queued in a Pi side conversation keeps the bot on Pi until it finishes",
  async () => {
    const piAgents = new Set<string>();
    const first = setup({ piAgents });
    const agent = makeAgent();
    piAgents.add(agent.id);
    const chat = await first.runtime.openChat(agent);
    first.piReplies("Hi from Pi.");
    await turn(first.runtime, agent, chat, "Hello");
    await first.runtime.close();

    const storage = await openNodeSqliteStorage(
      join(first.dataDir, `${agent.id}.sqlite`),
    );
    const pi = await Harness.open(
      storage,
      { models: createModels(), registry: createRegistry() },
      BACKGROUND_CONTEXT,
    );
    try {
      const side = await pi.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "faux", modelId: "test" } },
        },
        BACKGROUND_CONTEXT,
      );
      await side.submit(
        { type: "input", content: "Side question", requestId: "side" },
        BACKGROUND_CONTEXT,
      );
    } finally {
      await pi.close(BACKGROUND_CONTEXT);
    }

    piAgents.delete(agent.id);
    const restored = setup({ dataDir: first.dataDir, piAgents });
    restored.piReplies("Side answer.");
    await expect(restored.runtime.chat(agent)).rejects.toThrow(
      /still answering on Pi/,
    );
    await until(() => restored.runtime.chat(agent).then(Boolean, () => false));
    expect(restored.faux.state.callCount).toBe(1);

    const { submissionId } = await turn(restored.runtime, agent, chat, "Again");
    expect(submissionId.startsWith("axon:")).toBe(true);
    expect(shown((await restored.runtime.history(agent)).messages)).toEqual([
      ["user", "Hello"],
      ["assistant", "Hi from Pi."],
      ["user", "Again"],
      ["assistant", "Hello from Axon."],
    ]);
  },
);

axonTest("deleting an Axon bot removes its chat log", async () => {
  const f = setup();
  const agent = makeAgent();
  const chat = await f.runtime.openChat(agent);
  await turn(f.runtime, agent, chat, "Hello");
  const file = join(f.dataDir, "chat-log", `${agent.id}.sqlite`);
  expect(existsSync(file)).toBe(true);

  await f.runtime.deleteAgent(agent.id);

  expect(existsSync(file)).toBe(false);
  expect(shown((await f.runtime.history(agent)).messages)).toEqual([]);
});
