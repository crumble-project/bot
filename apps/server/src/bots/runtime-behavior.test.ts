import { test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { formatEntryId } from "../shared/entry-ids";
import { Effect } from "effect";
import { afterEach, expect, test as bunTest } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, Type } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { JsonValue } from "@earendil-works/chord";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { RuntimeCallbacks } from "./runtime";
import { hostModels } from "../providers/providers";
import { somaProvider } from "../providers/soma/plugin";
import { ProviderCredentials } from "../providers/provider-credentials";
import { Store } from "../../test/support/store";
import { loadDefaultSkills } from "../skills/default-skills";
import { agentInput, type Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import type { AvailableSkill } from "../skills/skill-library";
import type { BotSkills } from "../skills/skills";
import { standaloneSkills } from "../skills/skills-test-support";
import { AgentRepository } from "../bot-store/agent-repository";
import { readProfile } from "../bot-store/profile-folder";
import { agentRuntime } from "../../test/support/runtime";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const makeAgent = (): Agent => ({
  ...agentInput.omit({ desktopModel: true }).parse({ name: "Test" }),
  avatar: defaultAvatarDefinition("test"),
  memory: "",
  id: crypto.randomUUID(),
  provider: "faux" as never,
  model: "test",
  createdAt: "",
  updatedAt: "",
});

function fakeLibrary(
  available: (agent: Agent) => AvailableSkill[],
  used: (skill: AvailableSkill) => void = () => {},
): BotSkills["Service"] {
  const unsupported = () => Effect.die(new Error("read-only library"));

  return {
    available: (agent) => Effect.sync(() => available(agent)),
    used: (skill) => Effect.sync(() => used(skill)),
    own: () => Effect.succeed([]),
    create: unsupported,
    update: unsupported,
    remove: unsupported,
    transaction: (effect) => effect,
  };
}

function heldTool() {
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();

  const tool = defineTool({
    name: "blocked",
    description: "Wait for the test",
    parameters: Type.Object({}),
    execute: async () => {
      started.resolve();
      await held.promise;

      return { output: [{ type: "text", text: "tool finished" }] };
    },
  });

  return {
    extension: defineExtension({ name: "blocked", tools: [tool] }),
    started: started.promise,
    release: held.resolve,
  };
}

function setup(
  options: Partial<RuntimeCallbacks> = {},
  slow = false,
  reasoning = false,
) {
  const directory = mkdtempSync(join(tmpdir(), "crumble-runtime-"));
  directories.push(directory);

  const fauxOptions = {
    provider: "faux",
    models: [{ id: "test", reasoning }],
  };

  if (slow) {
    Object.assign(fauxOptions, {
      tokensPerSecond: 60,
      tokenSize: { min: 1, max: 1 },
    });
  }

  const faux = fauxProvider(fauxOptions);

  const models = createModels();
  models.setProvider(faux.provider);

  const runtime = agentRuntime({ ...options, models }, { dataDir: directory });

  return { runtime, faux };
}

test("chat commands and file reads use the supplied workspace environment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-workspace-runtime-"));
  directories.push(directory);
  const env = new NodeExecutionEnv({ cwd: directory });
  const { runtime, faux } = setup({
    workspaceAvailable: true,
    env: () => env,
    extensions: () => [CodingTools],
  });
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("bash", {
        command: "printf 'workspace output' > result.txt",
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(fauxToolCall("read", { path: "result.txt" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Done."),
  ]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  const settled = await runtime.wait(
    await runtime.submit(agent, conversation, "Run the command"),
    agent,
  );
  expect(settled.status).toBe("done");
  expect(await Bun.file(join(directory, "result.txt")).text()).toBe(
    "workspace output",
  );
  const transcript = (await runtime.snapshot(agent, conversation)).messages;
  expect(JSON.stringify(transcript)).toContain("workspace output");
});

test("coding tools without a workspace cannot fall back to the host filesystem", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-host-runtime-"));
  directories.push(directory);
  const path = join(directory, "protected.txt");
  await Bun.write(path, "host-only content");
  const { runtime, faux } = setup({ extensions: () => [CodingTools] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("read", { path }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(
      fauxToolCall("bash", { command: `printf overwritten > '${path}'` }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Unavailable."),
  ]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  expect(
    (
      await runtime.wait(
        await runtime.submit(agent, conversation, "Try accessing files"),
        agent,
      )
    ).status,
  ).toBe("done");
  const transcript = JSON.stringify(
    (await runtime.snapshot(agent, conversation)).messages,
  );
  expect(transcript).toContain("No execution environment is configured");
  expect(transcript).not.toContain("host-only content");
  expect(await Bun.file(path).text()).toBe("host-only content");
});

test("chat updates avatar.json through write_file with codemode enabled", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-avatar-runtime-"));
  directories.push(directory);
  const store = new Store(directory);
  const stored = store.createAgent(
    agentInput.parse({ name: "Aster", tools: [] }),
  );
  const repo = store.run(AgentRepository);
  const offered: string[] = [];
  const { runtime, faux } = setup({
    currentAgent: (snapshot) => store.getAgent(snapshot.id),
    writeProfile: (id, patch, expected) =>
      store.runtime.runPromise(repo.update(id, patch, expected)),
    extensions: () => [
      defineExtension({
        name: "codemode",
        tools: [
          defineTool({
            name: "codemode",
            callers: ["model"],
            description: "Enable codemode filtering",
            parameters: Type.Object({}),
            execute: async () => ({ output: [] }),
          }),
        ],
      }),
    ],
  });
  faux.setResponses([
    (context) => {
      offered.push(
        ...context.messages.flatMap((message) =>
          message.role === "system"
            ? (message.toolsAdded ?? []).map((tool) => tool.name)
            : [],
        ),
      );
      return fauxAssistantMessage(
        fauxToolCall("write_file", {
          path: "avatar.json",
          content: JSON.stringify({ ...agent.avatar, color: "#123456" }),
        }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("Saved."),
  ]);
  const agent = { ...stored, provider: "faux" as never, model: "test" };
  try {
    const conversation = await runtime.openChat(agent);
    expect(
      (
        await runtime.wait(
          await runtime.submit(agent, conversation, "Change your body color"),
          agent,
        )
      ).status,
    ).toBe("done");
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
  const { runtime, faux } = setup();
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);
  const requests: string[] = [];

  const capture = (context: { messages: unknown[] }) => {
    requests.push(JSON.stringify(context.messages));

    return fauxAssistantMessage("ok");
  };

  faux.setResponses([capture, capture]);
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

  expect(requests).toHaveLength(2);

  for (const [index, prompt] of requests.entries()) {
    const times = [
      ...prompt.matchAll(/Current server time \(UTC\): ([\dT:.Z-]+)/g),
    ];

    expect(times).toHaveLength(index + 1);
    const timestamp = Date.parse(times.at(-1)![1]!);
    expect(timestamp).toBeGreaterThanOrEqual(boundaries[index]![0]);
    expect(timestamp).toBeLessThanOrEqual(boundaries[index]![1]);
    expect(prompt).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
});

test.each(["replaced", "cleared"] as const)(
  "an open chat uses the admitted identity, instructions and %s memory from its first turn",
  async (change) => {
    const { runtime, faux } = setup({
      readProfileFile: () => "unrelated store revision",
    });
    const initial = {
      ...makeAgent(),
      name: "Copper Finch",
      instructions: "Write in copper ink.",
      memory: "Workshop opens at sunrise.",
    };
    const conversation = await runtime.openChat(initial);
    const prompts: string[] = [];
    const capture = (context: { messages: Array<{ role: string }> }) => {
      prompts.push(
        JSON.stringify(
          context.messages
            .filter((message) => message.role === "system")
            .at(-1),
        ),
      );
      return fauxAssistantMessage("ok");
    };
    faux.setResponses([capture, capture]);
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
    for (const profile of [first, second]) {
      const submission = await runtime.submit(profile, conversation, "Hello");
      expect((await runtime.wait(submission, profile)).status).toBe("done");
    }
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

test("profile edits, skills and memory reach the next request without leaking between agents", async () => {
  const requests: string[] = [];
  const skillsByAgent = new Map<
    string,
    Array<{ name: string; instructions: string }>
  >();

  const { runtime, faux } = setup({
    readProfileFile: () => {
      throw new Error("Prompt configuration must use the admitted profile");
    },
    skillLibrary: fakeLibrary((agent) =>
      (skillsByAgent.get(agent.id) ?? []).map((skill) => ({
        id: skill.name,
        name: skill.name,
        description: "",
        instructions: skill.instructions,
        documents: [],
        scope: "own" as const,
      })),
    ),
  });

  const a = { ...makeAgent(), memory: "private:first-bot" },
    b = { ...makeAgent(), memory: "private:second-bot" };

  const response = (context: { messages: unknown[] }) => {
    requests.push(JSON.stringify(context));

    return fauxAssistantMessage("ok");
  };

  faux.setResponses([response, response, response]);

  const ca = await runtime.openChat(a),
    cb = await runtime.openChat(b);

  await runtime.wait(await runtime.submit(a, ca, "first", "one"), a);
  skillsByAgent.set(a.id, [
    { name: "Research", instructions: "Check primary sources" },
  ]);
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
  expect(requests[1]).toContain("New personality");
  expect(requests[1]).toContain("- Research: Check primary sources");
  expect(requests[1]).toContain(a.memory);
  expect(requests[2]).toContain(b.memory);
  expect(requests[2]).not.toContain(a.memory);
  await expect(runtime.snapshot(b, ca)).rejects.toThrow(
    "Conversation belongs to a different agent",
  );
});

test("lists skills by name in the prompt and loads their content and documents on demand", async () => {
  const skillsRoot = mkdtempSync(join(tmpdir(), "crumble-skills-"));
  directories.push(skillsRoot);
  const taskDir = join(skillsRoot, "tasks");
  mkdirSync(join(taskDir, "references"), { recursive: true });
  await Bun.write(
    join(taskDir, "SKILL.md"),
    "---\nname: Tasks\ndescription: Handle tasks\n---\nCommon task rules",
  );
  await Bun.write(join(taskDir, "references", "cron.md"), "Cron depth");
  const common = loadDefaultSkills(skillsRoot);
  expect(common).toEqual([
    {
      id: "common:tasks/SKILL.md",
      name: "Tasks",
      description: "Handle tasks",
      instructions: "Common task rules",
      documents: [{ path: "references/cron.md", content: "Cron depth" }],
      path: "tasks/SKILL.md",
    },
  ]);
  const requests: string[] = [];
  const used: string[] = [];

  const { runtime, faux } = setup({
    skillLibrary: fakeLibrary(
      () => [
        ...common.map((skill) => ({
          ...skill,
          description: skill.description ?? "",
          scope: "default" as const,
        })),
        {
          id: "own",
          name: "Tasks",
          description: "The bot's own task rules",
          instructions: "Own task rules",
          documents: [],
          scope: "own" as const,
        },
      ],
      (skill) => {
        used.push(`${skill.scope}:${skill.name}`);
      },
    ),
  });

  const agent = makeAgent();

  faux.setResponses([
    (context) => {
      requests.push(JSON.stringify(context));

      return fauxAssistantMessage(
        [
          fauxToolCall("skill", { action: "view", name: "tasks" }),
          fauxToolCall("skill", {
            action: "view",
            name: "Tasks",
            path: "references/cron.md",
          }),
        ],
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("ok"),
  ]);
  const conversation = await runtime.openChat(agent);
  await runtime.wait(
    await runtime.submit(agent, conversation, "go", "one"),
    agent,
  );
  const prompt = requests[0] ?? "";
  expect(prompt).toContain("- Tasks: The bot's own task rules");
  expect(prompt).not.toContain("Common task rules");
  expect(prompt).not.toContain("Own task rules");
  expect(prompt).toContain('"name":"skill"');

  const transcript = JSON.stringify(
    (await runtime.snapshot(agent, conversation)).messages,
  );

  expect(transcript).toContain("Own task rules");
  expect(transcript).not.toContain("Common task rules");
  expect(transcript).toContain(
    "Skill Tasks has no document references/cron.md",
  );
  expect(used).toEqual(["own:Tasks"]);
});

test("a bot writes its own skills atomically, after reading them, and every change is recorded", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crumble-skill-store-"));
  directories.push(directory);
  const store = new Store(directory);

  const stored = store.createAgent(agentInput.parse({ name: "Learner" }));
  store.createSkill({
    agentId: stored.id,
    name: "Research",
    description: "",
    instructions: "Check sources",
    documents: [],
  });

  const { runtime, faux } = setup({
    currentAgent: () => stored,
    skillLibrary: standaloneSkills(store),
  });

  const agent = { ...stored, provider: "faux" as never, model: "test" };
  const results: string[] = [];

  const call = (operations: JsonValue[]) =>
    fauxAssistantMessage([fauxToolCall("skill_manage", { operations })], {
      stopReason: "toolUse",
    });

  faux.setResponses([
    () =>
      call([
        {
          action: "patch",
          name: "Research",
          oldString: "Check sources",
          newString: "Check primary sources",
        },
      ]),
    (context) => {
      results.push(JSON.stringify(context.messages.at(-1)));

      return fauxAssistantMessage(
        [fauxToolCall("skill", { action: "view", name: "research" })],
        { stopReason: "toolUse" },
      );
    },
    () =>
      call([
        {
          action: "patch",
          name: "Research",
          oldString: "Check sources",
          newString: "Check primary sources",
        },
        {
          action: "write_document",
          name: "Research",
          path: "references/sources.md",
          content: "Prefer primary sources",
        },
        {
          action: "create",
          name: "Writing",
          instructions: "Short sentences",
        },
      ]),
    (context) => {
      results.push(JSON.stringify(context.messages.at(-1)));

      return call([
        {
          action: "patch",
          name: "Writing",
          oldString: "Short",
          newString: "Shorter",
        },
        { action: "delete", name: "Research" },
        {
          action: "create",
          name: "Temporary",
          instructions: "Discard me",
          documents: [{ path: "references/temp.md", content: "Discard too" }],
        },
        {
          action: "patch",
          name: "Temporary",
          oldString: "Discard",
          newString: "Remove",
        },
        { action: "delete", name: "Missing" },
      ]);
    },
    (context) => {
      results.push(JSON.stringify(context.messages.at(-1)));

      return call([
        { action: "create", name: " research ", instructions: "Twice" },
      ]);
    },
    (context) => {
      results.push(JSON.stringify(context.messages.at(-1)));

      return fauxAssistantMessage("done");
    },
  ]);
  const conversation = await runtime.openChat(agent);
  await runtime.wait(
    await runtime.submit(agent, conversation, "learn", "one"),
    agent,
  );
  expect(results[0]).toContain("before changing it");

  const batch = JSON.parse(JSON.parse(results[1]!).content[0].text) as {
    applied: unknown[];
    findings: Array<{ rule: string }>;
  };

  expect(batch.applied).toEqual([
    { action: "patch", name: "Research" },
    {
      action: "write_document",
      name: "Research",
      path: "references/sources.md",
    },
    { action: "create", name: "Writing" },
  ]);
  expect(batch.findings.map((finding) => finding.rule)).toEqual([
    "missing-description",
    "missing-description",
  ]);
  expect(results[2]).toContain("no skill named");
  expect(results[3]).toContain("already have a skill named");

  const skills = store.listSkills(stored.id);
  expect(skills.map((skill) => skill.name)).toEqual(["Research", "Writing"]);
  expect(skills[0]).toMatchObject({
    instructions: "Check primary sources",
    documents: [
      { path: "references/sources.md", content: "Prefer primary sources" },
    ],
    useCount: 1,
  });
  expect(skills[1]).toMatchObject({
    instructions: "Short sentences",
    createdBy: "bot",
  });
  expect(
    readdirSync(join(directory, "profiles", stored.id, "skills")).sort(),
  ).toEqual(skills.map((skill) => skill.id).sort());

  const changes = store.listChanges(stored.id);
  expect(changes.map((change) => `${change.actor}:${change.action}`)).toEqual([
    "bot:create",
    "bot:update",
    "bot:update",
    "owner:create",
  ]);
  expect(changes[0]!.source?.executionId).toBeNull();
  expect(changes[1]!.before).toMatchObject({ documents: [] });
  store.close();
});

test("a bot without skills gets no skill tool", async () => {
  const { runtime, faux } = setup({ skillLibrary: fakeLibrary(() => []) });
  const agent = makeAgent();
  const requests: string[] = [];

  faux.setResponses([
    (context) => {
      requests.push(JSON.stringify(context));

      return fauxAssistantMessage("ok");
    },
  ]);
  const conversation = await runtime.openChat(agent);
  await runtime.wait(
    await runtime.submit(agent, conversation, "go", "one"),
    agent,
  );
  expect(requests[0]).not.toContain('"name":"skill"');
  expect(requests[0]).not.toContain("Skills:");
});

test("an extension prompt section follows the extension across turns", async () => {
  let enabled = false;
  const extension = defineExtension({
    name: "noted",
    sections: [{ key: "noted", render: async () => "Standing note" }],
  });
  const { runtime, faux } = setup({
    extensions: () => (enabled ? [extension] : []),
  });
  const agent = makeAgent();
  const prompts: string[] = [];
  const reply = (context: { messages: Array<{ role: string }> }) => {
    prompts.push(
      JSON.stringify(
        context.messages.filter((message) => message.role === "system").at(-1),
      ),
    );

    return fauxAssistantMessage("ok");
  };
  faux.setResponses([reply, reply, reply]);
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
  expect(prompts.map((prompt) => prompt.includes("Standing note"))).toEqual([
    false,
    true,
    false,
  ]);
  expect(prompts[2]).toContain("noted");
});

test("registered extension tools are offered, executed, recorded and revoked", async () => {
  let enabled = true,
    calls = 0;

  const tool = defineTool({
    name: "example",
    description: "Read example",
    parameters: Type.Object({}),
    execute: async () => {
      calls++;

      return { output: [{ type: "text", text: "tool result" }] };
    },
  });

  const extension = defineExtension({ name: "example", tools: [tool] });

  const { runtime, faux } = setup({
    extensions: () => (enabled ? [extension] : []),
  });

  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  let removed: unknown[] = [];
  faux.setResponses([
    (context) => {
      expect(JSON.stringify(context.messages)).toContain('"name":"example"');

      return fauxAssistantMessage(fauxToolCall("example", {}), {
        stopReason: "toolUse",
      });
    },
    fauxAssistantMessage("finished"),
    (context) => {
      removed = context.messages.flatMap((message) =>
        message.role === "system" ? (message.toolsRemoved ?? []) : [],
      );

      return fauxAssistantMessage("revoked");
    },
  ]);

  const settled = await runtime.wait(
    await runtime.submit(a, conversation, "use tool", "first"),
    a,
  );

  expect(settled.status).toBe("done");
  expect(calls).toBe(1);
  expect(
    (await runtime.snapshot(a, conversation)).messages.map(
      ({ role, content }) => ({ role, content }),
    ),
  ).toEqual([
    { role: "user", content: "use tool" },
    { role: "assistant", content: "Tool call: example" },
    { role: "toolResult", content: "tool result" },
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
  expect(removed).toEqual([{ name: "example" }]);
});

test("hides in-flight assistant text and cancellation settles the submission", async () => {
  const { runtime, faux } = setup({}, true);
  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  faux.setResponses([
    fauxAssistantMessage(
      "A deliberately long response that can be cancelled before it finishes. ".repeat(
        100,
      ),
    ),
  ]);
  const snapshots: Awaited<ReturnType<typeof runtime.snapshot>>[] = [];

  const stop = await runtime.watch(a, conversation, (snapshot) => {
    snapshots.push(snapshot);
  });

  const submission = await runtime.submit(a, conversation, "go", "cancel-test");
  await Bun.sleep(180);
  const running = await runtime.snapshot(a, conversation);
  expect(running.status).toBe("running");
  expect(running.partial).toBe("");
  expect(JSON.stringify(running.live ?? null)).not.toContain(
    "A deliberately long response",
  );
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

test("shows in-flight assistant text only to snapshots that ask for it", async () => {
  const { runtime, faux } = setup({}, true);
  const a = makeAgent();
  const conversation = await runtime.openChat(a);

  const answer =
    "A deliberately long response that streams while it is written. ".repeat(6);

  faux.setResponses([fauxAssistantMessage(answer)]);

  const submission = await runtime.submit(a, conversation, "go", "partial");
  await Bun.sleep(180);
  const streamed = await runtime.snapshot(a, conversation, { partial: true });
  const hidden = await runtime.snapshot(a, conversation);
  expect(streamed.status).toBe("running");
  expect(streamed.partial.length).toBeGreaterThan(0);
  expect(answer.startsWith(streamed.partial)).toBe(true);
  expect(hidden.partial).toBe("");
  expect(JSON.stringify(streamed.live ?? null)).not.toContain(streamed.partial);
  await runtime.abort(a, conversation);
  await runtime.wait(submission, a);
});

test("publishes the complete assistant entry only after the run ends", async () => {
  const { runtime, faux } = setup({}, true);
  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  const answer = "The complete answer arrives at the turn boundary.";
  faux.setResponses([fauxAssistantMessage(answer)]);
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
  const { extension, started, release } = heldTool();
  const { runtime, faux } = setup({ extensions: () => [extension] });

  const a = makeAgent();
  const conversation = await runtime.openChat(a);
  const intermediate = "I need to check that tool first.";
  faux.setResponses([
    fauxAssistantMessage(
      [{ type: "text", text: intermediate }, fauxToolCall("blocked", {})],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("The complete answer after the tool."),
  ]);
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
  expect(
    (await runtime.history(a, { includeActiveAssistant: true })).messages.some(
      (message) => message.content.includes(intermediate),
    ),
  ).toBe(true);
  release();
  expect((await runtime.wait(submission, a)).status).toBe("done");
  const final = await runtime.snapshot(a, conversation);
  expect(
    final.messages.map(({ role, content }) => ({ role, content })),
  ).toEqual([
    { role: "user", content: "go" },
    { role: "assistant", content: intermediate },
    { role: "toolResult", content: "tool finished" },
    { role: "assistant", content: "The complete answer after the tool." },
  ]);
});

test("a turn running in another conversation leaves the chat's answers in its history", async () => {
  const { extension, started, release } = heldTool();
  const { runtime, faux } = setup({ extensions: () => [extension] });

  const a = makeAgent();
  const chat = await runtime.openChat(a);
  const harness = await runtime.documents(a);
  const root = await harness.root(BACKGROUND_CONTEXT);
  const child = await root.commit(
    (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
    BACKGROUND_CONTEXT,
  );
  const other = formatEntryId(a.id, Number(child.id));
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("blocked", {})], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("The chat's answer."),
    fauxAssistantMessage("The private turn's answer."),
  ]);
  const turn = await runtime.submit(a, other, "private turn", "private-input");
  await started;

  const asked = await runtime.submit(a, chat, "chat turn", "chat-input");
  expect((await runtime.wait(asked, a)).status).toBe("done");

  expect((await runtime.history(a)).messages.map((m) => m.content)).toContain(
    "The chat's answer.",
  );
  release();
  expect((await runtime.wait(turn, a)).status).toBe("done");
});

test("inference overrides reach provider options", async () => {
  const { runtime, faux } = setup({}, false, true);
  const agent = makeAgent();
  agent.inference = {
    thinkingLevel: "low",
    temperature: 0.3,
    maxOutputTokens: 500,
  };
  faux.setResponses([
    (_context, options) => {
      expect(options?.temperature).toBe(0.3);
      expect(options?.maxTokens).toBe(500);

      return fauxAssistantMessage("configured");
    },
  ]);
  const conversation = await runtime.openChat(agent);
  expect(
    (
      await runtime.wait(
        await runtime.submit(agent, conversation, "hello", "inference"),
        agent,
      )
    ).status,
  ).toBe("done");
});

test("a thinking level the model lacks does not stop the bot starting", async () => {
  const { runtime, faux } = setup();
  const agent = makeAgent();
  agent.inference = { thinkingLevel: "high" };
  faux.setResponses([fauxAssistantMessage("fine")]);
  const conversation = await runtime.openChat(agent);
  const submission = await runtime.submit(agent, conversation, "hi", "plain");
  expect((await runtime.wait(submission, agent)).status).toBe("done");
});

test("deleting an agent removes its durable files", async () => {
  const { runtime, faux } = setup();
  const agent = makeAgent();
  faux.setResponses([fauxAssistantMessage("hello")]);
  const conversation = await runtime.openChat(agent);
  await runtime.wait(
    await runtime.submit(agent, conversation, "hello", "delete"),
    agent,
  );
  const durable = () =>
    readdirSync(directories.at(-1)!, { recursive: true }).filter((name) =>
      String(name).includes(agent.id),
    );
  expect(durable().length).toBeGreaterThan(0);
  await runtime.deleteAgent(agent.id);
  expect(durable()).toEqual([]);
});
