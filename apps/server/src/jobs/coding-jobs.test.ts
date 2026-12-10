import { describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { AgentRuntime } from "../bots/runtime";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { until } from "../../test/support/until";
import { codingJobs } from "./coding-jobs";

const bot: Agent = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Builder",
  avatar: defaultAvatarDefinition("builder"),
  description: "",
  instructions: "You are Builder",
  memory: "",
  provider: "faux" as any,
  model: "test-model",
  enabled: true,
  tools: [],
  mcpServers: [],
  delegates: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const lastText = (
  messages: ReadonlyArray<{ role: string; content: unknown }>,
) => {
  const last = messages.findLast((message) => message.role !== "system");
  const content = last?.content;

  return {
    role: last?.role,
    text: typeof content === "string" ? content : JSON.stringify(content ?? ""),
  };
};

async function setup(options: { tokensPerSecond?: number } = {}) {
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "test-model" }],
    ...options,
  });
  const offered: Array<Array<string>> = [];

  const route: FauxResponseStep = (context) => {
    const { role, text } = lastText(context.messages);

    if (role === "toolResult") {
      return fauxAssistantMessage([fauxText("Job is on it.")]);
    }

    if (text.includes("start a job")) {
      return fauxAssistantMessage(
        [
          fauxToolCall("coding", {
            action: "start",
            name: "fix-login",
            message: "Repair the login form.",
          }),
        ],
        { stopReason: "toolUse" },
      );
    }

    if (text.includes("Repair the login form")) {
      offered.push(
        context.messages.flatMap((message) =>
          message.role === "system"
            ? (message.toolsAdded ?? []).map((tool) => tool.name)
            : [],
        ),
      );

      return fauxAssistantMessage([fauxText("Fixed and verified.")]);
    }

    return fauxAssistantMessage([fauxText("ok")]);
  };

  faux.setResponses(Array.from({ length: 20 }, () => route));
  const models = createModels();
  models.setProvider(faux.provider);
  const reports: Array<{ name: string; text: string }> = [];

  const open = () =>
    new AgentRuntime(
      dir,
      runtimeCallbacks({
        models,
        extensions: () => [
          CodingTools,
          codingJobs({
            report: async (name, text) => {
              reports.push({ name, text });
            },
            settled: () => {},
          }),
        ],
      }),
    );

  return { open, reports, offered };
}

describe("coding jobs", () => {
  test("a started job works beside the chat and reports its answer once", async () => {
    const { open, reports, offered } = await setup();
    const runtime = open();
    const chat = await runtime.openChat(bot);

    const turn = await runtime.wait(
      await runtime.submit(bot, chat, "Please start a job", "r1"),
      bot,
    );

    expect(turn.status).toBe("done");
    await until(() => reports.length === 1);

    expect(reports).toEqual([
      {
        name: "fix-login",
        text: "[coding job fix-login reported]\nFixed and verified.",
      },
    ]);
    expect(await runtime.jobs(bot)).toEqual([
      {
        name: "fix-login",
        conversationId: expect.any(String),
        status: "idle",
      },
    ]);

    const history = await runtime.jobHistory(bot, "fix-login");

    expect(history.items.map(({ kind }) => kind)).toEqual(["task", "reply"]);
    expect(offered[0]).toContain("bash");
    expect(offered[0]).not.toContain("coding");
    await runtime.close();
  });

  test("stopping a working job ends its work without a report", async () => {
    const { open, reports } = await setup({ tokensPerSecond: 20 });
    const runtime = open();
    const chat = await runtime.openChat(bot);

    await runtime.wait(
      await runtime.submit(bot, chat, "Please start a job", "r1"),
      bot,
    );
    await until(async () => (await runtime.jobs(bot))[0]?.status === "working");
    await runtime.stopJob(bot, "fix-login");
    await until(async () => (await runtime.jobs(bot))[0]?.status === "idle");

    expect(reports).toEqual([]);
    await runtime.close();
  });

  test("a job cut off by a restart finishes and reports after the bot's chat reopens", async () => {
    const { open, reports } = await setup({ tokensPerSecond: 20 });
    const first = open();
    const chat = await first.openChat(bot);

    await first.wait(
      await first.submit(bot, chat, "Please start a job", "r1"),
      bot,
    );
    await until(async () => (await first.jobs(bot))[0]?.status === "working");
    await first.close();
    expect(reports).toEqual([]);

    const second = open();
    await second.openChat(bot);
    await until(() => reports.length === 1);

    expect(reports).toEqual([
      {
        name: "fix-login",
        text: "[coding job fix-login reported]\nFixed and verified.",
      },
    ]);
    await second.close();
  });

  test("an unknown job name is not found", async () => {
    const { open } = await setup();
    const runtime = open();
    await runtime.openChat(bot);

    expect(runtime.jobHistory(bot, "missing")).rejects.toThrow(
      "Coding job not found",
    );
    await runtime.close();
  });
});
