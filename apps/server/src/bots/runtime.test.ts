import { describe, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentRuntime } from "./runtime";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { axonTest, say, scriptedAxon } from "../../test/support/runtime";

const agent = (id: string, model = "test-model"): Agent => ({
  id,
  name: id,
  avatar: defaultAvatarDefinition(id),
  description: "",
  instructions: `You are ${id}`,
  memory: "",
  provider: "faux" as any,
  model,
  tools: ["memory"],
  mcpServers: [],
  delegates: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

function models() {
  const each = createModels();
  each.setProvider(
    fauxProvider({ provider: "faux", models: [{ id: "test-model" }] }).provider,
  );

  return each;
}

describe("AgentRuntime", () => {
  axonTest("submits through Axon and reopens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crumble-runtime-"));
    const scripted = scriptedAxon([[say("hello")]]);
    const callbacks = runtimeCallbacks({
      models: models(),
      axon: scripted.axon,
    });
    const a = agent("00000000-0000-4000-8000-000000000001");

    try {
      const rt = new AgentRuntime(dir, callbacks);
      const conversation = await rt.openChat(a);
      const submission = await rt.submit(a, conversation, "hi", "request-1");
      const settled = await rt.wait(submission, a);
      expect(settled.status).toBe("done");
      await rt.close();
      const reopened = new AgentRuntime(dir, callbacks);
      const duplicate = await reopened.submit(
        a,
        conversation,
        "hi",
        "request-1",
      );
      expect(duplicate).toBe(submission);
      expect((await reopened.wait(duplicate, a)).status).toBe("done");
      expect(scripted.launches).toHaveLength(1);
      const snapshot = await reopened.snapshot(a, conversation);
      expect(
        snapshot.messages.map(({ role, content }) => ({ role, content })),
      ).toEqual([
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ]);
      await reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  axonTest("gives each bot only its own memory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crumble-runtime-"));
    const scripted = scriptedAxon();
    const ids = [
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
    ] as const;
    const rt = new AgentRuntime(
      dir,
      runtimeCallbacks({
        models: models(),
        axon: scripted.axon,
        readProfileFile: () => "unrelated store revision",
      }),
    );

    try {
      for (const id of ids) {
        const bot = { ...agent(id), memory: `memory of ${id}` };
        const conversation = await rt.openChat(bot);
        await rt.wait(await rt.submit(bot, conversation, "hi", `r-${id}`), bot);
      }

      expect(
        scripted
          .prompts()
          .map((sent) => ids.filter((id) => sent.includes(`memory of ${id}`))),
      ).toEqual([[ids[0]], [ids[1]]]);
    } finally {
      await rt.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
