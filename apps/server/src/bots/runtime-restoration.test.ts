import { expect, test } from "bun:test";
import { Effect } from "effect";
import { ConversationRepository } from "../bot-store/conversation-repository";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostModels } from "../providers/providers";
import { somaProvider } from "../providers/soma/plugin";
import { AgentRuntime } from "./runtime";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { scriptedSomaServer } from "../../test/support/runtime";
import { Store } from "../../test/support/store";
import { standaloneBots } from "./bots-test-support";

function setup(dir: string, env: NodeJS.ProcessEnv) {
  const models = hostModels(undefined, [{ provider: somaProvider(env) }]);
  return new AgentRuntime(dir, runtimeCallbacks({ models }));
}

const input = {
  name: "Restored",
  description: "",
  instructions: "",
  provider: "soma",
  model: "local/m",
  enabled: true,
  tools: [],
  mcpServers: [],
  delegates: [],
};

test("discovers Soma models before resuming a persisted pending input", async () => {
  using soma = scriptedSomaServer({ env: false });
  const env = { SOMA_URL: soma.url, SOMA_TOKEN: soma.token };
  const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
  const store = new Store(dir);
  const agent = store.createAgent(input);
  const seed = setup(dir, env);
  let restored: AgentRuntime | undefined;
  try {
    const paused = { ...agent, enabled: false };
    const conversation = await seed.openChat(paused);
    const submission = await seed.submit(
      paused,
      conversation,
      "recover this",
      "pending",
    );
    await seed.close();
    restored = setup(dir, env);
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

test("deduplicates Station delivery keys before and after reopening Pi storage", async () => {
  using soma = scriptedSomaServer({ env: false });
  const env = { SOMA_URL: soma.url, SOMA_TOKEN: soma.token };
  const dir = mkdtempSync(join(tmpdir(), "station-receipt-"));
  const store = new Store(dir);
  const agent = store.createAgent(input);
  let runtime = setup(dir, env);
  try {
    const conversation = await runtime.openChat(agent);
    const key = JSON.stringify(["owner", "job", "terminal"]);
    const receipt = await runtime.submit(
      agent,
      conversation,
      "Job completed",
      key,
    );
    await runtime.wait(receipt, agent);
    expect(
      await runtime.submit(agent, conversation, "Job completed", key),
    ).toBe(receipt);
    await runtime.close();
    runtime = setup(dir, env);
    expect(
      await runtime.submit(agent, conversation, "Job completed", key),
    ).toBe(receipt);
    const history = await runtime.history(agent);
    expect(
      history.messages
        .filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual(["Job completed"]);
  } finally {
    await runtime.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("starts a stored Axon chat without a Pi database", async () => {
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
