import { afterEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createModels,
  Type,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  defineExtension,
  defineTool,
  type Extension,
} from "@earendil-works/pi-durable";
import { standaloneBots } from "../bots/bots-test-support";
import { Store } from "../../test/support/store";
import { scheduleExtension } from "../automations/bot-schedules";
import { standaloneBotSchedules } from "../automations/scheduler-test-support";
import { coordinationExtension } from "../bot-messaging/coordination";
import {
  credentialExtension,
  credentialsAccess,
} from "../credentials/credentials";
import { standaloneMessaging } from "../bot-messaging/bot-messaging-test-support";
import {
  axonRuntime,
  axonTest,
  contentText,
} from "../../test/support/axon-runtime";

const cleanups: (() => void | Promise<void>)[] = [];

const offeredTools = (context: TranscriptContext) =>
  context.messages.flatMap((message) =>
    message.role === "system"
      ? (message.toolsAdded ?? []).map((tool) => tool.name)
      : [],
  );

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

axonTest("code mode scripts call the agent's tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-codemode-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const echoed: string[] = [];

  const echo = defineTool({
    name: "echo",
    description: "Repeat the text",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (args: { text: string }) => {
      echoed.push(args.text);

      return {
        output: [{ type: "text" as const, text: `echo:${args.text}` }],
      };
    },
  });

  const offered: string[][] = [];
  let toolResult: Message | undefined;
  const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
  faux.setResponses([
    (context) => {
      offered.push(offeredTools(context));

      return fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: 'reply = tools.echo({"text": "hi"})\ntext(reply)',
        }),
        { stopReason: "toolUse" },
      );
    },
    (context) => {
      toolResult = context.messages.at(-1);

      return fauxAssistantMessage("The tool said hi.");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const store = new Store(dir);

  const service = standaloneBots(
    store,
    axonRuntime(
      {
        models,
        extensions: () => [defineExtension({ name: "echo", tools: [echo] })],
      },
      { dataDir: dir },
    ),
  );

  cleanups.push(() => service.close());

  const agent = store.createAgent({
    name: "Scripter",
    description: "",
    instructions: "Use code mode",
    provider: "faux",
    model: "chat",
    enabled: true,
    tools: ["codemode"],
    mcpServers: [],
    delegates: [],
  });

  await service.sendChat(
    agent.id,
    "say hi through the tool",
    "00000000-0000-4000-8000-000000000001",
  );
  let reply = "";

  for (let i = 0; i < 500 && !reply; i++) {
    const { messages } = await service.chatSnapshot(agent.id);
    reply =
      messages.findLast(
        (message) =>
          message.role === "assistant" &&
          !message.content.startsWith("Tool call"),
      )?.content ?? "";

    if (!reply) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  expect(reply).toBe("The tool said hi.");
  expect(offered[0]).toContain("codemode");
  expect(echoed).toEqual(["hi"]);
  expect(contentText(toolResult?.content)).toContain("echo:hi");
});

axonTest(
  "request_credential stays a direct tool, so the chat can offer its form",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-codemode-credential-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    const credentials = credentialsAccess(store.runtime);
    let offered: string[] = [];
    const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
    faux.setResponses([
      (context) => {
        offered = offeredTools(context);

        return fauxAssistantMessage(
          fauxToolCall("request_credential", {
            name: "ACME_TOKEN",
            hosts: ["api.acme.com"],
            reason: "Call the Acme API",
          }),
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("Done."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    const service = standaloneBots(
      store,
      axonRuntime(
        {
          models,
          extensions: (agent): Extension[] => [
            credentialExtension(agent.id, credentials),
          ],
        },
        { dataDir: dir },
      ),
    );

    cleanups.push(() => service.close());

    const agent = store.createAgent({
      name: "Scripter",
      description: "",
      instructions: "Use code mode",
      provider: "faux",
      model: "chat",
      enabled: true,
      tools: ["codemode", "coding"],
      mcpServers: [],
      delegates: [],
    });

    await service.sendChat(
      agent.id,
      "Ask me for a token",
      "00000000-0000-4000-8000-000000000003",
    );

    for (let i = 0; i < 500 && !credentials.list(agent.id).requests.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(offered).toContain("codemode");
    expect(offered).toContain("request_credential");
    expect(
      credentials.list(agent.id).requests.map((request) => request.name),
    ).toEqual(["ACME_TOKEN"]);
  },
);

axonTest(
  "code mode scripts get schedule and coordination results they can parse",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-codemode-results-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);

    const schedules = standaloneBotSchedules(store.runtime, async () => ({
      id: "exec-1",
      status: "running",
    }));

    const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
    let toolResult: Message | undefined;
    let finished = false;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: `created = json.decode(tools.schedule({"action": "create", "name": "Reminder", "prompt": "Send the note", "runAt": "2099-01-01T12:00:00Z"}))
listed = json.decode(tools.schedule({"action": "list"}))
bots = json.decode(tools.list_bots({}))
text({
    "created": created["name"] == "Reminder" and created["command"] == None,
    "listed": type(listed) == "list" and len(listed) == 1,
    "bots": bots[0]["name"] == "Target",
})`,
        }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        toolResult = context.messages.at(-1);
        finished = true;

        return fauxAssistantMessage("Done.");
      },
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    const service = standaloneBots(
      store,
      axonRuntime(
        {
          models,
          extensions: (agent): Extension[] => [
            scheduleExtension(agent, schedules.service),
            coordinationExtension(agent, standaloneMessaging(service)),
          ],
        },
        { dataDir: dir },
      ),
    );

    cleanups.push(() => service.close());

    const agent = store.createAgent({
      name: "Scripter",
      description: "",
      instructions: "Use code mode",
      provider: "faux",
      model: "chat",
      enabled: true,
      tools: ["schedule", "delegate", "codemode"],
      mcpServers: [],
      delegates: [],
    });

    store.createAgent({
      name: "Target",
      description: "A recipient",
      instructions: "",
      provider: "faux",
      model: "chat",
      enabled: true,
      tools: [],
      mcpServers: [],
      delegates: [],
    });
    await service.sendChat(
      agent.id,
      "Schedule a reminder and list bots",
      "00000000-0000-4000-8000-000000000002",
    );

    for (let i = 0; i < 500 && !finished; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(true);
    expect(
      JSON.parse(contentText(toolResult?.content).split("Output:\n")[1]!),
    ).toEqual({
      created: true,
      listed: true,
      bots: true,
    });
  },
);
