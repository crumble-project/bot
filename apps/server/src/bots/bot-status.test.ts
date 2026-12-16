import { test, describe } from "bun:test";
import { afterEach, expect, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, Type } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Context, Effect, Layer, Scope } from "effect";
import { testAPI } from "../../test/support/api";
import { startServer } from "../app/server";
import {
  agentRuntime,
  axonTest,
  callTool,
  say as reply,
  scriptedAxon,
  scriptedSomaServer,
} from "../../test/support/runtime";
import type { ScriptedTurn } from "../../test/support/runtime";
import type { AxonProcess } from "../axon/rpc";
import { defineBotTool } from "../bot-ports/bot-tools";
import type { BotToolGroup } from "../bot-ports/bot-tools";
import { Store } from "../../test/support/store";
import type { Runner } from "../shared/runner";
import { until } from "../../test/support/until";
import { ScheduleRepository } from "../automations/schedule-repository";
import { BotRequests } from "../bot-requests/bot-requests";
import { BotSecretRequests } from "../bot-secrets/bot-secret-requests";
import { agentInput } from "../contract/agents";
import { scheduleInput } from "../contract/schedules";
import { MARK_QUESTION_TOOL_NAME } from "../contract/tools";
import { scheduleRequest } from "../shared/request-ids";
import { standaloneBots } from "./bots-test-support";
import { markQuestionExtension } from "./mark-question";

setDefaultTimeout(30_000);

const token = "t".repeat(40);
const dirs: Array<string> = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    await closers.pop()!();
  }

  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

type CoreNeeds = Store["runtime"] extends Runner<infer R> ? R : never;

type StatusFrame = { agentId: string; status: string };

type SetupOptions = {
  toolGroups?: Array<BotToolGroup>;
  onStart?: (axon: AxonProcess) => void | Promise<void>;
};

function setup(turns: Array<ScriptedTurn>, options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bot-status-"));
  dirs.push(dir);

  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "chat", input: ["text"] }],
  });
  const scripted = scriptedAxon(
    turns,
    options.onStart ? { onStart: options.onStart } : {},
  );
  const models = createModels();
  models.setProvider(faux.provider);

  const store = new Store(dir);

  const service = standaloneBots(
    store,
    agentRuntime(
      {
        models,
        axon: scripted.axon,
        toolGroups: () => [
          markQuestionExtension(),
          ...(options.toolGroups ?? []),
        ],
      },
      { dataDir: dir },
    ),
  );

  closers.push(() => service.close());

  const app = testAPI(service, token);

  const bot = (name: string, tools: Array<string> = []) =>
    store.createAgent({
      name,
      description: "",
      instructions: "Answer",
      provider: "faux",
      model: "chat",
      tools,
      mcpServers: [],
      delegates: [],
    });

  const request = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
    });

  const say = (agentId: string, content: string) =>
    request(`/v1/agents/${agentId}/messages`, {
      method: "POST",
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  const statusOf = async (agentId: string) => {
    const listed: Array<{ id: string; status: string }> = await (
      await request("/v1/agents")
    ).json();

    return listed.find((each) => each.id === agentId)?.status;
  };

  const core = store.runtime;

  const built = <I, S extends object>(
    layer: Layer.Layer<I, never, CoreNeeds>,
    key: Context.Key<I, S>,
  ): S =>
    core.runSync(
      Layer.buildWithScope(layer, Scope.makeUnsafe()).pipe(
        Effect.map(Context.get(key)),
      ),
    );

  return {
    app,
    bot,
    request,
    say,
    statusOf,
    service,
    store,
    core,
    built,
  };
}

async function watch(app: {
  request: (path: string, init: RequestInit) => any;
}) {
  const response: Response = await app.request("/v1/events", {
    headers: { authorization: `Bearer ${token}` },
  });

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Array<StatusFrame> = [];
  let buffer = "";

  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();

      if (done) {
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        const [event, data] = part.split("\n");

        if (event === "event: bot-status" && data) {
          frames.push(JSON.parse(data.slice("data: ".length)));
        }
      }
    }
  })();

  closers.push(async () => {
    await reader.cancel();
    await reading;
  });

  const of = (agentId: string) =>
    frames.filter((frame) => frame.agentId === agentId).map((f) => f.status);

  return { frames, of };
}

const noRepeats = (statuses: Array<string>) =>
  statuses.every((status, index) => status !== statuses[index - 1]);

describe("bot status over HTTP", () => {
  test("lists a status for every bot and replays it when the stream connects", async () => {
    const { app, bot, statusOf } = setup([]);
    const first = bot("First");
    const second = bot("Second");

    expect(await statusOf(first.id)).toBe("idle");
    expect(await statusOf(second.id)).toBe("idle");

    const events = await watch(app);
    await until(
      () => events.of(first.id).length > 0 && events.of(second.id).length > 0,
    );

    expect(events.of(first.id)).toEqual(["idle"]);
    expect(events.of(second.id)).toEqual(["idle"]);
  });

  axonTest(
    "a chat question turns the bot to question until the owner answers",
    async () => {
      const { app, bot, say, statusOf, service, store } = setup([
        [
          callTool("q1", MARK_QUESTION_TOOL_NAME),
          reply("Which database should I use?"),
        ],
        [reply("Inbox is empty.")],
        [reply("Postgres it is.")],
      ]);

      const agent = bot("Asker");
      const events = await watch(app);
      await until(() => events.of(agent.id).length > 0);

      expect((await say(agent.id, "Set up storage")).status).toBeLessThan(300);
      await until(() => events.of(agent.id).includes("question"));
      expect(await statusOf(agent.id)).toBe("question");

      const schedule = store.runtime.runSync(
        Effect.gen(function* () {
          return yield* (yield* ScheduleRepository).create(
            scheduleInput.parse({
              agentId: agent.id,
              name: "Inbox check",
              prompt: "Check the inbox",
              cron: "0 * * * *",
            }),
            null,
          );
        }),
      );

      const settledAt = events.of(agent.id).length;

      const run = await service.dispatch(
        agent.id,
        schedule.prompt,
        scheduleRequest(schedule.id, "2026-11-14T08:00:00.000Z"),
        schedule.id,
      );

      await until(() => {
        const status = store.getExecution(run.id)?.status;

        return status !== "pending" && status !== "running";
      });
      expect(await statusOf(agent.id)).toBe("question");
      await Bun.sleep(300);
      expect(events.of(agent.id).slice(settledAt)).toEqual([]);

      expect((await say(agent.id, "Postgres")).status).toBeLessThan(300);
      await until(async () => (await statusOf(agent.id)) === "idle");
      await until(() => events.of(agent.id).at(-1) === "idle");

      const seen = events.of(agent.id);
      expect(seen.indexOf("question")).toBeGreaterThan(0);
      expect(seen.filter((status) => status === "question")).toHaveLength(1);
      expect(noRepeats(seen)).toBe(true);
    },
  );

  axonTest("a bot request blocks the bot until the owner answers", async () => {
    const { app, bot, statusOf, built, core } = setup([
      [reply("Thanks, noted.")],
    ]);

    const agent = bot("Requester");
    const requests = built(BotRequests.layer, BotRequests);
    const events = await watch(app);
    await until(() => events.of(agent.id).length > 0);

    const asked = await core.runPromise(
      requests.request(agent.id, {
        proposal: agentInput.parse({ name: "Helper" }),
        reason: "I need help",
      }),
    );

    expect(asked.createdAgentId).toBeNull();
    expect(asked.status).toBe("pending");
    await until(() => events.of(agent.id).includes("blocked"));
    expect(await statusOf(agent.id)).toBe("blocked");

    await core.runPromise(requests.decline(agent.id, asked.id));
    await until(async () => (await statusOf(agent.id)) === "idle");
    await until(() => events.of(agent.id).at(-1) === "idle");

    expect(events.of(agent.id)[0]).toBe("idle");
    expect(events.of(agent.id)).toContain("blocked");
    expect(noRepeats(events.of(agent.id))).toBe(true);
  });

  axonTest("a credential request blocks the bot until answered", async () => {
    const { app, bot, statusOf, core } = setup([[reply("Thanks, noted.")]]);

    const agent = bot("Waiting");
    const other = bot("Bystander");
    const secrets = core.runSync(
      Effect.flatMap(BotSecretRequests, Effect.succeed),
    );
    const events = await watch(app);
    await until(() => events.of(agent.id).length > 0);

    await core.runPromise(
      secrets.ask(agent.id, "credential", {
        name: "api",
        hosts: ["example.com"],
        reason: "Needs the API",
      }),
    );

    await until(() => events.of(agent.id).includes("blocked"));
    expect(await statusOf(agent.id)).toBe("blocked");

    await core.runPromise(secrets.decline(agent.id, "credential", "api"));
    await until(async () => (await statusOf(agent.id)) === "idle");
    await until(() => events.of(agent.id).at(-1) === "idle");

    expect(noRepeats(events.of(agent.id))).toBe(true);
    expect(events.of(other.id)).toEqual(["idle"]);
  });

  axonTest(
    "a failed turn shows as failed until the next turn succeeds",
    async () => {
      // The script ends after the tool call, so the model fails the turn.
      const { app, bot, say, statusOf } = setup([
        [callTool("x1", "mcp_missing")],
        [reply("Back again.")],
      ]);

      const agent = bot("Flaky");
      const events = await watch(app);
      await until(() => events.of(agent.id).length > 0);

      await say(agent.id, "Try something");
      await until(async () => (await statusOf(agent.id)) === "failed");
      await until(() => events.of(agent.id).at(-1) === "failed");

      await say(agent.id, "Try again");
      await until(async () => (await statusOf(agent.id)) === "idle");
      await until(() => events.of(agent.id).at(-1) === "idle");

      expect(events.of(agent.id)).toContain("failed");
      expect(noRepeats(events.of(agent.id))).toBe(true);
    },
  );

  axonTest(
    "a newer non-chat conversation never shadows the main chat status",
    async () => {
      const { bot, say, statusOf, store } = setup([[reply("All good.")]]);

      const agent = bot("Main");
      await say(agent.id, "Hi");
      await until(async () => (await statusOf(agent.id)) === "idle");

      await Bun.sleep(10);
      const side = store.createConversation({
        agentId: agent.id,
        title: "Voice call",
      });
      store.createExecution({
        agentId: agent.id,
        conversationId: side.id,
        scheduleId: null,
        submissionId: null,
        requestId: "call:failed",
        prompt: "",
        status: "failed",
        error: "call dropped",
      });

      expect(await statusOf(agent.id)).toBe("idle");
    },
  );
});

function gate() {
  let open!: () => void;

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { opened, open };
}

describe("bot status polling", () => {
  axonTest(
    "the poll moves a running turn from thinking to working",
    async () => {
      const thought = gate();
      const worked = gate();
      const work = defineBotTool({
        name: "mcp_work",
        description: "Work until the test is done",
        parameters: Type.Object({}),
        execute: async () => {
          await worked.opened;

          return { output: [{ type: "text", text: "worked" }] };
        },
      });

      const { app, bot, say, statusOf } = setup(
        [[callTool("w1", "mcp_work"), reply("Done.")]],
        {
          toolGroups: [{ name: "work", tools: [work] }],
          onStart: () => thought.opened,
        },
      );

      const agent = bot("Thinker");
      const events = await watch(app);
      await until(() => events.of(agent.id).length > 0);

      await say(agent.id, "Go");
      await until(() => events.of(agent.id).includes("thinking"));
      expect(events.of(agent.id)).not.toContain("working");

      thought.open();
      await until(() => events.of(agent.id).at(-1) === "working");
      expect(await statusOf(agent.id)).toBe("working");
      worked.open();

      await until(() => events.of(agent.id).at(-1) === "idle");
      expect(events.of(agent.id)).toEqual([
        "idle",
        "thinking",
        "working",
        "idle",
      ]);
    },
  );

  axonTest(
    "a question written in the message that marks it counts",
    async () => {
      const { app, bot, say, statusOf } = setup([
        [
          {
            blocks: [
              { type: "text", text: "Which database?" },
              {
                type: "tool_call",
                call_id: "q1",
                name: MARK_QUESTION_TOOL_NAME,
                args: {},
              },
            ],
          },
          // Axon asks once more after an empty reply.
          reply(""),
          reply(""),
        ],
      ]);

      const agent = bot("Asker");
      const events = await watch(app);
      await until(() => events.of(agent.id).length > 0);

      await say(agent.id, "Set up storage");
      await until(() => events.of(agent.id).at(-1) === "question");
      expect(await statusOf(agent.id)).toBe("question");
    },
  );
});

describe("bot status ordering", () => {
  axonTest("a slow computation never overwrites a newer status", async () => {
    const { app, bot, say, statusOf, service, core } = setup([
      [reply("Hello.")],
    ]);

    const agent = bot("Slow");
    const secrets = core.runSync(
      Effect.flatMap(BotSecretRequests, Effect.succeed),
    );
    const events = await watch(app);
    await until(() => events.of(agent.id).length > 0);

    await say(agent.id, "Hi");
    await until(async () => (await statusOf(agent.id)) === "idle");
    await until(() => events.of(agent.id).at(-1) === "idle");

    const ask = (name: string) =>
      core.runPromise(
        secrets.ask(agent.id, "credential", {
          name,
          hosts: ["example.com"],
          reason: "Needs the API",
        }),
      );

    await ask("first");
    await until(() => events.of(agent.id).at(-1) === "blocked");

    const real = service.runtime.snapshot.bind(service.runtime);
    let slow = true;

    service.runtime.snapshot = async (...args) => {
      const read = await real(...args);

      if (slow) {
        slow = false;
        await Bun.sleep(600);
      }

      return read;
    };

    await core.runPromise(secrets.decline(agent.id, "credential", "first"));
    await until(() => !slow);
    await ask("second");

    await Bun.sleep(1200);
    expect(await statusOf(agent.id)).toBe("blocked");
    expect(events.of(agent.id).at(-1)).toBe("blocked");
    expect(noRepeats(events.of(agent.id))).toBe(true);
  });
});

describe("bot status across accounts", () => {
  test("another account's stream never sees a bot's status", async () => {
    using soma = scriptedSomaServer({ replyDelayMs: 1000 });
    const dataDir = mkdtempSync(join(tmpdir(), "bot-status-accounts-"));
    dirs.push(dataDir);
    const running = await startServer({ dataDir, port: 0, identity: "local" });
    closers.push(() => running.close());

    const signUp = async (suffix: string) => {
      const response = await fetch(
        new URL("/api/auth/sign-up/email", running.server.url),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: `Test ${suffix}`,
            email: `${suffix}@example.test`,
            password: "correct horse battery staple",
          }),
        },
      );

      const body = (await response.json()) as { token: string };

      return { authorization: `Bearer ${body.token}` };
    };

    const first = await signUp(`first-${crypto.randomUUID()}`);
    const second = await signUp(`second-${crypto.randomUUID()}`);

    const json = (headers: Record<string, string>) => ({
      ...headers,
      "content-type": "application/json",
    });

    const url = (path: string) => new URL(path, running.server.url);

    const created = await fetch(url("/v1/agents"), {
      method: "POST",
      headers: json(first),
      body: JSON.stringify({ name: "Private bot", ...soma.model }),
    });

    const agent = (await created.json()) as { id: string };

    const streams = await Promise.all(
      [first, second].map(async (headers) => {
        const frames: Array<StatusFrame> = [];
        const response = await fetch(url("/v1/events"), { headers });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();

        const reading = (async () => {
          let buffer = "";

          for (;;) {
            const { value, done } = await reader.read();

            if (done) {
              return;
            }
            buffer += decoder.decode(value, { stream: true });

            for (const match of buffer.matchAll(
              /event: bot-status\ndata: (.*)\n\n/g,
            )) {
              frames.push(JSON.parse(match[1]!));
            }
            buffer = buffer.slice(buffer.lastIndexOf("\n\n") + 2);
          }
        })();

        closers.push(async () => {
          await reader.cancel();
          await reading;
        });

        return frames;
      }),
    );

    const [owned, foreign] = streams;
    await until(() => owned!.some((frame) => frame.agentId === agent.id));

    await fetch(url(`/v1/agents/${agent.id}/messages`), {
      method: "POST",
      headers: json(first),
      body: JSON.stringify({
        content: "hello",
        requestId: crypto.randomUUID(),
      }),
    });
    await until(() => owned!.some((frame) => frame.status !== "idle"));
    await Bun.sleep(300);

    expect(foreign).toEqual([]);

    const secondList = await fetch(url("/v1/agents"), { headers: second });
    expect(await secondList.json()).toEqual([]);
  });
});
