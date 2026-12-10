import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createModels, Type, type Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { stationReporter } from "./bot-messaging";
import type { StationReporter } from "../jobs/station-tools";
import { delegationRequest } from "../shared/request-ids";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AgentRuntime } from "../bots/runtime";
import { Store } from "../../test/support/store";
import { standaloneBots } from "../bots/bots-test-support";
import { coordinationExtension } from "./coordination";
import { standaloneMessaging } from "./bot-messaging-test-support";
import { accessOf, noServices } from "../shared/runner";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";

test.each(["ask_bot", "delegate"] as const)(
  "a real %s turn exposes only the other bot's answer",
  async (tool) => {
    const dir = mkdtempSync(join(tmpdir(), "bot-messaging-e2e-"));
    const sourceId = "00000000-0000-4000-8000-000000000111";
    const targetId = "00000000-0000-4000-8000-000000000112";

    try {
      const sourceFaux = fauxProvider({
        provider: "faux-source",
        models: [{ id: "test" }],
      });

      sourceFaux.setResponses([
        (context) => {
          expect(JSON.stringify(context.messages)).toContain(
            "private source memory",
          );

          return fauxAssistantMessage(
            fauxToolCall(
              tool,
              tool === "ask_bot"
                ? {
                    recipient: "@Bot2",
                    message: "How do you feel?",
                  }
                : {
                    agentId: targetId,
                    task: "How do you feel?",
                  },
            ),
            { stopReason: "toolUse" },
          );
        },
        ...(tool === "delegate"
          ? [
              (context: { messages: Message[] }) => {
                const result = context.messages.findLast(
                  (message) => message.role === "toolResult",
                );
                if (!result || !Array.isArray(result.content))
                  throw new Error("Missing delegation receipt");
                const text = result.content
                  .flatMap((block) =>
                    block.type === "text" ? [block.text] : [],
                  )
                  .join("");
                const receipt = JSON.parse(text);
                return fauxAssistantMessage(
                  fauxToolCall("delegation_status", {
                    executionId: receipt.executionId,
                    waitSeconds: 1,
                  }),
                  { stopReason: "toolUse" },
                );
              },
            ]
          : []),
        (context) => {
          expect(JSON.stringify(context.messages)).toContain("I feel fine.");

          return fauxAssistantMessage("Bot2 says it feels fine.");
        },
      ]);

      const targetFaux = fauxProvider({
        provider: "faux-target",
        models: [{ id: "test" }],
      });

      let targetCalls = 0;
      targetFaux.setResponses([
        (context) => {
          targetCalls++;
          expect(JSON.stringify(context.messages)).not.toContain(
            "private source memory",
          );

          return fauxAssistantMessage("I feel fine.");
        },
      ]);

      const models = createModels();
      models.setProvider(sourceFaux.provider);
      models.setProvider(targetFaux.provider);

      const store = new Store(dir);

      const source = store.createAgent(
        {
          name: "Source",
          description: "",
          instructions: "Ask when needed",
          memory: "private source memory",
          provider: "faux-source" as any,
          model: "test",
          enabled: true,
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
          provider: "faux-target" as any,
          model: "test",
          enabled: true,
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
          models,
          extensions: (agent) => [
            coordinationExtension(agent, standaloneMessaging(service)),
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
      expect(targetCalls).toBe(1);
      expect(store.listExecutions(targetId)).toHaveLength(1);
      const targetExecution = store.listExecutions(targetId)[0]!;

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
      const reopened = new AgentRuntime(dir, runtimeCallbacks({ models }));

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

test("a live delegated tool turn resolves its reporter after the transaction closes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "station-reporter-"));
  const store = new Store(dir);
  let runtime: AgentRuntime | undefined;
  try {
    const agent = store.createAgent({
      name: "Builder",
      description: "",
      instructions: "Build the task",
      provider: "faux" as any,
      model: "test",
      enabled: true,
      tools: [],
      mcpServers: [],
      delegates: [],
    });
    const reporter = store.runtime.runSync(stationReporter);
    let observed: StationReporter | undefined;
    const models = createModels();
    const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("reporter", {}), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Reported."),
    ]);
    models.setProvider(faux.provider);
    runtime = new AgentRuntime(
      dir,
      runtimeCallbacks({
        models,
        extensions: () => [
          defineExtension({
            name: "reporter-test",
            tools: [
              defineTool({
                name: "reporter",
                description: "Resolve the reporter",
                parameters: Type.Object({}),
                replay: "safe",
                execute: async (_args, api, context) => {
                  observed = await reporter(api, {
                    agentId: agent.id,
                    taskId: String(api.taskId),
                    conversationId: String(api.conversationId),
                    context,
                  });
                  return {
                    output: [{ type: "text", text: JSON.stringify(observed) }],
                  };
                },
              }),
            ],
          }),
        ],
      }),
    );
    const bots = standaloneBots(store, runtime);
    const execution = await bots.sendChat(
      agent.id,
      "Build it",
      delegationRequest("source-bot", "task"),
    );
    await runtime.wait(execution.submissionId!, agent);
    expect(observed).toEqual({
      agentId: "source-bot",
      executionId: execution.id,
    });
  } finally {
    await runtime?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
