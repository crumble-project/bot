import { Effect } from "effect";
import { afterEach, expect, test as bunTest } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, Type } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import type { RuntimeCallbacks } from "./runtime";
import { hostModels } from "../providers/providers";
import { somaProvider } from "../providers/soma/plugin";
import { ProviderCredentials } from "../providers/provider-credentials";
import { Store } from "../../test/support/store";
import { agentInput, type Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { AgentRepository } from "../bot-store/agent-repository";
import { readProfile } from "../bot-store/profile-folder";
import { defineBotTool } from "../bot-ports/bot-tools";
import type { BotToolGroup } from "../bot-ports/bot-tools";
import {
  agentRuntime,
  axonTest as test,
  callTool,
  say,
  scriptedAxon,
} from "../../test/support/runtime";
import type { ScriptedTurn } from "../../test/support/runtime";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const makeAgent = (): Agent => ({
  ...agentInput.parse({ name: "Test" }),
  avatar: defaultAvatarDefinition("test"),
  memory: "",
  id: crypto.randomUUID(),
  provider: "faux" as never,
  model: "test",
  createdAt: "",
  updatedAt: "",
});

function heldTool() {
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();

  const tool = defineBotTool({
    name: "mcp_blocked",
    description: "Wait for the test",
    parameters: Type.Object({}),
    execute: async () => {
      started.resolve();
      await held.promise;

      return { output: [{ type: "text", text: "tool finished" }] };
    },
  });

  return {
    group: { name: "blocked", tools: [tool] } satisfies BotToolGroup,
    started: started.promise,
    release: held.resolve,
  };
}

function setup(
  turns: Array<ScriptedTurn> = [],
  options: Partial<RuntimeCallbacks> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "crumble-runtime-"));
  directories.push(directory);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const scripted = scriptedAxon(turns);
  const runtime = agentRuntime(
    { ...options, models, axon: scripted.axon },
    { dataDir: directory },
  );

  return { runtime, faux, scripted, directory };
}

const roles = (messages: Array<{ role: string; content: string }>) =>
  messages.map(({ role, content }) => ({ role, content }));

test("a turn without a workspace has no workspace tools, so it can't reach the host filesystem", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-host-runtime-"));
  directories.push(directory);
  const path = join(directory, "protected.txt");
  writeFileSync(path, "host-only content");
  const { runtime, scripted } = setup([
    [
      callTool("r1", "read", { path }),
      callTool("b1", "bash", { command: `printf overwritten > '${path}'` }),
      say("Unavailable."),
    ],
  ]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  expect(
    (
      await runtime.wait(
        await runtime.submit(
          agent,
          conversation,
          "Try accessing files",
          "files",
        ),
        agent,
      )
    ).status,
  ).toBe("done");
  expect(
    scripted.requests[0]?.find((request) => request.method === "set_tools")
      ?.params["builtins"],
  ).toEqual([]);
  expect(JSON.stringify(await runtime.history(agent))).not.toContain(
    "host-only content",
  );
  expect(await Bun.file(path).text()).toBe("host-only content");
});

bunTest("chat updates avatar.json through write_file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-avatar-runtime-"));
  directories.push(directory);
  const store = new Store(directory);
  const stored = store.createAgent(
    agentInput.parse({ name: "Aster", tools: [] }),
  );
  const repo = store.run(AgentRepository);
  const agent = { ...stored, provider: "faux" as never, model: "test" };
  const { runtime, scripted } = setup(
    [
      [
        callTool("w1", "write_file", {
          path: "avatar.json",
          content: JSON.stringify({ ...agent.avatar, color: "#123456" }),
        }),
        say("Saved."),
      ],
    ],
    {
      currentAgent: (snapshot) => store.getAgent(snapshot.id),
      writeProfile: (id, patch, expected) =>
        store.runtime.runPromise(repo.update(id, patch, expected)),
    },
  );
  try {
    const conversation = await runtime.openChat(agent);
    expect(
      (
        await runtime.wait(
          await runtime.submit(
            agent,
            conversation,
            "Change your body color",
            "avatar",
          ),
          agent,
        )
      ).status,
    ).toBe("done");
    const offered = scripted.offered()[0];
    expect(offered).toEqual(
      expect.arrayContaining(["read_file", "write_file", "edit_file"]),
    );
    expect(offered).not.toContain("memory");
    expect(offered).not.toContain("avatar");
    expect(
      readProfile(join(directory, "profiles"), agent.id).avatar.color,
    ).toBe("#123456");
  } finally {
    store.close();
  }
});

bunTest("saved credentials rotate without opening a new runtime", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-credentials-"));
  directories.push(directory);

  const credentials = new Store(directory).runtime.runSync(
    ProviderCredentials.use(Effect.succeed),
  );

  const models = hostModels(credentials, [{ provider: somaProvider({}) }]);

  for (const key of ["first-test-key", "second-test-key"]) {
    await credentials.modify("soma", async () => ({
      type: "api_key",
      key,
      env: { SOMA_URL: "http://127.0.0.1:7662" },
    }));
    expect((await models.getAuth("soma"))?.auth.apiKey).toBe(key);
  }
});

test("each chat turn receives a fresh server clock and timezone", async () => {
  const { runtime, scripted } = setup();
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  const boundaries: [number, number][] = [];

  for (const requestId of ["one", "two"]) {
    const earliest = Date.now();

    const result = await runtime.wait(
      await runtime.submit(agent, conversation, "What time is it?", requestId),
      agent,
    );

    expect(result.status).toBe("done");
    boundaries.push([earliest, Date.now()]);
    await Bun.sleep(5);
  }

  const prompts = scripted.prompts();
  expect(prompts).toHaveLength(2);

  for (const [index, prompt] of prompts.entries()) {
    const times = [
      ...prompt.matchAll(/Current server time \(UTC\): ([\dT:.Z-]+)/g),
    ];

    expect(times).toHaveLength(1);
    const timestamp = Date.parse(times[0]![1]!);
    expect(timestamp).toBeGreaterThanOrEqual(boundaries[index]![0]);
    expect(timestamp).toBeLessThanOrEqual(boundaries[index]![1]);
    expect(prompt).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
});

test.each(["replaced", "cleared"] as const)(
  "an open chat uses the admitted identity, instructions and %s memory from its first turn",
  async (change) => {
    const { runtime, scripted } = setup([], {
      readProfileFile: () => "unrelated store revision",
    });
    const initial = {
      ...makeAgent(),
      name: "Copper Finch",
      instructions: "Write in copper ink.",
      memory: "Workshop opens at sunrise.",
    };
    const conversation = await runtime.openChat(initial);
    const first = {
      ...initial,
      name: "Silver Wren",
      instructions: "Write in silver ink.",
      memory: "Workshop opens at noon.",
    };
    const second = {
      ...first,
      name: "Golden Lark",
      instructions: "Write in gold ink.",
      memory: change === "cleared" ? "" : "Workshop opens at dusk.",
    };
    for (const [index, profile] of [first, second].entries()) {
      const submission = await runtime.submit(
        profile,
        conversation,
        "Hello",
        `hello-${index}`,
      );
      expect((await runtime.wait(submission, profile)).status).toBe("done");
    }
    const prompts = scripted.prompts();
    expect(prompts).toHaveLength(2);
    for (const [index, profile] of [first, second].entries()) {
      const prompt = prompts[index]!;
      expect(prompt).toContain(`You are ${profile.name}`);
      expect(prompt).toContain(profile.instructions);
      if (profile.memory) expect(prompt).toContain(profile.memory);
      expect(prompt).not.toContain(initial.name);
      expect(prompt).not.toContain(initial.instructions);
      expect(prompt).not.toContain(initial.memory);
      expect(prompt).not.toContain("unrelated store revision");
    }
    expect(prompts[1]).not.toContain(first.name);
    expect(prompts[1]).not.toContain(first.instructions);
    expect(prompts[1]).not.toContain(first.memory);
  },
);

test("profile edits and memory reach the next request without leaking between agents", async () => {
  const { runtime, scripted } = setup([], {
    readProfileFile: () => {
      throw new Error("Prompt configuration must use the admitted profile");
    },
  });

  const a = { ...makeAgent(), memory: "private:first-bot" },
    b = { ...makeAgent(), memory: "private:second-bot" };

  const ca = await runtime.openChat(a),
    cb = await runtime.openChat(b);

  await runtime.wait(await runtime.submit(a, ca, "first", "one"), a);
  await runtime.wait(
    await runtime.submit(
      {
        ...a,
        instructions: "New personality",
      },
      ca,
      "second",
      "two",
    ),
    a,
  );
  await runtime.wait(await runtime.submit(b, cb, "third", "three"), b);
  const requests = scripted.prompts();
  expect(requests[1]).toContain("New personality");
  expect(requests[1]).toContain(a.memory);
  expect(requests[2]).toContain(b.memory);
  expect(requests[2]).not.toContain(a.memory);
  await expect(runtime.snapshot(b, ca)).rejects.toThrow(
    "Conversation belongs to a different agent",
  );
});

test("a tool group's prompt section follows the group across turns", async () => {
  let enabled = false;
  const group: BotToolGroup = {
    name: "noted",
    sections: [
      { key: "noted", render: async () => "Standing note" },
      { key: "silent", render: () => undefined },
    ],
  };
  const { runtime, scripted } = setup([], {
    toolGroups: () => (enabled ? [group] : []),
  });
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  for (const [id, on] of [
    ["one", false],
    ["two", true],
    ["three", false],
  ] as const) {
    enabled = on;
    const settled = await runtime.wait(
      await runtime.submit(agent, conversation, id, id),
      agent,
    );
    expect(settled.status).toBe("done");
  }
  const prompts = scripted.prompts();
  expect(prompts.map((prompt) => prompt.includes("Standing note"))).toEqual([
    false,
    true,
    false,
  ]);
  expect(prompts[1]).toContain(
    JSON.stringify("<noted>\nStanding note\n</noted>"),
  );
  expect(prompts[1]).not.toContain("<silent>");
});

test("installed tools are offered, executed and revoked", async () => {
  let enabled = true,
    calls = 0;

  const tool = defineBotTool({
    name: "mcp_example",
    description: "Read example",
    parameters: Type.Object({}),
    execute: async () => {
      calls++;

      return { output: [{ type: "text", text: "tool result" }] };
    },
  });

  const { runtime, scripted } = setup(
    [[callTool("e1", "mcp_example"), say("finished")], [say("revoked")]],
    { toolGroups: () => (enabled ? [{ name: "example", tools: [tool] }] : []) },
  );

  const a = makeAgent();
  const conversation = await runtime.openChat(a);

  const settled = await runtime.wait(
    await runtime.submit(a, conversation, "use tool", "first"),
    a,
  );

  expect(settled.status).toBe("done");
  expect(calls).toBe(1);
  expect(scripted.offered()[0]).toContain("mcp_example");
  expect(roles((await runtime.snapshot(a, conversation)).messages)).toEqual([
    { role: "user", content: "use tool" },
    { role: "assistant", content: "finished" },
  ]);
  enabled = false;
  expect(
    (
      await runtime.wait(
        await runtime.submit(a, conversation, "next", "second"),
        a,
      )
    ).status,
  ).toBe("done");
  expect(scripted.offered()[1]).not.toContain("mcp_example");
});

test("cancelling a turn settles it unanswered and shows none of its text", async () => {
  const { group, started } = heldTool();
  const { runtime } = setup(
    [
      [
        {
          blocks: [
            { type: "text", text: "A deliberately long response." },
            {
              type: "tool_call",
              call_id: "h1",
              name: "mcp_blocked",
              args: {},
            },
          ],
        },
        say("never"),
      ],
    ],
    { toolGroups: () => [group] },
  );
  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  const snapshots: Awaited<ReturnType<typeof runtime.snapshot>>[] = [];

  const stop = await runtime.watch(a, conversation, (snapshot) => {
    snapshots.push(snapshot);
  });

  const submission = await runtime.submit(a, conversation, "go", "cancel-test");
  await started;
  const running = await runtime.snapshot(a, conversation);
  expect(running.status).toBe("running");
  expect(running.partial).toBe("");
  const aborted = performance.now();
  await runtime.abort(a, conversation);
  const settled = await runtime.wait(submission, a);
  expect(performance.now() - aborted).toBeLessThan(2000);
  expect(settled.status).toBe("unanswered");
  const cancelled = await runtime.snapshot(a, conversation);
  expect(cancelled.status).toBe("idle");
  expect(cancelled.messages.map((message) => message.content)).toEqual(["go"]);
  expect(
    (await runtime.history(a)).messages.some((message) =>
      message.content.includes("A deliberately long response"),
    ),
  ).toBe(false);
  expect(snapshots.length).toBeGreaterThan(1);
  await stop();
}, 20_000);

test("publishes the complete assistant entry only after the run ends", async () => {
  const answer = "The complete answer arrives at the turn boundary.";
  const { runtime } = setup([[say(answer)]]);
  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  const snapshots: Awaited<ReturnType<typeof runtime.snapshot>>[] = [];

  const stop = await runtime.watch(a, conversation, (snapshot) => {
    snapshots.push(snapshot);
  });

  const submission = await runtime.submit(a, conversation, "go", "complete");
  const settled = await runtime.wait(submission, a);
  expect(settled.status).toBe("done");
  const final = await runtime.snapshot(a, conversation);
  expect(final.status).toBe("idle");
  expect(final.partial).toBe("");
  expect(final.messages.map((message) => message.content)).toEqual([
    "go",
    answer,
  ]);
  expect(
    snapshots
      .filter((snapshot) => snapshot.status === "running")
      .every((snapshot) => snapshot.partial === ""),
  ).toBe(true);
  await stop();
});

test("hides text from an assistant tool round until the whole turn completes", async () => {
  const { group, started, release } = heldTool();
  const intermediate = "I need to check that tool first.";
  const { runtime } = setup(
    [
      [
        {
          blocks: [
            { type: "text", text: intermediate },
            {
              type: "tool_call",
              call_id: "h1",
              name: "mcp_blocked",
              args: {},
            },
          ],
        },
        say("The complete answer after the tool."),
      ],
    ],
    { toolGroups: () => [group] },
  );

  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  const submission = await runtime.submit(a, conversation, "go", "tool-round");
  await started;
  const running = await runtime.snapshot(a, conversation);
  expect(running.status).toBe("running");
  expect(
    running.messages.some((message) => message.content.includes(intermediate)),
  ).toBe(false);
  expect(
    (await runtime.history(a)).messages.some((message) =>
      message.content.includes(intermediate),
    ),
  ).toBe(false);
  release();
  expect((await runtime.wait(submission, a)).status).toBe("done");
  const final = await runtime.snapshot(a, conversation);
  expect(roles(final.messages)).toEqual([
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: `${intermediate}\n\nThe complete answer after the tool.`,
    },
  ]);
});

bunTest("inference overrides reach provider options", async () => {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "test", reasoning: true }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = agentRuntime({ models });
  const agent = makeAgent();
  agent.inference = {
    thinkingLevel: "low",
    temperature: 0.3,
    maxOutputTokens: 500,
  };
  let seen: { temperature?: number; maxTokens?: number } | undefined;
  faux.setResponses([
    (_context, options) => {
      seen = options;

      return fauxAssistantMessage("configured");
    },
  ]);
  await runtime.complete(agent, "Summarize", "hello");
  expect(seen?.temperature).toBe(0.3);
  expect(seen?.maxTokens).toBe(500);
});

test("deleting an agent removes its chat, its legacy chat and its Axon files", async () => {
  const { runtime, directory } = setup([[say("hello")]]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  await runtime.wait(
    await runtime.submit(agent, conversation, "hello", "delete"),
    agent,
  );
  for (const suffix of ["-wal", "-shm"]) {
    writeFileSync(join(directory, `${agent.id}.sqlite${suffix}`), "");
  }
  const durable = () =>
    readdirSync(directory, { recursive: true }).filter((name) =>
      String(name).includes(agent.id),
    );
  expect(durable().length).toBeGreaterThan(0);
  await runtime.deleteAgent(agent.id);
  expect(durable()).toEqual([]);
});
