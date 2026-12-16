import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, spyOn, test } from "bun:test";
import { ChatLogFiles } from "../chat-log/chat-log";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import {
  agentRuntime,
  axonTest,
  closeAgentRuntimes,
  say,
  scriptedAxon,
} from "../../test/support/runtime";
import { formatEntryId } from "../shared/entry-ids";
import { AXON_NOT_CONFIGURED, LEGACY_SUBMISSION, notOnSoma } from "./runtime";
import type { RuntimeCallbacks } from "./runtime";
import type { BotMessageEvent } from "../transcript/transcript";
import { BOT_MESSAGE_ENTRY } from "../transcript/entries";

// A bot's chat from before the move to Axon is its Pi file, which the
// runtime imports into the bot's chat log the first time it opens the log.

const FIXTURES = join(import.meta.dir, "../../test/fixtures/pi-legacy");
const directories: Array<string> = [];

afterEach(async () => {
  await closeAgentRuntimes();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const makeAgent = (provider = "faux"): Agent => ({
  ...agentInput.parse({ name: "Ada" }),
  avatar: defaultAvatarDefinition("ada"),
  memory: "",
  id: crypto.randomUUID(),
  provider: provider as never,
  model: "test",
  createdAt: "",
  updatedAt: "",
});

function dataDir() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-legacy-runtime-"));
  directories.push(directory);

  return directory;
}

// Writes the bot's legacy Pi file from a fixture of the real library.
function legacyChat(dir: string, agent: Agent, fixture: string) {
  const path = join(dir, `${agent.id}.sqlite`);
  const db = new Database(path, { create: true, strict: true });
  db.exec(readFileSync(join(FIXTURES, fixture), "utf8"));
  db.close();

  return path;
}

const fingerprint = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

function open(dir: string, callbacks: Partial<RuntimeCallbacks> = {}) {
  const models = createModels();
  models.setProvider(
    fauxProvider({ provider: "faux", models: [{ id: "test" }] }).provider,
  );

  return agentRuntime({ models, ...callbacks }, { dataDir: dir });
}

const contents = (messages: Array<{ content: string }>) =>
  messages.map((message) => message.content);

const LEGACY_MESSAGES = [
  "What is this?",
  "old upload",
  "Thanks",
  "omit me",
  "replace me",
];

test("a legacy chat is imported once on first open and stays readable without Axon", async () => {
  const dir = dataDir();
  const agent = makeAgent();
  const path = legacyChat(dir, agent, "history.pi.sql");
  const before = fingerprint(path);
  const runtime = open(dir);

  const [first, again] = await Promise.all([
    runtime.history(agent, { limit: 200 }),
    runtime.history(agent, { limit: 200 }),
  ]);
  const chat = await runtime.openChat(agent);

  expect(chat).toBe(formatEntryId(agent.id, 1));
  expect(again).toEqual(first);
  for (const text of LEGACY_MESSAGES) {
    expect(contents(first.messages)).toContain(text);
  }
  const asked = first.messages.find((message) => message.requestId === "r1");
  expect(asked?.entryId).toBe(formatEntryId(agent.id, 9));
  expect(asked?.files).toEqual([
    {
      id: "0d6c1c49-6bd0-4a1d-9d0a-6a0c4bd0b001",
      deleted: true,
    },
  ]);
  expect(
    first.messages.find((message) => message.requestId === "r2")?.replyTo,
  ).toBe("bot:9");
  expect((await runtime.snapshot(agent, chat)).messages).toEqual(
    (await runtime.history(agent, { limit: 50 })).messages,
  );

  await closeAgentRuntimes();
  const reopened = open(dir);
  expect((await reopened.history(agent, { limit: 200 })).messages).toEqual(
    first.messages,
  );
  expect(fingerprint(path)).toBe(before);
});

test("a legacy chat that can't be imported fails the open, and the next open imports it", async () => {
  const dir = dataDir();
  const agent = makeAgent();
  const path = join(dir, `${agent.id}.sqlite`);
  writeFileSync(path, "not a database");
  const runtime = open(dir);

  await expect(runtime.history(agent)).rejects.toThrow();
  await expect(runtime.openChat(agent)).rejects.toThrow();

  rmSync(path);
  legacyChat(dir, agent, "history.pi.sql");

  expect(contents((await runtime.history(agent)).messages)).toContain(
    "What is this?",
  );
});

test("a bot Axon can't run keeps its history and is refused with an explicit error", async () => {
  const dir = dataDir();
  const agent = makeAgent();
  legacyChat(dir, agent, "history.pi.sql");
  const runtime = open(dir);
  const chat = await runtime.openChat(agent);
  const before = (await runtime.history(agent, { limit: 200 })).messages;
  const refused = { _tag: "Unavailable", message: AXON_NOT_CONFIGURED };

  await expect(
    runtime.submit(agent, chat, "Hello", "request-hello"),
  ).rejects.toMatchObject(refused);
  await expect(runtime.wait("axon:request-hello", agent)).rejects.toMatchObject(
    refused,
  );
  expect((await runtime.history(agent, { limit: 200 })).messages).toEqual(
    before,
  );

  await runtime.recordBotMessage(
    agent,
    chat,
    {
      content: "A note from another bot",
      communication: {
        executionId: "execution-1",
        fromAgentId: "other",
        fromName: "Other",
        toAgentId: agent.id,
        toName: agent.name,
        status: "sent",
      },
    } satisfies BotMessageEvent,
    "note-1",
  );
  const newest = await (
    await runtime.chat(agent)
  ).entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT);
  expect(newest.items[0]).toMatchObject({
    kind: BOT_MESSAGE_ENTRY,
    data: { content: "A note from another bot" },
  });
});

axonTest(
  "a bot on a provider other than Soma is refused, and nothing runs",
  async () => {
    const dir = dataDir();
    const agent = makeAgent("openai");
    legacyChat(dir, agent, "history.pi.sql");
    const scripted = scriptedAxon();
    const { scriptedModel: _scripted, ...unscripted } = scripted.axon;
    const runtime = open(dir, { axon: unscripted });
    const chat = await runtime.openChat(agent);
    const before = (await runtime.history(agent, { limit: 200 })).messages;

    await expect(
      runtime.submit(agent, chat, "Hello", "request-hello"),
    ).rejects.toMatchObject({
      _tag: "Unavailable",
      message: notOnSoma(agent),
    });
    expect(notOnSoma(agent)).toBe(
      "Ada uses the openai provider; Crumble runs bots only on Soma models through Axon. Switch Ada to a Soma model in its profile.",
    );
    expect((await runtime.history(agent, { limit: 200 })).messages).toEqual(
      before,
    );
    expect(scripted.launches).toEqual([]);
  },
);

axonTest(
  "a message Pi was answering is never run again, and new turns run on Axon with the legacy chat as context",
  async () => {
    const dir = dataDir();
    const agent = makeAgent();
    legacyChat(dir, agent, "interrupted.pi.sql");
    const scripted = scriptedAxon([[say("Hello from Axon.")]]);
    const runtime = open(dir, { axon: scripted.axon });
    const chat = await runtime.openChat(agent);
    const legacy = { _tag: "Unavailable", message: LEGACY_SUBMISSION };

    // Submission 10 is the input Pi was running when it stopped.
    await expect(runtime.wait("10", agent)).rejects.toMatchObject(legacy);
    await expect(runtime.response(agent, chat, "10")).rejects.toMatchObject(
      legacy,
    );
    expect(scripted.launches).toEqual([]);
    const before = (await runtime.history(agent, { limit: 200 })).messages;
    expect(contents(before)).toContain("start");

    const submissionId = await runtime.submit(
      agent,
      chat,
      "What were we doing?",
      "request-new",
    );
    expect((await runtime.wait(submissionId, agent)).status).toBe("done");
    expect(scripted.launches).toHaveLength(1);

    const after = (await runtime.history(agent, { limit: 200 })).messages;
    expect(after.slice(0, before.length)).toEqual(before);
    expect(contents(after.slice(before.length))).toEqual([
      "What were we doing?",
      "Hello from Axon.",
    ]);
    const sessions = join(dir, "axon", agent.id, "sessions");
    const log = readdirSync(sessions, { recursive: true })
      .map((name) => join(sessions, String(name)))
      .filter((path) => statSync(path).isFile())
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    expect(log).toContain("User: earlier");
    expect(log).toContain("its outcome is unknown");
  },
);

test("deleting a bot removes its chat log and its legacy chat", async () => {
  const dir = dataDir();
  const agent = makeAgent();
  const path = legacyChat(dir, agent, "history.pi.sql");
  const runtime = open(dir);
  await runtime.history(agent);
  const log = join(dir, "chat-log", `${agent.id}.sqlite`);
  expect(existsSync(log)).toBe(true);

  await runtime.deleteAgent(agent.id);

  expect(existsSync(log)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect((await runtime.history(agent)).messages).toEqual([]);
});

test("a deletion cut short after the legacy chat is gone leaves nothing to import again", async () => {
  const dir = dataDir();
  const agent = makeAgent();
  const path = legacyChat(dir, agent, "history.pi.sql");
  writeFileSync(`${path}-journal`, "");
  const runtime = open(dir);
  await runtime.history(agent);
  const failing = spyOn(ChatLogFiles.prototype, "delete").mockRejectedValue(
    new Error("disk gone"),
  );

  try {
    await expect(runtime.deleteAgent(agent.id)).rejects.toThrow("disk gone");
  } finally {
    failing.mockRestore();
  }

  expect(existsSync(path)).toBe(false);
  expect(existsSync(`${path}-journal`)).toBe(false);
  await closeAgentRuntimes();
  await open(dir).deleteAgent(agent.id);
  expect((await open(dir).history(agent)).messages).toEqual([]);
});

test("deleting a bot while its legacy chat is being imported leaves no chat behind", async () => {
  const dir = dataDir();
  const agent = makeAgent();
  const path = legacyChat(dir, agent, "history.pi.sql");
  const runtime = open(dir);

  const opening = runtime.history(agent);
  const deleting = runtime.deleteAgent(agent.id);
  const reopening = runtime.history(agent);
  await Promise.allSettled([opening, deleting]);

  await deleting;
  expect(existsSync(path)).toBe(false);
  expect((await reopening).messages).toEqual([]);
  expect((await runtime.history(agent)).messages).toEqual([]);
});
