import { expect } from "bun:test";
import type { JsonValue } from "@earendil-works/chord";
import { Effect } from "effect";
import { ConversationRepository } from "../bot-store/conversation-repository";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostModels } from "../providers/providers";
import { somaProvider } from "../providers/soma/plugin";
import { AgentRuntime } from "./runtime";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { LOCAL_AXON_BIN } from "../../test/support/local-axon-guest";
import {
  axonTest as test,
  scriptedSomaServer,
} from "../../test/support/runtime";
import { Store } from "../../test/support/store";
import { standaloneBots } from "./bots-test-support";

function setup(
  dir: string,
  env: NodeJS.ProcessEnv,
  settings = new Map<string, JsonValue>(),
) {
  const models = hostModels(undefined, [{ provider: somaProvider(env) }]);
  return new AgentRuntime(
    dir,
    runtimeCallbacks({
      models,
      axon: {
        bin: LOCAL_AXON_BIN,
        settings: {
          get: async (key) => settings.get(key),
          set: async (key, value) => {
            settings.set(key, value);
          },
        },
      },
    }),
  );
}

const input = {
  name: "Restored",
  description: "",
  instructions: "",
  provider: "soma",
  model: "local/m",
  tools: [],
  mcpServers: [],
  delegates: [],
};

test("a turn cut off by a restart resumes on the Soma server configured now", async () => {
  using stalled = scriptedSomaServer({ env: false, replyDelayMs: 60_000 });
  using soma = scriptedSomaServer({ env: false });
  const env = { SOMA_URL: soma.url, SOMA_TOKEN: soma.token };
  const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
  const store = new Store(dir);
  const agent = store.createAgent(input);
  const settings = new Map<string, JsonValue>();
  const seed = setup(
    dir,
    { SOMA_URL: stalled.url, SOMA_TOKEN: stalled.token },
    settings,
  );
  let restored: AgentRuntime | undefined;
  try {
    const conversation = await seed.openChat(agent);
    const submission = await seed.submit(
      agent,
      conversation,
      "recover this",
      "pending",
    );
    await seed.close();
    restored = setup(dir, env, settings);
    const settled = await restored.wait(submission, agent);
    expect(settled.status).toBe("done");
    const snapshot = await restored.snapshot(agent, conversation);
    expect(
      snapshot.messages.map(({ role, content }) => ({ role, content })),
    ).toEqual([
      { role: "user", content: "recover this" },
      { role: "assistant", content: "ok" },
    ]);
  } finally {
    await seed.close();
    await restored?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("starts a stored chat without a legacy chat file", async () => {
  using soma = scriptedSomaServer({ env: false });
  const dir = mkdtempSync(join(tmpdir(), "axon-to-pi-"));
  const store = new Store(dir);
  const agent = store.createAgent(input);
  const conversation = store.run(
    Effect.flatMap(ConversationRepository, (repository) =>
      repository.create(
        { agentId: agent.id, title: agent.name, chat: true },
        `${agent.id}:1`,
      ),
    ),
  );
  const runtime = setup(dir, { SOMA_URL: soma.url, SOMA_TOKEN: soma.token });
  const bots = standaloneBots(store, runtime);
  try {
    expect(existsSync(join(dir, `${agent.id}.sqlite`))).toBe(false);
    await bots.recover();
    const opened = await bots.chat(agent.id);
    expect(opened.id).toBe(conversation.id);
    const before = await bots.chatSnapshot(agent.id);
    expect(before.messages).toEqual([]);
    const execution = await bots.send(
      conversation.id,
      "hello",
      "axon-first-pi",
    );
    await runtime.wait(execution.submissionId!, agent);
    const after = await bots.chatSnapshot(agent.id);
    expect(after.messages.map(({ content }) => content)).toEqual([
      "hello",
      "ok",
    ]);
  } finally {
    await runtime.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
