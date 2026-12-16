import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Type } from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import { defineBotTool } from "../bot-ports/bot-tools";
import { HistorySearch } from "./history-search";
import { historySource } from "./history-tools";
import { AgentRuntime } from "../bots/runtime";
import { standaloneBots } from "../bots/bots-test-support";
import { Store } from "../../test/support/store";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import {
  axonTest,
  callTool,
  say,
  scriptedAxon,
} from "../../test/support/runtime";

axonTest(
  "history search finds a turn's reply, written around its tool calls",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-history-active-"));
    const waiting = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const scripted = scriptedAxon([
      [
        {
          blocks: [
            { type: "text", text: "retained sentinel" },
            ...callTool("c1", "list_bots").blocks,
          ],
        },
        say("Finished."),
      ],
    ]);
    const store = new Store(dir);

    const runtime = new AgentRuntime(
      join(dir, "agents"),
      runtimeCallbacks({
        axon: scripted.axon,
        toolGroups: () => [
          {
            name: "probe",
            tools: [
              // A tool Axon is offered, held open while the test reads history.
              defineBotTool({
                name: "list_bots",
                description: "Return a result.",
                parameters: Type.Object({}),
                execute: async () => {
                  waiting.resolve();
                  await finish.promise;

                  return { output: [{ type: "text" as const, text: "Done." }] };
                },
              }),
            ],
          },
        ],
      }),
    );

    const service = standaloneBots(store, runtime);

    try {
      const agent = store.createAgent({
        name: "Ada",
        description: "",
        instructions: "Answer",
        provider: "faux",
        model: "chat",
        tools: [],
        mcpServers: [],
        delegates: [],
      });

      const engine = new HistorySearch(
        historySource(
          runtime,
          store.runtime.runSync(AgentRepository.use(Effect.succeed)),
        ),
      );

      const context = { agentId: agent.id };
      const chat = await runtime.openChat(agent);
      const submission = await runtime.submit(
        agent,
        chat,
        "Run the probe.",
        "probe-1",
      );
      await waiting.promise;
      finish.resolve();
      await runtime.wait(submission, agent);

      const found = await engine.search(context, {
        query: "retained sentinel",
      });
      expect(found.matches).toHaveLength(1);

      const read = await engine.read(context, {
        around: found.matches[0]!.entry,
      });

      // Axon writes a turn's text as one reply, before and after its tool
      // calls, once the turn settles.
      expect(read.messages.map((message) => message.text)).toEqual([
        "Run the probe.",
        "retained sentinel\n\nFinished.",
      ]);
      engine.close();
    } finally {
      finish.resolve();
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
