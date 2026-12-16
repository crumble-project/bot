import { describe } from "bun:test";
import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Store } from "../../test/support/store";
import { standaloneBots } from "./bots-test-support";
import {
  agentRuntime,
  axonTest,
  contentText,
  say,
  scriptedAxon,
} from "../../test/support/runtime";
import { until } from "../../test/support/until";

const agentId = "00000000-0000-4000-8000-000000000301";

describe("crash recovery", () => {
  axonTest(
    "recovers durable execution and preserves one user turn",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "bot-crash-"));

      const child = Bun.spawn(
        [
          "bun",
          "run",
          `${import.meta.dir}/../../test/fixtures/crash-server.ts`,
        ],
        {
          env: { ...process.env, BOT_CRASH_DIR: dir },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      try {
        const reader = child.stdout.getReader();

        const ready = await Promise.race([
          reader
            .read()
            .then(({ value }) =>
              value ? new TextDecoder().decode(value) : "",
            ),
          new Promise<string>((_, reject) =>
            setTimeout(
              () => reject(new Error("crash fixture timeout")),
              10_000,
            ),
          ),
        ]);

        const metadata = JSON.parse(String(ready).trim()) as {
          agentId: string;
          conversationId: string;
          executionId: string;
        };

        expect(metadata.agentId).toBe(agentId);
        child.kill(9);
        await child.exited;

        const faux = fauxProvider({
          provider: "faux",
          models: [{ id: "crash-model" }],
        });

        const models = createModels();
        models.setProvider(faux.provider);
        const store = new Store(dir);
        const runtime = agentRuntime(
          {
            models,
            axon: scriptedAxon([[say("recovered response")]]).axon,
          },
          { dataDir: dir },
        );
        const service = standaloneBots(store, runtime);
        await service.recover();

        await until(
          () => store.getExecution(metadata.executionId)?.status === "done",
        );

        const snapshot = await runtime.snapshot(
          store.getAgent(agentId)!,
          metadata.conversationId,
        );

        expect(snapshot.messages.map(({ role }) => role)).toEqual([
          "user",
          "assistant",
        ]);
        expect(contentText(snapshot.messages[0]?.content)).toContain(
          "recover this",
        );
        expect(snapshot.messages[1]?.content).toBe("recovered response");

        const second = store.createAgent(
          {
            name: "Second",
            description: "",
            instructions: "",
            provider: "faux" as any,
            model: "crash-model",
            tools: [],
            mcpServers: [],
            delegates: [],
          },
          "00000000-0000-4000-8000-000000000303",
        );

        const firstConversation = await runtime.openChat(
          store.getAgent(agentId)!,
        );

        const secondConversation = await runtime.openChat(second);
        expect(firstConversation).not.toBe(secondConversation);
        await runtime.close();
        store.close();
      } finally {
        if (!child.killed) child.kill(9);
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
