// Experiment: can one bot run two independent Axon executions at once?
//
// A primary turn holds a workspace tool on a gate. Meanwhile the owner asks a
// read-only calendar question, which must be answered before the gate opens,
// and then sends a correction aimed at the primary turn. The test drives the
// real Axon binary with scripted models, no network and no credentials.
//
// What it shows about the current runtime:
// - The Axon RPC can do it, by composition: one process runs one root
//   operation, so the second execution is a second `axon rpc stdio` process
//   on the same bot storage, with its own session. Steering targets an
//   operation ID, so a correction reaches only the turn it names.
// - Crumble's AxonEngine does it with an aside: while the turn waits for a
//   tool, a text message first goes to a fresh read-only Axon process that
//   either answers it or hands it back, and a handed-back message is
//   steered into the turn as before.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test } from "bun:test";
import { Predicate } from "effect";
import { z } from "zod";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { agentRuntime, closeAgentRuntimes } from "../../test/support/runtime";
import type { AxonToolDeclaration, AxonToolset } from "./client-tools";
import type { AxonOptions } from "./engine";
import { startAxon } from "./rpc";
import type { AxonNotification, AxonProcess, JsonObject } from "./rpc";

const bin =
  process.env["CRUMBLE_AXON_TEST_BIN"] ??
  resolve(import.meta.dir, "../../../../.local/axon");
const axonTest = existsSync(bin) ? test : test.skip;

const directories: Array<string> = [];
const processes: Array<AxonProcess> = [];

afterEach(async () => {
  await Promise.all(processes.splice(0).map((each) => each.shutdown()));
  await closeAgentRuntimes();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const WORKSPACE_TOOL: AxonToolDeclaration = {
  name: "workspace_run",
  description: "Run a command in the bot's workspace.",
  parameters: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
  read_only: false,
};

const CALENDAR_TOOL: AxonToolDeclaration = {
  name: "calendar_lookup",
  description: "Read the owner's calendar for a day.",
  parameters: {
    type: "object",
    properties: { day: { type: "string" } },
    required: ["day"],
  },
  read_only: true,
};

const DEPLOY = "Deploy the site.";
const CALENDAR_QUESTION = "What is on my calendar today?";
const CORRECTION = "Correction: deploy to staging, not production.";
const CALENDAR_RESULT = "10:00 standup with Sam.";
const WORKSPACE_RESULT = "deploy finished";

const text = (value: string) => ({ blocks: [{ type: "text", text: value }] });

const call = (callId: string, name: string, args: JsonObject) => ({
  blocks: [{ type: "tool_call", call_id: callId, name, args }],
});

function signal<T = void>() {
  const { promise, resolve } = Promise.withResolvers<T>();

  return { fire: resolve, fired: promise };
}

const makeAgent = (): Agent => ({
  ...agentInput.parse({ name: "Ada" }),
  avatar: defaultAvatarDefinition("ada"),
  memory: "",
  id: crypto.randomUUID(),
  provider: "faux" as never,
  model: "test",
  createdAt: "",
  updatedAt: "",
});

const tempDir = () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-axon-concurrent-"));
  directories.push(directory);

  return directory;
};

// Launches Axon the way AxonEngine opens a bot's session: the bot's storage
// directory, a private HOME and AXON_HOME inside it, and host mode.
async function launch(storage: string, replies: Array<JsonValue>) {
  const home = join(storage, "home");
  const axonHome = join(storage, "axon-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(axonHome, { recursive: true, mode: 0o700 });
  const axon = await startAxon({
    bin,
    storageDir: storage,
    env: { PATH: "/usr/bin:/bin", HOME: home, AXON_HOME: axonHome },
    cwd: storage,
    config: {
      host: { system: "You are Ada." },
      scripted_model: { replies },
    },
  });
  processes.push(axon);
  await axon.request("set_tools", {
    builtins: [],
    tools: [WORKSPACE_TOOL, CALENDAR_TOOL],
  });

  return axon;
}

type ClientCall = {
  operation_id: string;
  id: string;
  name: string;
  arguments: unknown;
};

const isClientCall = (
  notification: AxonNotification,
): notification is AxonNotification & ClientCall =>
  notification.type === "client_tool_call" &&
  Predicate.isString(notification["operation_id"]) &&
  Predicate.isString(notification["id"]) &&
  Predicate.isString(notification["name"]);

// Answers client tool calls as AxonEngine does, through client_tool_result.
function serveTools(
  axon: AxonProcess,
  label: string,
  log: Array<string>,
  run: (name: string, args: unknown) => Promise<string>,
) {
  const calls: Array<ClientCall> = [];
  axon.onNotification((notification) => {
    if (!isClientCall(notification)) {
      return;
    }
    calls.push(notification);
    log.push(`${label}: ${notification.name} called`);
    void run(notification.name, notification.arguments).then((result) =>
      axon.request("client_tool_result", {
        operation_id: notification.operation_id,
        id: notification.id,
        content: [{ type: "text", text: result }],
      }),
    );
  });

  return calls;
}

const operationOf = (reply: JsonValue) =>
  Predicate.hasProperty(reply, "operation_id") &&
  Predicate.isString(reply.operation_id)
    ? reply.operation_id
    : expect.unreachable("prompt returned no operation ID");

const historyPage = z.looseObject({
  entries: z.array(
    z.looseObject({
      message: z
        .looseObject({
          role: z.string(),
          blocks: z
            .array(
              z.looseObject({
                type: z.string(),
                text: z.string().optional(),
                name: z.string().optional(),
              }),
            )
            .nullish(),
        })
        .optional(),
      metadata: z.looseObject({ requestId: z.string() }).nullish(),
    }),
  ),
});

// The session as role:text lines, oldest first.
async function transcript(axon: AxonProcess) {
  const page = historyPage.parse(
    await axon.request("history_page", { max_bytes: 262_144 }),
  );

  return page.entries.flatMap(({ message, metadata }) => {
    if (!message) {
      return [];
    }
    const parts = (message.blocks ?? []).map((block) =>
      block.type === "tool_call" ? `call ${block.name}` : (block.text ?? ""),
    );
    const request = metadata?.requestId ? ` [${metadata.requestId}]` : "";

    return [`${message.role}${request}: ${parts.join(" | ")}`];
  });
}

axonTest(
  "two Axon processes on one bot answer a calendar question while a workspace tool is held, and a correction reaches only the held turn",
  async () => {
    const storage = join(tempDir(), "axon", crypto.randomUUID());
    mkdirSync(storage, { recursive: true });
    const log: Array<string> = [];
    const gate = signal<string>();
    const held = signal();

    const primary = await launch(storage, [
      call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
      text("Deployed to staging."),
    ]);
    const secondary = await launch(storage, [
      call("k1", CALENDAR_TOOL.name, { day: "today" }),
      text("You have a 10:00 standup with Sam."),
    ]);
    const primaryCalls = serveTools(primary, "primary", log, async () => {
      held.fire();
      return gate.fired;
    });
    const secondaryCalls = serveTools(
      secondary,
      "secondary",
      log,
      async () => CALENDAR_RESULT,
    );

    const first = operationOf(
      await primary.request("prompt", { text: DEPLOY, key: "request-deploy" }),
    );
    await held.fired;

    const second = operationOf(
      await secondary.request("prompt", {
        text: CALENDAR_QUESTION,
        key: "request-calendar",
      }),
    );
    const calendar = await secondary.finished(second);
    log.push("secondary: finished");

    // The workspace tool is still held: the primary turn is running.
    const running = await primary.request("state", {});
    expect(
      Predicate.hasProperty(running, "operation_id") && running.operation_id,
    ).toBe(first);

    await primary.request("steer", {
      operation_id: first,
      text: CORRECTION,
      key: "request-correction",
      metadata: { requestId: "request-correction" },
    });
    log.push("primary: correction accepted");
    log.push("primary: gate released");
    gate.fire(WORKSPACE_RESULT);
    const deploy = await primary.finished(first);
    log.push("primary: finished");

    expect(calendar.outcome).toBe("completed");
    expect(deploy.outcome).toBe("completed");
    expect(deploy.undelivered_request_ids).toEqual([]);
    expect(log).toEqual([
      "primary: workspace_run called",
      "secondary: calendar_lookup called",
      "secondary: finished",
      "primary: correction accepted",
      "primary: gate released",
      "primary: finished",
    ]);

    // Each execution saw only its own tool calls, under its own operation.
    expect(primary.sessionId).not.toBe(secondary.sessionId);
    expect(primaryCalls.map((each) => [each.name, each.operation_id])).toEqual([
      [WORKSPACE_TOOL.name, first],
    ]);
    expect(
      secondaryCalls.map((each) => [each.name, each.operation_id]),
    ).toEqual([[CALENDAR_TOOL.name, second]]);

    // The correction entered the held turn after the tool result and before
    // the next model reply; the calendar session never saw it.
    expect(await transcript(primary)).toEqual([
      `user: ${DEPLOY}`,
      "assistant: call workspace_run",
      `tool: ${WORKSPACE_RESULT}`,
      `user [request-correction]: ${CORRECTION}`,
      "assistant: Deployed to staging.",
    ]);
    expect(await transcript(secondary)).toEqual([
      `user: ${CALENDAR_QUESTION}`,
      "assistant: call calendar_lookup",
      `tool: ${CALENDAR_RESULT}`,
      "assistant: You have a 10:00 standup with Sam.",
    ]);
  },
);

const READ_TOOL: AxonToolDeclaration = {
  name: "read_file",
  description: "Read one of the bot's files.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  read_only: true,
};

type Launched = {
  storage: string;
  // The host system prompt the process was started with.
  system: string;
  requests: Array<{ method: string; params: JsonObject }>;
};

const launchSystem = z.object({
  host: z.looseObject({ system: z.string() }),
});

// What an aside asked of Axon: its tools and its prompt, and any history or
// steer, which it must never send.
const asked = ({ requests }: Launched) =>
  requests.flatMap(({ method, params }) =>
    method === "set_tools"
      ? [
          [
            method,
            params["builtins"],
            z
              .array(z.looseObject({ name: z.string() }))
              .parse(params["tools"])
              .map((tool) => tool.name),
          ],
        ]
      : method === "prompt" || method === "steer"
        ? [[method, params["text"]]]
        : method === "append_entry"
          ? [[method]]
          : [],
  );

// A bot on AxonEngine with asides on. The turn's workspace tool waits for
// `gate`; read_file answers through `readFile`. Every prompt is logged as
// "turn: text" or "aside: text", in the order it was sent.
function asideRuntime(script: {
  turns: Array<Array<JsonValue>>;
  asides: Array<Array<JsonValue>>;
  readFile: (signal: AbortSignal) => Promise<string>;
  asideDeadlineMs?: number;
}) {
  const dataDir = tempDir();
  const agent = makeAgent();
  const settings = new Map<string, JsonValue>();
  const log: Array<string> = [];
  const prompts: Array<string> = [];
  const gate = signal<string>();
  const held = signal();
  const steered = signal();
  const launches: Array<Launched> = [];
  // The turn's client tool calls, and its listeners, to inject notifications.
  const turnCalls: Array<ClientCall> = [];
  const turnListeners = new Set<(notification: AxonNotification) => void>();
  const models = createModels();
  models.setProvider(
    fauxProvider({
      provider: "faux",
      models: [{ id: "test", input: ["text", "image"] }],
    }).provider,
  );
  const toolset: AxonToolset = {
    declarations: [WORKSPACE_TOOL, READ_TOOL],
    call: async (name, _args, abort) => {
      log.push(`${name} called`);
      if (name === READ_TOOL.name) {
        return {
          content: [{ type: "text", text: await script.readFile(abort) }],
          is_error: false,
        };
      }
      held.fire();
      return {
        content: [{ type: "text", text: await gate.fired }],
        is_error: false,
      };
    },
  };
  const axon: AxonOptions = {
    bin,
    asides: true,
    ...(script.asideDeadlineMs !== undefined && {
      asideDeadlineMs: script.asideDeadlineMs,
    }),
    settings: {
      get: async (key) => settings.get(key),
      set: async (key, value) => {
        settings.set(key, value);
      },
    },
    start: async (launch) => {
      const process = await startAxon(launch);
      const launched: Launched = {
        storage: launch.storageDir,
        system: launchSystem.parse(launch.config).host.system,
        requests: [],
      };
      const execution = launch.storageDir.includes("asides") ? "aside" : "turn";
      launches.push(launched);
      if (execution === "turn") {
        process.onNotification((notification) => {
          if (isClientCall(notification)) {
            turnCalls.push(notification);
          }
        });
      }

      return {
        get sessionId() {
          return process.sessionId;
        },
        get state() {
          return process.state;
        },
        exited: process.exited,
        request: (method, params) => {
          launched.requests.push({ method, params });
          if (method === "prompt") {
            prompts.push(`${execution}: ${String(params["text"])}`);
          }
          const reply = process.request(method, params);
          if (method === "steer") {
            void reply.then(() => {
              log.push(`steered: ${String(params["text"])}`);
              steered.fire();
            });
          }
          return reply;
        },
        onNotification: (listener) => {
          if (execution === "turn") {
            turnListeners.add(listener);
          }
          const stop = process.onNotification(listener);
          return () => {
            turnListeners.delete(listener);
            stop();
          };
        },
        finished: (operation) => process.finished(operation),
        shutdown: () => process.shutdown(),
        kill: () => process.kill(),
      };
    },
    // The config is read on every submit too, so a script is picked by the
    // number of processes of that kind started so far.
    scriptedModel: (_agentId, execution) => ({
      replies: (execution === "aside" ? script.asides : script.turns)[
        launches.filter(({ storage }) =>
          execution === "aside"
            ? storage.includes("asides")
            : !storage.includes("asides"),
        ).length
      ] ?? [text(`No ${execution} script left.`)],
    }),
  };
  const runtime = agentRuntime(
    { models, axon, axonTools: async () => toolset },
    { dataDir },
  );

  const inject = (notification: AxonNotification) => {
    for (const listener of turnListeners) {
      listener(notification);
    }
  };

  return {
    agent,
    runtime,
    log,
    prompts,
    gate,
    held,
    steered,
    launches,
    turnCalls,
    inject,
  };
}

// A 1x1 PNG.
const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

const asidesOf = (launches: Array<Launched>) =>
  launches.filter(({ storage }) => storage.includes("asides"));

axonTest(
  "while the turn waits for a workspace tool, an aside answers an independent question and hands a correction to the turn",
  async () => {
    const { agent, runtime, log, prompts, gate, held, steered, launches } =
      asideRuntime({
        turns: [
          [
            call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
            // The correction enters after the workspace result.
            text("Deployed to staging."),
          ],
        ],
        asides: [
          [
            call("k1", READ_TOOL.name, { path: "calendar.md" }),
            text("You have a 10:00 standup with Sam."),
          ],
          [call("r1", "return_to_main", {}), text("Never sent.")],
        ],
        readFile: async () => CALENDAR_RESULT,
      });
    const conversation = await runtime.openChat(agent);

    const deploy = await runtime.submit(
      agent,
      conversation,
      DEPLOY,
      "request-deploy",
    );
    await held.fired;

    const calendar = await runtime.submit(
      agent,
      conversation,
      CALENDAR_QUESTION,
      "request-calendar",
    );
    expect((await runtime.wait(calendar, agent)).status).toBe("done");
    log.push("calendar settled");

    const correction = await runtime.submit(
      agent,
      conversation,
      CORRECTION,
      "request-correction",
    );
    await steered.fired;
    log.push("gate released");
    gate.fire(WORKSPACE_RESULT);

    expect((await runtime.wait(deploy, agent)).status).toBe("done");
    expect((await runtime.wait(correction, agent)).status).toBe("done");

    // The question was answered while the workspace tool was held, and the
    // correction reached the turn before the tool returned.
    expect(log).toEqual([
      "workspace_run called",
      "read_file called",
      "calendar settled",
      `steered: ${CORRECTION}`,
      "gate released",
    ]);
    expect(prompts).toEqual([
      `turn: ${DEPLOY}`,
      `aside: ${CALENDAR_QUESTION}`,
      `aside: ${CORRECTION}`,
    ]);
    expect(await runtime.response(agent, conversation, calendar)).toEqual([
      "You have a 10:00 standup with Sam.",
    ]);
    expect(await runtime.response(agent, conversation, correction)).toEqual([
      "Deployed to staging.",
    ]);
    // The handed-back correction published no aside answer of its own.
    const replies = (await runtime.history(agent)).messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.content);
    expect(replies).toEqual([
      "You have a 10:00 standup with Sam.",
      "Deployed to staging.",
    ]);

    // Each aside got the original message as its prompt, with the running
    // request as background, no builtins and only the read-only tools; it
    // sent no history and no steer, and its storage is gone.
    const asides = asidesOf(launches);
    expect(asides.map(({ system }) => system.includes(DEPLOY))).toEqual([
      true,
      true,
    ]);
    expect(asides.map(asked)).toEqual([
      [
        ["set_tools", [], [READ_TOOL.name, "return_to_main"]],
        ["prompt", CALENDAR_QUESTION],
      ],
      [
        ["set_tools", [], [READ_TOOL.name, "return_to_main"]],
        ["prompt", CORRECTION],
      ],
    ]);
    expect(asides.map(({ storage }) => existsSync(storage))).toEqual([
      false,
      false,
    ]);
  },
);

axonTest(
  "an aside decides with the running request and the last few chat messages before it, each cut short, as background",
  async () => {
    const LONG_REPLY = `Long notes: ${"lorem ipsum ".repeat(1000)}END-OF-REPLY`;
    const RUNNING = `Deploy the site. ${"Also check every link. ".repeat(200)}END-OF-REQUEST`;
    const { agent, runtime, gate, held, steered, launches } = asideRuntime({
      turns: [
        [text("Reply one.")],
        [text("Reply two.")],
        [text(LONG_REPLY)],
        [
          call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
          text("Deployed to staging."),
        ],
      ],
      asides: [[call("r1", "return_to_main", {}), text("Never sent.")]],
      readFile: async () => CALENDAR_RESULT,
    });
    const conversation = await runtime.openChat(agent);

    for (const [index, message] of [
      "First request.",
      "Second request.",
      "Third request.",
    ].entries()) {
      const earlier = await runtime.submit(
        agent,
        conversation,
        message,
        `request-earlier-${index}`,
      );
      expect((await runtime.wait(earlier, agent)).status).toBe("done");
    }

    const deploy = await runtime.submit(
      agent,
      conversation,
      RUNNING,
      "request-deploy",
    );
    await held.fired;
    const correction = await runtime.submit(
      agent,
      conversation,
      CORRECTION,
      "request-correction",
    );
    await steered.fired;
    gate.fire(WORKSPACE_RESULT);
    expect((await runtime.wait(deploy, agent)).status).toBe("done");
    expect((await runtime.wait(correction, agent)).status).toBe("done");

    const [turn] = launches;
    const [aside] = asidesOf(launches);
    if (!turn || !aside) {
      return expect.unreachable("no turn or no aside was started");
    }
    expect(aside.system.startsWith(turn.system)).toBe(true);
    const background = aside.system.slice(turn.system.length);

    expect(background).toContain("Deploy the site. Also check every link.");
    expect(background).not.toContain("END-OF-REQUEST");
    expect(background).toContain("Second request.");
    expect(background).toContain("Reply two.");
    expect(background).toContain("Third request.");
    expect(background).toContain("Long notes: lorem ipsum");
    expect(background).not.toContain("END-OF-REPLY");
    expect(background).not.toContain("First request.");
    expect(background).not.toContain("Reply one.");
    expect(background.length).toBeLessThan(6000);
  },
);

axonTest(
  "an aside's background carries no tool call or tool result, of the running turn or of earlier ones",
  async () => {
    const FILE_CONTENTS = "FILE-CONTENTS-MARKER";
    const { agent, runtime, gate, held, steered, launches } = asideRuntime({
      turns: [
        [
          call("e1", READ_TOOL.name, { path: "earlier-marker.md" }),
          text("Earlier reply."),
        ],
        [
          call("r1", READ_TOOL.name, { path: "running-marker.md" }),
          call("w1", WORKSPACE_TOOL.name, { command: "deploy-marker" }),
          text("Deployed to staging."),
        ],
      ],
      asides: [[call("a1", "return_to_main", {}), text("Never sent.")]],
      readFile: async () => FILE_CONTENTS,
    });
    const conversation = await runtime.openChat(agent);

    const earlier = await runtime.submit(
      agent,
      conversation,
      "Read my notes.",
      "request-earlier",
    );
    expect((await runtime.wait(earlier, agent)).status).toBe("done");
    const deploy = await runtime.submit(
      agent,
      conversation,
      DEPLOY,
      "request-deploy",
    );
    await held.fired;
    const correction = await runtime.submit(
      agent,
      conversation,
      CORRECTION,
      "request-correction",
    );
    await steered.fired;
    gate.fire(WORKSPACE_RESULT);
    expect((await runtime.wait(deploy, agent)).status).toBe("done");
    expect((await runtime.wait(correction, agent)).status).toBe("done");

    const [turn] = launches;
    const [aside] = asidesOf(launches);
    if (!turn || !aside) {
      return expect.unreachable("no turn or no aside was started");
    }
    const background = aside.system.slice(turn.system.length);

    expect(background).toContain(DEPLOY);
    expect(background).toContain("Read my notes.");
    expect(background).toContain("Earlier reply.");
    for (const leak of [
      FILE_CONTENTS,
      "earlier-marker",
      "running-marker",
      "deploy-marker",
      READ_TOOL.name,
      WORKSPACE_TOOL.name,
    ]) {
      expect(background).not.toContain(leak);
    }
  },
);

axonTest(
  "an aside stuck in a read-only tool is killed at its deadline, and its message reaches the turn once",
  async () => {
    const reads: Array<AbortSignal> = [];
    const { agent, runtime, log, prompts, gate, held, steered, launches } =
      asideRuntime({
        asideDeadlineMs: 500,
        turns: [
          [
            call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
            text("Deployed to staging."),
          ],
        ],
        asides: [
          [
            call("k1", READ_TOOL.name, { path: "calendar.md" }),
            text("Aside answer, never published."),
          ],
        ],
        // Hangs, and ignores the abort.
        readFile: (abort) => {
          reads.push(abort);
          return new Promise(() => {});
        },
      });
    const conversation = await runtime.openChat(agent);

    const deploy = await runtime.submit(
      agent,
      conversation,
      DEPLOY,
      "request-deploy",
    );
    await held.fired;
    const question = await runtime.submit(
      agent,
      conversation,
      CALENDAR_QUESTION,
      "request-calendar",
    );
    await steered.fired;
    gate.fire(WORKSPACE_RESULT);

    expect((await runtime.wait(deploy, agent)).status).toBe("done");
    expect((await runtime.wait(question, agent)).status).toBe("done");

    expect(log).toEqual([
      "workspace_run called",
      "read_file called",
      `steered: ${CALENDAR_QUESTION}`,
    ]);
    expect(prompts).toEqual([`turn: ${DEPLOY}`, `aside: ${CALENDAR_QUESTION}`]);
    expect(reads.map((each) => each.aborted)).toEqual([true]);
    expect(await runtime.response(agent, conversation, question)).toEqual([
      "Deployed to staging.",
    ]);
    const replies = (await runtime.history(agent)).messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.content);
    expect(replies).toEqual(["Deployed to staging."]);
    expect(
      asidesOf(launches).map(({ storage }) => existsSync(storage)),
    ).toEqual([false]);
  },
);

axonTest(
  "a message with an image waits behind a text in an aside, and never reaches an aside",
  async () => {
    const read = signal<string>();
    const reading = signal();
    const SCREENSHOT = "Here is the screenshot.";
    const { agent, runtime, log, prompts, gate, held, launches } = asideRuntime(
      {
        turns: [
          [
            call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
            text("Deployed to staging."),
          ],
          [text("Staging it is.")],
          [text("Nice screenshot.")],
        ],
        asides: [
          [
            call("k1", READ_TOOL.name, { path: "calendar.md" }),
            call("r1", "return_to_main", {}),
            text("Never sent."),
          ],
        ],
        readFile: () => {
          reading.fire();
          return read.fired;
        },
      },
    );
    const conversation = await runtime.openChat(agent);

    const deploy = await runtime.submit(
      agent,
      conversation,
      DEPLOY,
      "request-deploy",
    );
    await held.fired;
    const correction = await runtime.submit(
      agent,
      conversation,
      CORRECTION,
      "request-correction",
    );
    await reading.fired;
    const screenshot = await runtime.submit(
      agent,
      conversation,
      SCREENSHOT,
      "request-screenshot",
      {
        files: [
          {
            file: {
              id: crypto.randomUUID(),
              name: "screen.png",
              mimeType: "image/png",
              size: 70,
            },
            path: "/attachments/screen.png",
            content: { kind: "image", data: PIXEL_PNG },
          },
        ],
      },
    );

    // The turn ends while the correction is still in its aside: without the
    // line, the screenshot would be queued first.
    gate.fire(WORKSPACE_RESULT);
    expect((await runtime.wait(deploy, agent)).status).toBe("done");
    read.fire(CALENDAR_RESULT);

    expect((await runtime.wait(correction, agent)).status).toBe("done");
    expect((await runtime.wait(screenshot, agent)).status).toBe("done");
    expect(log).toEqual(["workspace_run called", "read_file called"]);
    expect(prompts).toEqual([
      `turn: ${DEPLOY}`,
      `aside: ${CORRECTION}`,
      `turn: ${CORRECTION}`,
      expect.stringMatching(/^turn: /),
    ]);
    expect(prompts[3]).toContain(SCREENSHOT);
    expect(asidesOf(launches)).toHaveLength(1);
  },
);

axonTest(
  "a client tool Axon cancels no longer holds the turn, even when the tool ignores the abort, so the next message is steered without an aside",
  async () => {
    const { agent, runtime, log, prompts, held, steered, turnCalls, inject } =
      asideRuntime({
        turns: [
          [
            call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
            text("Deployed to staging."),
          ],
        ],
        asides: [[text("An aside answer, never wanted.")]],
        readFile: async () => CALENDAR_RESULT,
      });
    const conversation = await runtime.openChat(agent);

    const deploy = await runtime.submit(
      agent,
      conversation,
      DEPLOY,
      "request-deploy",
    );
    await held.fired;
    const [heldCall] = turnCalls;
    if (!heldCall) {
      return expect.unreachable("the turn called no client tool");
    }
    // Axon cancels a nested call this way while the turn goes on, as when a
    // codemode script ends; the workspace tool never returns.
    inject({
      type: "client_tool_cancelled",
      operation_id: heldCall.operation_id,
      id: heldCall.id,
    });

    const correction = await runtime.submit(
      agent,
      conversation,
      CORRECTION,
      "request-correction",
    );
    await steered.fired;
    await runtime.abort(agent, conversation);
    await runtime.wait(deploy, agent);
    await runtime.wait(correction, agent).catch(() => undefined);

    expect(log).toEqual(["workspace_run called", `steered: ${CORRECTION}`]);
    expect(prompts).toEqual([`turn: ${DEPLOY}`]);
  },
);

axonTest(
  "two submits of the same message while the turn waits for a tool run one aside and publish one answer",
  async () => {
    const { agent, runtime, prompts, gate, held, launches } = asideRuntime({
      turns: [
        [
          call("w1", WORKSPACE_TOOL.name, { command: "deploy" }),
          text("Deployed to staging."),
        ],
      ],
      asides: [
        [text("You have a 10:00 standup with Sam.")],
        [text("A second aside answer, never wanted.")],
      ],
      readFile: async () => CALENDAR_RESULT,
    });
    const conversation = await runtime.openChat(agent);

    const deploy = await runtime.submit(
      agent,
      conversation,
      DEPLOY,
      "request-deploy",
    );
    await held.fired;
    const [first, again] = await Promise.all([
      runtime.submit(
        agent,
        conversation,
        CALENDAR_QUESTION,
        "request-calendar",
      ),
      runtime.submit(
        agent,
        conversation,
        CALENDAR_QUESTION,
        "request-calendar",
      ),
    ]);
    expect(again).toBe(first);
    expect((await runtime.wait(first, agent)).status).toBe("done");
    gate.fire(WORKSPACE_RESULT);
    expect((await runtime.wait(deploy, agent)).status).toBe("done");

    expect(prompts).toEqual([`turn: ${DEPLOY}`, `aside: ${CALENDAR_QUESTION}`]);
    expect(asidesOf(launches)).toHaveLength(1);
    expect(await runtime.response(agent, conversation, first)).toEqual([
      "You have a 10:00 standup with Sam.",
    ]);
  },
);
