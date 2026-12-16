import { expect } from "bun:test";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import {
  agentRuntime,
  axonTest,
  scriptedAxon,
} from "../../test/support/runtime";

// Usage comes from the real Axon binary's `state`, with a scripted model
// that reports what each reply used.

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

const reply = (text: string, usage: Record<string, number>) => ({
  blocks: [{ type: "text", text }],
  usage,
});

axonTest(
  "a bot's usage is what Axon reported, counted once across turns that each resume the session",
  async () => {
    const scripted = scriptedAxon([
      [reply("First.", { input: 100, output: 20, cache_read: 5, cost: 0.5 })],
      [reply("Second.", { input: 10, output: 2, cost: 0.25 })],
    ]);
    const runtime = agentRuntime({ axon: scripted.axon });
    const agent = makeAgent();
    const chat = await runtime.openChat(agent);

    // A bot that has not chatted yet used nothing.
    expect(await runtime.usage(agent)).toEqual({
      models: {},
      tools: {},
      complete: true,
    });

    for (const [text, request] of [
      ["Hello", "request-1"],
      ["Again", "request-2"],
    ] as const) {
      const id = await runtime.submit(agent, chat, text, request);
      expect((await runtime.wait(id, agent)).status).toBe("done");
    }

    expect(scripted.launches).toHaveLength(2);
    expect(await runtime.usage(agent)).toEqual({
      models: { "faux/test": { tokens: 137, cost: 0.75 } },
      tools: {},
      complete: true,
    });
  },
);
