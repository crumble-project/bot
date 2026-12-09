import { afterEach, expect, setDefaultTimeout } from "bun:test";
import { inertControl, inertLogins } from "../../test/support/job-wiring";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import {
  createModels,
  type Context,
  type Message,
} from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { desktopPlugin, type DesktopLogins } from "./desktop-jobs";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { JobAnswer } from "../jobs/job-types";
import { WORKSPACE_NOTES_FILE } from "../jobs/workspace-notes";
import type { Agent } from "../contract/agents";
import type { Login } from "../logins/login-repository";
import type { LoginsAccess } from "../logins/logins";
import { AxonAgentRuntime } from "../axon/axon-agent-runtime";
import type { AgentRuntimeService } from "../bots/runtime";
import { Store } from "../../test/support/store";
import { latestMessagePreview } from "../transcript/transcript";
import { jobExtensions } from "../plugins/plugins";
import type { Workspaces } from "../workspaces/workspace";
import { DesktopNotConfigured } from "../workspaces/workspace-errors";
import {
  scriptedGuest,
  type GuestCall,
} from "../../test/fixtures/scripted-guest";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import {
  axonTest as test,
  canRunAxon,
  contentText,
} from "../../test/support/axon-runtime";
import { resolveRealAxonBin } from "../../test/support/axon-bin";

setDefaultTimeout(30_000);

const axonBin = canRunAxon ? resolveRealAxonBin().axonBin : "";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

class GuestWorkspaces implements Workspaces {
  readonly desktop = true;
  readonly calls: GuestCall[];
  private readonly guest: ReturnType<typeof scriptedGuest>;

  constructor(readonly dir: string) {
    this.guest = scriptedGuest({
      list_windows: [
        {
          windows: [
            {
              pid: 7,
              window_id: 101,
              app_name: "Chromium",
              title: "Form - Chromium",
            },
          ],
        },
      ],
      get_window_state: [
        { snapshot_id: "s1", tree_markdown: '- [2] entry "Name"' },
      ],
      set_value: [{ effect: "confirmed", summary: "Set value of [2]" }],
    });
    this.calls = this.guest.calls;
  }

  env(_agentId: string) {
    return Object.assign(new NodeExecutionEnv({ cwd: this.dir }), {
      exec: this.guest.shell.exec,
      writeFile: this.guest.shell.writeFile,
      readBinaryFile: this.guest.shell.readBinaryFile,
    });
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

const textOf = (message: Message) =>
  contentText(message.content).replace(/^\[message [^\]]*\]\n/, "");

const toolsOf = (context: Context) =>
  context.messages.flatMap((message) =>
    message.role === "system"
      ? (message.toolsAdded ?? []).map((tool) => tool.name)
      : [],
  );

const systemOf = (context: Context) =>
  context.messages
    .filter((message) => message.role === "system")
    .map((message) => contentText(message.content))
    .join("\n");

type Role = "bot" | "job";

function script(
  offered: Map<Role, string[]>,
  models: Map<Role, string>,
  systems: Map<Role, string>,
  start: JsonObject,
): FauxResponseFactory {
  return async (context, _options, _state, model) => {
    const tools = toolsOf(context);

    const role: Role = tools.includes("computer_use") ? "job" : "bot";

    offered.set(role, tools);
    models.set(role, model.id);
    systems.set(role, systemOf(context));

    const last = context.messages.findLast(
      (message) => message.role !== "system",
    )!;

    const call = (name: string, args: JsonObject) =>
      fauxAssistantMessage(fauxToolCall(name, args), {
        stopReason: "toolUse",
      });

    if (role === "job") {
      if (last.role === "user")
        return call("computer_use", {
          tool: "get_window_state",
          args: { window_id: 101 },
        });

      if (last.role === "toolResult" && textOf(last).includes("s1"))
        return call("computer_use", {
          tool: "set_value",
          args: { element_token: "s1:2", value: "Ada" },
        });

      return fauxAssistantMessage([fauxText("Filled in Ada.")]);
    }

    if (textOf(last).startsWith("[desktop job"))
      return fauxAssistantMessage([fauxText("The form is filled.")]);

    if (last.role === "toolResult")
      return fauxAssistantMessage([fauxText("The job did not start.")]);

    return call("desktop", {
      action: "start",
      name: "form",
      message: "Fill the form with Ada.",
      ...start,
    });
  };
}

type OpenOptions = {
  start?: JsonObject;
  notes?: string;
  done?: string;
  onAnswer?: (runtime: AxonAgentRuntime) => void;
};

async function open(
  desktopModel?: Agent["desktopModel"],
  logins?: DesktopLogins,
  options: OpenOptions = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "bot-desktop-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  cleanups.push(() => store.close());

  const agent = store.createAgent({
    name: "Desk",
    description: "",
    instructions: "",
    provider: "faux",
    model: "chat",
    enabled: true,
    tools: ["desktop"],
    mcpServers: [],
    delegates: [],
    ...(desktopModel && { desktopModel }),
  });

  const offered = new Map<Role, string[]>();
  const used = new Map<Role, string>();
  const systems = new Map<Role, string>();

  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "chat" }, { id: "desk" }],
  });

  faux.setResponses(
    Array.from({ length: 40 }, () =>
      script(offered, used, systems, options.start ?? {}),
    ),
  );
  const models = createModels();
  models.setProvider(faux.provider);

  const workspaces = new GuestWorkspaces(dir);

  if (options.notes !== undefined)
    await Bun.write(join(dir, WORKSPACE_NOTES_FILE), options.notes);

  const kinds =
    desktopPlugin(workspaces, inertControl, logins ?? inertLogins).jobKinds ??
    [];

  const runtime = new AxonAgentRuntime(
    dir,
    runtimeCallbacks({
      models,
      extensions: (current) => jobExtensions(kinds, current).chat,
      jobExtensions: (current) => jobExtensions(kinds, current).job,
    }),
    { axonBin, cwd: dir, workspaces },
  );

  options.onAnswer?.(runtime);
  cleanups.push(() => runtime.close());

  const chat = await runtime.openChat(agent);

  await runtime.submit(agent, chat, "Fill in the form", "req-1");

  await until(async () =>
    (await runtime.snapshot(agent, chat)).messages.some(
      (message) => message.content === (options.done ?? "The form is filled."),
    ),
  );

  return {
    runtime,
    agent,
    chat,
    offered,
    used,
    systems,
    calls: workspaces.calls,
  };
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 500 && !(await check()); i++)
    await new Promise((resolve) => setTimeout(resolve, 20));

  expect(await check()).toBe(true);
}

test("a desktop job operates the bot desktop and reports to the bot's chat", async () => {
  const { runtime, agent, chat, offered, calls } = await open();
  const messages = (await runtime.snapshot(agent, chat)).messages;

  expect(offered.get("job")).toContain("computer_use");
  expect(offered.get("bot")).toEqual(
    expect.arrayContaining(["desktop", "request_login"]),
  );

  const report = messages.find((message) => message.origin?.kind === "desktop");

  expect(report?.content).toBe("Filled in Ada.");
  expect(report?.origin?.name).toBe("form");

  expect(calls.find((each) => each.tool === "set_value")?.args).toMatchObject({
    element_token: "s1:2",
    value: "Ada",
  });
});

test("a desktop job is offered the skill and library tools, and the bot's chat the library tool", async () => {
  const { offered } = await open();

  expect(offered.get("job")).toEqual(
    expect.arrayContaining(["computer_use", "skill", "library"]),
  );
  expect(offered.get("bot")).toContain("library");
});

test("a started desktop job shows as a card in the chat's preview", async () => {
  const { runtime, agent, chat } = await open();
  const card = (await runtime.snapshot(agent, chat)).messages.find(
    (message) => message.toolName === "desktop",
  )!;

  expect(latestMessagePreview([card])).toBe("Desktop job form");
});

test("desktop jobs run on the bot's desktop model", async () => {
  const { used } = await open({ provider: "faux", model: "desk" });

  expect(used.get("bot")).toBe("chat");
  expect(used.get("job")).toBe("desk");
});

test("without a desktop model, desktop jobs use the bot's model", async () => {
  const { used } = await open();

  expect(used.get("job")).toBe("chat");
});

test("the desktop job list reports each job's token usage", async () => {
  const { runtime, agent } = await open({ provider: "faux", model: "desk" });
  const service: AgentRuntimeService = runtime;
  const [job] = await service.jobs(agent, "desktop");

  expect(Object.keys(job?.usage?.models ?? {})).toEqual(["faux/desk"]);
  expect(job?.usage?.models["faux/desk"]?.totalTokens).toBeGreaterThan(0);
});

test("the bot's answer to a desktop job's report is announced once, for notifications", async () => {
  const heard: JobAnswer[] = [];

  const { runtime, agent, chat } = await open(undefined, undefined, {
    onAnswer: (runtime) =>
      cleanups.push(runtime.onJobAnswer((answer) => heard.push(answer))),
  });

  await until(async () => heard.length > 0);
  await Bun.sleep(200);

  const answer = (await runtime.snapshot(agent, chat)).messages.find(
    (message) => message.content === "The form is filled.",
  );

  expect(heard).toEqual([
    {
      agentId: agent.id,
      kind: "desktop",
      name: "form",
      entryId: answer?.entryId?.split(":").at(-1) ?? "",
      preview: "The form is filled.",
      eventId: expect.stringMatching(/^desktop-report:\d+$/),
    },
  ]);
});

test("a desktop job's prompt lists the bot's logins; the bot's chat gets request_login", async () => {
  const login: Login = {
    name: "github",
    hosts: ["github.com", "*.github.com"],
    fields: {
      username: { configured: true, passwordManager: null, reference: null },
      password: { configured: true, passwordManager: null, reference: null },
    },
    createdAt: "t",
    updatedAt: "t",
    lastUsedAt: null,
    lastError: null,
  };

  const logins: LoginsAccess = {
    list: () => [login],
    requests: () => [
      {
        name: "linear",
        hosts: ["linear.app"],
        reason: "Triage",
        oneTimeCode: false,
        requestedAt: "t",
      },
    ],
    request: () => {
      throw new Error("unused");
    },
    decline: async () => undefined,
    get: () => login,
    save: async () => login,
    delete: async () => undefined,
    uses: () => [],
    read: async () => ({ missing: "unused" }),
    recordUse: () => undefined,
  };

  const { systems, offered } = await open(undefined, {
    access: logins,
    fills: () => ({ list: async () => [], add: async () => undefined }),
  });

  expect(systems.get("job")).toContain(
    [
      "<desktop_logins>",
      "Logins the owner gave this bot, with the hosts each works for:",
      "- github: github.com, *.github.com",
      "To sign in, read the sign-in page, then call computer_use with tool='fill_login' and args { login, field (username, password, or one_time_code), ref }. You never see the values. If no login covers a sign-in page, stop and say so in your answer, naming the host.",
      "</desktop_logins>",
    ].join("\n"),
  );
  expect(systems.get("bot")).not.toContain("<desktop_logins>");
  expect(offered.get("bot")).toContain("request_login");
  expect(offered.get("job")).not.toContain("request_login");
});

test("the bot's chat prompt lists the logins its desktop jobs have and the ones it asked for", async () => {
  const login: Login = {
    name: "github",
    hosts: ["github.com", "*.github.com"],
    fields: {
      username: { configured: true, passwordManager: null, reference: null },
      password: { configured: true, passwordManager: null, reference: null },
    },
    createdAt: "t",
    updatedAt: "t",
    lastUsedAt: null,
    lastError: null,
  };

  const { systems } = await open(undefined, {
    access: {
      ...inertLogins.access,
      list: () => [login],
      requests: () => [
        {
          name: "linear",
          hosts: ["linear.app"],
          reason: "Triage",
          oneTimeCode: false,
          requestedAt: "t",
        },
      ],
    },
    fills: inertLogins.fills,
  });

  expect(systems.get("bot")).toContain(
    [
      "Logins your desktop jobs have:",
      "- github: github.com, *.github.com",
      "Logins you asked for that the owner has not answered:",
      "- linear: linear.app",
    ].join("\n"),
  );
});

test("without logins, a desktop job's prompt has no logins section", async () => {
  const { systems } = await open();

  expect(systems.get("job")).not.toContain("<desktop_logins>");
});

test("a desktop job's prompt has the workspace notes to read; the bot's chat has none", async () => {
  const { systems } = await open(undefined, undefined, {
    notes: "The shop's dev server runs on http://localhost:3000.\n",
  });

  expect(systems.get("job")).toContain(
    [
      "<workspace_notes>",
      "Facts earlier jobs of this bot learned about this workspace:",
      "The shop's dev server runs on http://localhost:3000.",
      "</workspace_notes>",
    ].join("\n"),
  );
  expect(systems.get("bot")).not.toContain("<workspace_notes>");
});

test("without workspace notes, a desktop job's prompt has no notes section", async () => {
  const { systems } = await open();

  expect(systems.get("job")).not.toContain("<workspace_notes>");
});
