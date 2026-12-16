import { existsSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, test } from "bun:test";
import type { JsonValue } from "@earendil-works/chord";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { LOCAL_AXON_BIN } from "../../test/support/local-axon-guest";
import { agentRuntime } from "../../test/support/runtime";
import { until } from "../../test/support/until";
import type { RuntimeSnapshot } from "./runtime";

const axonTest = existsSync(LOCAL_AXON_BIN) ? test : test.skip;

axonTest(
  "a watch delivers one snapshot at a time, so a slow running one never arrives after idle",
  async () => {
    const agent: Agent = {
      ...agentInput.omit({ desktopModel: true }).parse({ name: "Ada" }),
      avatar: defaultAvatarDefinition("ada"),
      memory: "",
      id: crypto.randomUUID(),
      provider: "faux" as never,
      model: "test",
      createdAt: "",
      updatedAt: "",
    };
    const models = createModels();
    models.setProvider(
      fauxProvider({ provider: "faux", models: [{ id: "test" }] }).provider,
    );
    const settings = new Map<string, JsonValue>();
    const runtime = agentRuntime({
      models,
      axon: {
        bin: LOCAL_AXON_BIN,
        agents: new Set([agent.id]),
        settings: {
          get: async (key) => settings.get(key),
          set: async (key, value) => {
            settings.set(key, value);
          },
        },
        scriptedModel: () => ({
          replies: [{ blocks: [{ type: "text", text: "In the cupboard." }] }],
        }),
      },
    });
    const conversation = await runtime.openChat(agent);

    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let held = false;
    let active = 0;
    let most = 0;
    const delivered: Array<RuntimeSnapshot> = [];
    const stop = await runtime.watch(agent, conversation, async (snapshot) => {
      active += 1;
      most = Math.max(most, active);
      if (snapshot.status === "running" && !held) {
        held = true;
        await gate;
      }
      delivered.push(snapshot);
      active -= 1;
    });

    const submissionId = await runtime.submit(
      agent,
      conversation,
      "Where is the tea?",
      "request-tea",
    );
    expect((await runtime.wait(submissionId, agent)).status).toBe("done");
    expect(held).toBe(true);
    open();

    await until(() => {
      const last = delivered.at(-1);
      return (
        active === 0 &&
        last?.status === "idle" &&
        last.messages.at(-1)?.content === "In the cupboard."
      );
    });
    await stop();

    expect(most).toBe(1);
  },
);
