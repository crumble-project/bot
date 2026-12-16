import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test } from "bun:test";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { agentRuntime, closeAgentRuntimes } from "../../test/support/runtime";
import { AXON_NOT_CONFIGURED, notOnSoma } from "../bots/runtime";
import type { AgentRuntime } from "../bots/runtime";
import { ASSISTANT_ENTRY, MESSAGE_ENTRY } from "../transcript/entries";
import { formatEntryId } from "../shared/entry-ids";
import { axonFromEnv, axonSessionKey } from "./engine";
import type { AxonOptions } from "./engine";
import { startAxon } from "./rpc";
import type { AxonProcess } from "./rpc";

const bin =
  process.env["CRUMBLE_AXON_TEST_BIN"] ??
  resolve(import.meta.dir, "../../../../.local/axon");
const available = existsSync(bin);
const axonTest = available ? test : test.skip;

const directories: Array<string> = [];

afterEach(async () => {
  await closeAgentRuntimes();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const STALLED_GUEST = ["/bin/sh", "-c", "while read line; do :; done"];

const text = (value: string) => ({
  blocks: [{ type: "text", text: value }],
});

const bash = (id: string) => ({
  blocks: [
    { type: "tool_call", call_id: id, name: "bash", args: { command: "pwd" } },
  ],
});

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

type Setup = {
  dataDir?: string;
  settings?: Map<string, JsonValue>;
  replies?: Array<JsonValue>;
  scripted?: boolean;
  guest?: boolean | Array<string>;
  frozen?: () => boolean;
  onStart?: (axon: AxonProcess) => void | Promise<void>;
  disabled?: boolean;
};

function setup(options: Setup = {}) {
  const dataDir =
    options.dataDir ?? mkdtempSync(join(tmpdir(), "crumble-axon-engine-"));

  if (!options.dataDir) {
    directories.push(dataDir);
  }

  const settings = options.settings ?? new Map<string, JsonValue>();
  const script = { replies: options.replies ?? [text("Hello from Axon.")] };
  const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);

  const axon: AxonOptions = {
    bin,
    settings: {
      get: async (key) => settings.get(key),
      set: async (key, value) => {
        if (options.frozen?.()) {
          return;
        }
        settings.set(key, value);
      },
    },
    start: async (launch) => {
      const process = await startAxon(launch);
      await options.onStart?.(process);
      return process;
    },
    ...(options.scripted !== false && {
      scriptedModel: () => ({ replies: script.replies }),
    }),
    ...(options.guest && {
      guest: async () => ({
        command: Array.isArray(options.guest) ? options.guest : STALLED_GUEST,
        revoke: () => {},
      }),
    }),
  };

  const runtime = agentRuntime(
    { models, ...(!options.disabled && { axon }) },
    { dataDir },
  );

  return { runtime, faux, settings, script, dataDir };
}

// A turn from before the move to Axon, written to the chat as the legacy
// import writes it.
async function earlierTurn(
  runtime: AgentRuntime,
  agent: Agent,
  question: string,
  answer: string,
) {
  const chat = await runtime.chat(agent);
  const requestId = `earlier-${crypto.randomUUID()}`;
  const write = async (
    suffix: string,
    entry: Parameters<typeof chat.submit>[0]["entry"],
  ) =>
    (
      await chat.submit(
        { type: "write", requestId: `${requestId}${suffix}`, entry },
        BACKGROUND_CONTEXT,
      )
    ).wait(BACKGROUND_CONTEXT);

  await write("", {
    kind: MESSAGE_ENTRY,
    data: { requestId, text: question },
    model: [{ role: "user", content: question, timestamp: 0 }],
  });
  await write(":reply", {
    kind: ASSISTANT_ENTRY,
    model: [
      {
        role: "assistant",
        content: [{ type: "text", text: answer }],
        api: "faux",
        provider: "faux",
        model: "test",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 0,
      },
    ],
  });
}

async function turn(
  runtime: AgentRuntime,
  agent: Agent,
  conversation: string,
  message: string,
) {
  const requestId = `request-${crypto.randomUUID()}`;
  const submissionId = await runtime.submit(
    agent,
    conversation,
    message,
    requestId,
  );

  return { submissionId, settled: await runtime.wait(submissionId, agent) };
}

const assistantTexts = async (
  runtime: AgentRuntime,
  agent: Agent,
  conversation: string,
) =>
  (await runtime.snapshot(agent, conversation)).messages
    .filter((message) => message.role === "assistant")
    .map((message) => message.content);

function axonFiles(dataDir: string, agentId: string) {
  const walk = (path: string): Array<string> =>
    statSync(path).isDirectory()
      ? readdirSync(path).flatMap((name) => walk(join(path, name)))
      : [path];

  return walk(join(dataDir, "axon", agentId))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
}

function guestCalls(path: string) {
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.includes('"method":"call"')).length
    : 0;
}

async function untilGuestCall(path: string) {
  for (let attempt = 0; attempt < 200 && !guestCalls(path); attempt++) {
    await Bun.sleep(10);
  }
}

function sessionLogs(dataDir: string, agentId: string) {
  const root = join(dataDir, "axon", agentId, "sessions");

  return readdirSync(root, { recursive: true }).filter(
    (name) => typeof name === "string" && name.endsWith(".jsonl"),
  );
}

function signal() {
  let fire = () => {};
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });

  return { fire: () => fire(), fired };
}

async function crashMidTool(settings: Map<string, JsonValue>) {
  const first = setup({
    settings,
    guest: true,
    replies: [bash("c1"), text("never")],
    onStart: onToolStart((axon) => axon.kill()),
  });
  const agent = makeAgent();
  const conversation = await first.runtime.openChat(agent);
  const submissionId = await first.runtime.submit(
    agent,
    conversation,
    "Check the folder",
    "request-crash",
  );

  await expect(first.runtime.wait(submissionId, agent)).rejects.toThrow();
  await first.runtime.close();

  return { agent, conversation, submissionId, dataDir: first.dataDir };
}

function onToolStart(action: (axon: AxonProcess) => void) {
  return (axon: AxonProcess) => {
    axon.onNotification((notification) => {
      const data = notification["data"];

      if (
        notification.type === "event" &&
        notification["kind"] === "tool_start" &&
        data !== null &&
        typeof data === "object"
      ) {
        action(axon);
      }
    });
  };
}

axonTest("a bot answers on Axon and the reply shows in the chat", async () => {
  const { runtime, faux } = setup();
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);

  const { submissionId, settled } = await turn(
    runtime,
    agent,
    conversation,
    "Say hello",
  );

  expect(submissionId.startsWith("axon:")).toBe(true);
  expect(settled.status).toBe("done");
  expect(faux.state.callCount).toBe(0);

  const messages = (await runtime.snapshot(agent, conversation)).messages;
  expect(messages.map(({ role, content }) => [role, content])).toEqual([
    ["user", "Say hello"],
    ["assistant", "Hello from Axon."],
  ]);
  expect(await runtime.response(agent, conversation, submissionId)).toEqual([
    "Hello from Axon.",
  ]);
});

axonTest(
  "earlier chat history stays visible and is seeded into Axon",
  async () => {
    const { runtime, dataDir } = setup();
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    await earlierTurn(
      runtime,
      agent,
      "Where is the tea kept?",
      "Tea is in the cupboard.",
    );

    await turn(runtime, agent, conversation, "And the sugar?");

    expect(await assistantTexts(runtime, agent, conversation)).toEqual([
      "Tea is in the cupboard.",
      "Hello from Axon.",
    ]);
    const log = axonFiles(dataDir, agent.id);
    expect(log).toContain("Where is the tea kept?");
    expect(log).toContain("Tea is in the cupboard.");
    expect(log).toContain("crumble.history");
  },
);

axonTest(
  "an Axon turn interrupted by a crash is published once on recovery",
  async () => {
    const settings = new Map<string, JsonValue>();
    const first = setup({
      settings,
      guest: true,
      replies: [bash("c1"), text("never")],
      onStart: onToolStart((axon) => axon.kill()),
    });
    const agent = makeAgent();
    const conversation = await first.runtime.openChat(agent);
    const submissionId = await first.runtime.submit(
      agent,
      conversation,
      "Check the folder",
      "request-crash",
    );

    await expect(first.runtime.wait(submissionId, agent)).rejects.toThrow();
    await first.runtime.close();

    const second = setup({
      dataDir: first.dataDir,
      settings,
      replies: [text("Recovered after the crash.")],
    });

    expect((await second.runtime.wait(submissionId, agent)).status).toBe(
      "done",
    );
    expect((await second.runtime.wait(submissionId, agent)).status).toBe(
      "done",
    );

    const replies = await assistantTexts(second.runtime, agent, conversation);
    expect(replies).toEqual(["Recovered after the crash."]);
    expect(
      await second.runtime.response(agent, conversation, submissionId),
    ).toEqual(["Recovered after the crash."]);
  },
);

axonTest("stopping the chat aborts the running Axon turn", async () => {
  let stop = () => {};
  const { runtime } = setup({
    guest: true,
    replies: [bash("c1"), text("never")],
    onStart: onToolStart(() => stop()),
  });
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  stop = () => void runtime.abort(agent, conversation);

  const { settled } = await turn(runtime, agent, conversation, "Run it");

  expect(settled.status).toBe("unanswered");
  expect("reason" in settled && settled.reason).toBe("aborted");
  expect(await assistantTexts(runtime, agent, conversation)).toEqual([]);
});

// Runs a turn whose first guest call the Axon process dies on, after Axon
// committed the turn but before Crumble saw it, as a server crash would.
async function crashAfterGuestCall() {
  const settings = new Map<string, JsonValue>();
  const dataDir = mkdtempSync(join(tmpdir(), "crumble-axon-engine-"));
  directories.push(dataDir);
  const connections = join(dataDir, "guest-connections");
  const countingGuest = [
    "/bin/sh",
    "-c",
    'while read line; do echo "$line" >> "$0"; case "$line" in *\'"hello"\'*) echo \'{"id":1,"result":{"version":1,"tools":["bash","edit","read","write"]}}\';; esac; done',
    connections,
  ];
  let crashed = false;
  const first = setup({
    dataDir,
    settings,
    guest: countingGuest,
    frozen: () => crashed,
    replies: [bash("c1"), text("never")],
    onStart: (axon) => {
      axon.onNotification((notification) => {
        if (
          notification.type === "event" &&
          notification["kind"] === "committed"
        ) {
          crashed = true;
        }
      });
      onToolStart((process) => {
        void untilGuestCall(connections).then(() => process.kill());
      })(axon);
    },
  });
  const agent = makeAgent();
  const conversation = await first.runtime.openChat(agent);
  const submissionId = await first.runtime.submit(
    agent,
    conversation,
    "Delete the old branch",
    "request-window",
  );

  await expect(first.runtime.wait(submissionId, agent)).rejects.toThrow();
  await first.runtime.close();
  expect(guestCalls(connections)).toBe(1);
  expect(settings.get(axonSessionKey(agent.id))).toBeDefined();

  return {
    settings,
    dataDir,
    connections,
    countingGuest,
    agent,
    conversation,
    submissionId,
  };
}

axonTest(
  "a turn that may have run in a saved session whose log is gone is not run again",
  async () => {
    const crashed = await crashAfterGuestCall();
    const { settings, dataDir, connections, agent, conversation } = crashed;
    const saved = settings.get(axonSessionKey(agent.id));
    for (const log of sessionLogs(dataDir, agent.id)) {
      rmSync(join(dataDir, "axon", agent.id, "sessions", String(log)));
    }

    const second = setup({
      dataDir,
      settings,
      guest: crashed.countingGuest,
      replies: [bash("c2"), text("Deleted it again.")],
    });

    await expect(
      second.runtime.wait(crashed.submissionId, agent),
    ).rejects.toThrow(/may already have run/);
    const resubmitted = await second.runtime.submit(
      agent,
      conversation,
      "Delete the old branch",
      "request-window",
    );
    await expect(second.runtime.wait(resubmitted, agent)).rejects.toThrow(
      /may already have run/,
    );
    expect(guestCalls(connections)).toBe(1);
    expect(sessionLogs(dataDir, agent.id)).toEqual([]);
    expect(settings.get(axonSessionKey(agent.id))).toEqual(saved);
    expect(await assistantTexts(second.runtime, agent, conversation)).toEqual(
      [],
    );

    second.script.replies = [text("A new turn runs in a new session.")];
    const { settled } = await turn(
      second.runtime,
      agent,
      conversation,
      "Anything else?",
    );
    expect(settled.status).toBe("done");
    expect(guestCalls(connections)).toBe(1);
    expect(settings.get(axonSessionKey(agent.id))).not.toEqual(saved);

    // The new session has a log, but the earlier turn was sent to the old one.
    await expect(
      second.runtime.wait(crashed.submissionId, agent),
    ).rejects.toThrow(/may already have run/);
    expect(guestCalls(connections)).toBe(1);
  },
);

axonTest(
  "a later turn keeps the marker of an earlier turn it did not recover",
  async () => {
    const crashed = await crashAfterGuestCall();
    const { settings, dataDir, connections, agent, conversation } = crashed;

    const second = setup({
      dataDir,
      settings,
      guest: crashed.countingGuest,
      replies: [text("Later answer.")],
    });
    const { settled } = await turn(
      second.runtime,
      agent,
      conversation,
      "A later question",
    );
    expect(settled.status).toBe("done");

    for (const log of sessionLogs(dataDir, agent.id)) {
      rmSync(join(dataDir, "axon", agent.id, "sessions", String(log)));
    }
    second.script.replies = [bash("c2"), text("Deleted it again.")];

    await expect(
      second.runtime.wait(crashed.submissionId, agent),
    ).rejects.toThrow(/may already have run/);
    expect(guestCalls(connections)).toBe(1);
  },
);

axonTest(
  "a marker saved as a bare request ID still blocks a rerun without the log",
  async () => {
    const crashed = await crashAfterGuestCall();
    const { settings, dataDir, connections, agent } = crashed;
    const saved = settings.get(axonSessionKey(agent.id)) as {
      dispatched: Array<{ requestId: string }>;
    };
    settings.set(axonSessionKey(agent.id), {
      ...saved,
      dispatched: saved.dispatched.map((marker) => marker.requestId),
    });
    for (const log of sessionLogs(dataDir, agent.id)) {
      rmSync(join(dataDir, "axon", agent.id, "sessions", String(log)));
    }

    const second = setup({
      dataDir,
      settings,
      guest: crashed.countingGuest,
      replies: [bash("c2"), text("Deleted it again.")],
    });

    await expect(
      second.runtime.wait(crashed.submissionId, agent),
    ).rejects.toThrow(/may already have run/);
    expect(guestCalls(connections)).toBe(1);
  },
);

axonTest("markers of published turns are dropped", async () => {
  const { runtime, settings, script } = setup();
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);

  for (const question of ["One", "Two", "Three"]) {
    script.replies = [text(`Answer to ${question}.`)];
    const { settled } = await turn(runtime, agent, conversation, question);
    expect(settled.status).toBe("done");
  }

  const saved = settings.get(axonSessionKey(agent.id)) as {
    dispatched?: Array<unknown>;
  };
  // Only the latest turn's marker is left until the next turn reads it.
  expect(saved.dispatched).toHaveLength(1);
});

axonTest(
  "a crash right after Axon accepts a turn resumes its session and does not rerun tools",
  async () => {
    const crashed = await crashAfterGuestCall();
    const { settings, dataDir, connections, agent, conversation } = crashed;
    const submissionId = crashed.submissionId;
    const countingGuest = crashed.countingGuest;

    const second = setup({
      dataDir,
      settings,
      guest: countingGuest,
      replies: [text("The earlier command may have run; checking first.")],
    });

    expect((await second.runtime.wait(submissionId, agent)).status).toBe(
      "done",
    );
    expect(guestCalls(connections)).toBe(1);
    expect(sessionLogs(dataDir, agent.id)).toHaveLength(1);
    expect(await assistantTexts(second.runtime, agent, conversation)).toEqual([
      "The earlier command may have run; checking first.",
    ]);
  },
);

axonTest(
  "a saved session that Axon never wrote starts fresh with the full history",
  async () => {
    const { runtime, settings, dataDir } = setup();
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    await earlierTurn(runtime, agent, "Earlier question", "Earlier answer.");

    settings.set(axonSessionKey(agent.id), {
      sessionId: "0199aaaa-0000-7000-8000-000000000000",
      syncedThrough: 999,
    });

    const { settled } = await turn(
      runtime,
      agent,
      conversation,
      "Axon question",
    );

    expect(settled.status).toBe("done");
    expect(axonFiles(dataDir, agent.id)).toContain("Earlier question");
    expect(settings.get(axonSessionKey(agent.id))).not.toMatchObject({
      sessionId: "0199aaaa-0000-7000-8000-000000000000",
    });
  },
);

axonTest("a saved session that Axon can't resume fails closed", async () => {
  const { runtime, settings, dataDir } = setup();
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  await earlierTurn(runtime, agent, "Earlier question", "Earlier answer.");

  const saved = {
    sessionId: "0199aaaa-0000-7000-8000-000000000000",
    syncedThrough: null,
  };
  const logs = join(dataDir, "axon", agent.id, "sessions", "--elsewhere--");
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, `2026-01-01T00-00-00-000Z_${saved.sessionId}.jsonl`),
    "not a session log\n",
  );
  settings.set(axonSessionKey(agent.id), saved);

  await expect(
    turn(runtime, agent, conversation, "Axon question"),
  ).rejects.toThrow(/could not resume/);

  expect(settings.get(axonSessionKey(agent.id))).toEqual(saved);
  const messages = (await runtime.snapshot(agent, conversation)).messages;
  expect(messages.map((message) => message.content)).toContain(
    "Earlier question",
  );
  expect(messages.map((message) => message.content)).toContain(
    "Earlier answer.",
  );
});

axonTest(
  "a bot on a non-Soma provider is refused before anything is written",
  async () => {
    const { runtime } = setup({ scripted: false });
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    await earlierTurn(runtime, agent, "Earlier question", "Earlier answer.");

    await expect(
      turn(runtime, agent, conversation, "Hello"),
    ).rejects.toMatchObject({ _tag: "Unavailable", message: notOnSoma(agent) });
    expect(await assistantTexts(runtime, agent, conversation)).toEqual([
      "Earlier answer.",
    ]);
    expect(
      (await runtime.snapshot(agent, conversation)).messages.map(
        (message) => message.content,
      ),
    ).toEqual(["Earlier question", "Earlier answer."]);
  },
);

test("without CRUMBLE_AXON_BIN no bot runs on Axon", () => {
  expect(axonFromEnv({})).toBeUndefined();
  expect(axonFromEnv({ CRUMBLE_AXON_BIN: "  " })).toBeUndefined();
  expect(axonFromEnv({ CRUMBLE_AXON_BIN: " /bin/axon " })).toEqual({
    bin: "/bin/axon",
    asides: true,
  });
});

test("without Axon a bot's turn is refused and nothing is written", async () => {
  const disabled = agentRuntime({ models: createModels() });
  const agent = makeAgent();
  const conversation = await disabled.openChat(agent);
  const refused = { _tag: "Unavailable", message: AXON_NOT_CONFIGURED };

  await expect(
    disabled.submit(agent, conversation, "Hello", "request-1"),
  ).rejects.toMatchObject(refused);
  await expect(disabled.wait("axon:request-1", agent)).rejects.toMatchObject(
    refused,
  );
  expect((await disabled.snapshot(agent, conversation)).messages).toEqual([]);
});

axonTest(
  "a fresh Axon session is seeded with the earlier Axon-era turns",
  async () => {
    const { runtime, script, dataDir } = setup();
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    await turn(runtime, agent, conversation, "Remember: blue");

    rmSync(join(dataDir, "axon", agent.id, "sessions"), {
      recursive: true,
      force: true,
    });
    script.replies = [text("Fresh session reply.")];
    const { settled } = await turn(runtime, agent, conversation, "What color?");

    expect(settled.status).toBe("done");
    const log = axonFiles(dataDir, agent.id);
    expect(log).toContain("Remember: blue");
    expect(log).toContain("Hello from Axon.");
  },
);

axonTest(
  "a retried submit of an aborted queued turn does not run it",
  async () => {
    const toolStarted = signal();
    const { runtime, script, dataDir } = setup({
      guest: true,
      replies: [bash("c1"), text("never")],
      onStart: onToolStart(toolStarted.fire),
    });
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    const first = await runtime.submit(
      agent,
      conversation,
      "Run it",
      "request-first",
    );
    await toolStarted.fired;
    const queued = await runtime.submit(
      agent,
      conversation,
      "Queued behind",
      "request-queued",
    );

    await runtime.abort(agent, conversation);
    expect((await runtime.wait(first, agent)).status).toBe("unanswered");
    expect((await runtime.wait(queued, agent)).status).toBe("unanswered");

    script.replies = [text("The queued turn ran.")];
    const retried = await runtime.submit(
      agent,
      conversation,
      "Queued behind",
      "request-queued",
    );
    const settled = await runtime.wait(retried, agent);

    expect("reason" in settled && settled.reason).toBe("aborted");
    expect(axonFiles(dataDir, agent.id)).not.toContain("Queued behind");
    expect(await assistantTexts(runtime, agent, conversation)).toEqual([]);
  },
);

axonTest(
  "stopping a turn while Axon starts never sends the prompt",
  async () => {
    let stop = async () => {};
    let operations = 0;
    const { runtime } = setup({
      onStart: (axon) => {
        axon.onNotification((notification) => {
          operations += notification.type === "operation_started" ? 1 : 0;
        });
        return stop();
      },
    });
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    stop = () => runtime.abort(agent, conversation);

    const { settled } = await turn(
      runtime,
      agent,
      conversation,
      "Never prompted",
    );

    expect("reason" in settled && settled.reason).toBe("aborted");
    expect(operations).toBe(0);
  },
);

axonTest(
  "recovering a turn queued behind a running one leaves no unhandled rejection",
  async () => {
    const unhandled: Array<unknown> = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);

    try {
      const toolStarted = signal();
      const { runtime } = setup({
        guest: true,
        replies: [bash("c1"), text("never")],
        onStart: onToolStart(toolStarted.fire),
      });
      const agent = makeAgent();
      const conversation = await runtime.openChat(agent);
      const running = turn(runtime, agent, conversation, "Run it");
      await toolStarted.fired;

      const missing = runtime.wait("axon:request-missing", agent);
      await Bun.sleep(50);
      await runtime.abort(agent, conversation);

      await running;
      await expect(missing).rejects.toThrow(/missing from the chat/);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  },
);

axonTest(
  "a chat entry written between a crash and recovery doesn't hide the recovered reply",
  async () => {
    const settings = new Map<string, JsonValue>();
    const crashed = await crashMidTool(settings);
    const { agent, conversation, submissionId } = crashed;
    const second = setup({
      dataDir: crashed.dataDir,
      settings,
      replies: [text("Recovered after the crash.")],
    });

    const chat = await second.runtime.chat(agent);
    const written = await chat.submit(
      {
        type: "write",
        requestId: "request-between",
        entry: {
          kind: "crumble.message",
          model: [{ role: "user", content: "Anything new?", timestamp: 0 }],
        },
      },
      BACKGROUND_CONTEXT,
    );
    await written.wait(BACKGROUND_CONTEXT);

    expect((await second.runtime.wait(submissionId, agent)).status).toBe(
      "done",
    );
    expect(
      await second.runtime.response(agent, conversation, submissionId),
    ).toEqual(["Recovered after the crash."]);
  },
);

axonTest("every assistant text of a turn is published in order", async () => {
  const { runtime } = setup({
    replies: [
      {
        blocks: [
          { type: "text", text: "Checking the folder." },
          ...bash("c1").blocks,
        ],
      },
      text("All done."),
    ],
  });
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);

  const { submissionId, settled } = await turn(
    runtime,
    agent,
    conversation,
    "Look around",
  );

  expect(settled.status).toBe("done");
  expect(await runtime.response(agent, conversation, submissionId)).toEqual([
    "Checking the folder.\n\nAll done.",
  ]);
});

axonTest(
  "stopping another conversation of the bot leaves its Axon turn running",
  async () => {
    let stopOther = async () => {};
    const { runtime } = setup({ onStart: () => stopOther() });
    const agent = makeAgent();
    const conversation = await runtime.openChat(agent);
    stopOther = () => runtime.abort(agent, formatEntryId(agent.id, 999_999));

    const { settled } = await turn(runtime, agent, conversation, "Say hello");

    expect(settled.status).toBe("done");
  },
);
