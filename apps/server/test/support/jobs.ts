import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach } from "bun:test";
import { Effect } from "effect";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Agent } from "../../src/contract/agents";
import { defaultAvatarDefinition } from "../../src/contract/avatar";
import type { JobKindName } from "../../src/shared/job-kinds";
import type { Workspaces } from "../../src/workspaces/workspace";
import { DesktopNotConfigured } from "../../src/workspaces/workspace-errors";
import { axonRuntime, contentText } from "./axon-runtime";
import { until } from "./until";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) {
    await cleanup();
  }
});

class DirectoryWorkspaces implements Workspaces {
  readonly desktop = false;

  constructor(readonly dir: string) {}

  env(_agentId: string) {
    return new NodeExecutionEnv({ cwd: this.dir });
  }

  sync(_agentId: string) {
    return Effect.void;
  }

  restart(_agentId: string) {
    return Effect.void;
  }

  remove(_agentId: string) {
    return Effect.void;
  }

  openDesktop(_agentId: string) {
    return Effect.fail(
      new DesktopNotConfigured({ message: "No bot desktop in this test" }),
    );
  }

  startDesktop(_agentId: string) {
    return Effect.void;
  }

  running(_agentId: string) {
    return false;
  }

  desktopRunning(_agentId: string) {
    return false;
  }

  outdated() {
    return [];
  }

  keepAwake(_agentId: string) {
    return () => {};
  }
}

const JOB_PROMPT = /You are a (coding|desktop) job/;

class Gates {
  readonly started: Array<string> = [];
  private readonly gates = new Map<string, () => void>();

  wait(name: string) {
    this.started.push(name);
    const gate = new Promise<void>((resolve) => {
      this.gates.set(name, resolve);
    });

    return gate;
  }

  release(name: string) {
    this.gates.get(name)?.();
  }
}

function script(gates: Gates, tool: JobKindName): FauxResponseFactory {
  return async (context) => {
    const last = context.messages.findLast(
      (message) => message.role !== "system",
    );
    const system = context.messages
      .filter((message) => message.role === "system")
      .map((message) => contentText(message.content))
      .join("\n");

    if (!last) {
      throw new Error("The scripted turn has no message");
    }

    const text = contentText(last.content).replace(/^\[message [^\]]*\]\n/, "");

    if (JOB_PROMPT.test(system)) {
      const name = /errand (\S+)/.exec(text)?.[1] ?? text;
      await gates.wait(name);

      return fauxAssistantMessage([fauxText(`${name} done`)]);
    }

    if (last.role === "toolResult" || text.includes(" job ")) {
      return fauxAssistantMessage([fauxText("Noted.")]);
    }

    const [action, name] = text.split(" ");

    return fauxAssistantMessage(
      fauxToolCall(tool, {
        action: action ?? "",
        name: name ?? "",
        ...(action === "start" && { message: `errand ${name}` }),
      }),
      { stopReason: "toolUse" },
    );
  };
}

const runnerAgent = (tool: JobKindName): Agent => ({
  id: crypto.randomUUID(),
  name: "Runner",
  avatar: defaultAvatarDefinition("runner"),
  description: "",
  instructions: "",
  memory: "",
  provider: "faux",
  model: "chat",
  enabled: true,
  tools: [tool],
  mcpServers: [],
  delegates: [],
  createdAt: "",
  updatedAt: "",
});

async function open(tool: JobKindName) {
  const dir = mkdtempSync(join(tmpdir(), "bot-jobs-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const agent = runnerAgent(tool);
  const gates = new Gates();
  const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
  faux.setResponses(Array.from({ length: 60 }, () => script(gates, tool)));
  const models = createModels();
  models.setProvider(faux.provider);

  const runtime = axonRuntime({ models }, { dataDir: dir });
  const chat = await runtime.openChat(agent);
  let requests = 0;

  const say = async (text: string) => {
    const submission = await runtime.submit(
      agent,
      chat,
      text,
      `req-${++requests}`,
    );

    await runtime.wait(submission, agent);
  };

  const messages = async () => (await runtime.snapshot(agent, chat)).messages;

  const lastToolResult = async () =>
    (await messages()).findLast((message) => message.toolName === tool)
      ?.content;

  return { gates, say, lastToolResult, messages, runtime, agent };
}

const SETTLE_MS = 1500;

const SETTLING_TEST_MS = 30_000;

export { DirectoryWorkspaces, open, until, SETTLE_MS, SETTLING_TEST_MS };
