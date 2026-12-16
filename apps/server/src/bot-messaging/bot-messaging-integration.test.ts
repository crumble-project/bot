import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../bots/runtime";
import { Store } from "../../test/support/store";
import { standaloneBots } from "../bots/bots-test-support";
import { coordinationExtension } from "./coordination";
import { standaloneMessaging } from "./bot-messaging-test-support";
import { accessOf, noServices } from "../shared/runner";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import {
  axonTest,
  callTool,
  say,
  scriptedAxon,
} from "../../test/support/runtime";
import { until } from "../../test/support/until";
import type { BotToolGroup } from "../bot-ports/bot-tools";

axonTest.each(["ask_bot", "delegate"] as const)(
  "a real %s turn exposes only the other bot's answer",
  async (tool) => {
    const dir = mkdtempSync(join(tmpdir(), "bot-messaging-e2e-"));
    const sourceId = "00000000-0000-4000-8000-000000000111";
    const targetId = "00000000-0000-4000-8000-000000000112";

    try {
      // The source bot's process starts first, the target's when the
      // source's message reaches it.
      const scripted = scriptedAxon([
        [
          callTool(
            "m1",
            tool,
            tool === "ask_bot"
              ? { recipient: "@Bot2", message: "How do you feel?" }
              : { agentId: targetId, task: "How do you feel?" },
          ),
          say("Bot2 says it feels fine."),
        ],
        [say("I feel fine.")],
      ]);
      const results: Array<string> = [];
      const spied = (group: BotToolGroup): BotToolGroup => ({
        ...group,
        tools: (group.tools ?? []).map((each) => ({
          ...each,
          execute: async (args, call, context) => {
            const result = await each.execute(args, call, context);
            results.push(JSON.stringify(result.output));

            return result;
          },
        })),
      });

      const store = new Store(dir);

      const source = store.createAgent(
        {
          name: "Source",
          description: "",
          instructions: "Ask when needed",
          memory: "private source memory",
          provider: "faux" as any,
          model: "test",
          tools: ["delegate"],
          mcpServers: [],
          delegates: [targetId],
        },
        sourceId,
      );

      store.createAgent(
        {
          name: "Bot2",
          description: "",
          instructions: "Answer honestly",
          provider: "faux" as any,
          model: "test",
          tools: [],
          mcpServers: [],
          delegates: [],
        },
        targetId,
      );
      let service!: ReturnType<typeof standaloneBots<Store>>;

      const runtime = new AgentRuntime(
        dir,
        runtimeCallbacks({
          axon: scripted.axon,
          toolGroups: (agent) => [
            spied(coordinationExtension(agent, standaloneMessaging(service))),
          ],
        }),
      );

      service = standaloneBots(store, runtime);

      const execution = await service.sendChat(
        source.id,
        "Please ask @Bot2",
        "00000000-0000-4000-8000-000000000113",
      );

      await runtime.wait(execution.submissionId!, source);
      await until(() => store.listExecutions(targetId)[0]?.status === "done");
      expect(scripted.launches).toHaveLength(2);
      expect(scripted.prompts()[0]).toContain("private source memory");
      expect(scripted.prompts()[1]).not.toContain("private source memory");
      expect(store.listExecutions(targetId)).toHaveLength(1);
      const targetExecution = store.listExecutions(targetId)[0]!;
      expect(results[0]).toContain(
        tool === "ask_bot" ? "I feel fine." : targetExecution.id,
      );

      const sent = {
        executionId: targetExecution.id,
        fromAgentId: sourceId,
        fromName: "Source",
        toAgentId: targetId,
        toName: "Bot2",
        status: "sent" as const,
      };

      const targetHistory = await runtime.history(store.getAgent(targetId)!);

      const targetInput = targetHistory.messages.find(
        (message) => message.role === "user",
      );

      expect(targetInput?.origin).toEqual({
        kind: "bot",
        agentId: sourceId,
        name: "Source",
      });
      expect(
        targetHistory.messages.filter(
          (message) => message.kind === "bot-message",
        ),
      ).toEqual([]);
      const snapshot = await runtime.snapshot(source, execution.conversationId);
      expect(JSON.stringify(snapshot.messages)).toContain(
        "Bot2 says it feels fine.",
      );

      const messaging = accessOf(standaloneMessaging(service), noServices, [
        "recipients",
      ]);

      const targetChat = await service.chat(targetId);
      let targetChanges = 0;

      const unsubscribeTarget = service.subscribe(targetChat.id, () => {
        targetChanges++;
      });

      const retryRequestId = targetExecution.requestId.replace(
        `delegate:${sourceId}:`,
        "",
      );

      const retried = await messaging.send(source.id, {
        recipient: targetId,
        message: "How do you feel?",
        requestId: retryRequestId,
      });

      expect(retried.executionId).toBe(targetExecution.id);
      expect(targetChanges).toBeGreaterThan(0);
      expect(
        (await runtime.history(store.getAgent(targetId)!)).messages.filter(
          (message) => message.kind === "bot-message",
        ),
      ).toHaveLength(0);
      unsubscribeTarget();

      const answer = await messaging.result(source.id, targetExecution.id, {
        waitMs: 1000,
      });

      expect(answer.response).toEqual(["I feel fine."]);
      const sourceHistory = await runtime.history(source);

      const cards = sourceHistory.messages.filter(
        (message) => message.kind === "bot-message",
      );

      expect(cards).toHaveLength(2);
      expect(
        cards.map((card) => ({
          content: card.content,
          status: card.communication?.status,
        })),
      ).toEqual([
        { content: "How do you feel?", status: "sent" },
        { content: "I feel fine.", status: "done" },
      ]);
      await messaging.result(source.id, targetExecution.id, { waitMs: 1000 });
      expect(
        (await runtime.history(source)).messages.filter(
          (message) => message.kind === "bot-message",
        ),
      ).toHaveLength(2);
      await runtime.close();
      const reopened = new AgentRuntime(
        dir,
        runtimeCallbacks({ axon: scripted.axon }),
      );

      try {
        const persisted = (await reopened.history(source)).messages.filter(
          (message) => message.kind === "bot-message",
        );

        expect(persisted.map((message) => message.id)).toEqual(
          cards.map((message) => message.id),
        );
        expect(persisted.map((message) => message.communication)).toEqual([
          sent,
          {
            executionId: targetExecution.id,
            fromAgentId: targetId,
            fromName: "Bot2",
            toAgentId: sourceId,
            toName: "Source",
            status: "done",
          },
        ]);

        const persistedTarget = (
          await reopened.history(store.getAgent(targetId)!)
        ).messages.filter((message) => message.kind === "bot-message");

        expect(persistedTarget).toEqual([]);
      } finally {
        await reopened.close();
      }

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
