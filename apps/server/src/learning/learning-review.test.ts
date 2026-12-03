import { afterEach, expect, test } from "bun:test";
import { openReviewConversation } from "./review-kind";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { standaloneLearningReview } from "./learning-review-test-support";
import { AgentRuntime } from "../bots/runtime";
import { standaloneBots } from "../bots/bots-test-support";
import { type LearnedActivity } from "../bots/bots";
import { standaloneSkills } from "../skills/skills-test-support";
import { AgentRepository } from "../bot-store/agent-repository";
import { Store } from "../../test/support/store";
import { runtimeCallbacks } from "../../test/support/runtime-callbacks";
import { until } from "../../test/support/until";

const dirs: string[] = [];
const services: ReturnType<typeof standaloneBots<Store>>[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();

  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function open(responses: FauxResponseStep[]) {
  const dir = mkdtempSync(join(tmpdir(), "bot-review-"));
  dirs.push(dir);

  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "chat" }, { id: "cheap" }],
  });

  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const store = new Store(dir);

  const runtime = new AgentRuntime(
    dir,
    runtimeCallbacks({
      models,
      currentAgent: (agent) => store.getAgent(agent.id),
      skillLibrary: standaloneSkills(store),
      readMemory: (agentId) => store.getAgent(agentId)?.memory ?? "",
      writeMemory: (agentId, content) =>
        store.runtime.runPromise(
          AgentRepository.use((repo) => repo.setMemory(agentId, content)),
        ),
    }),
  );

  const service = standaloneBots(store, runtime);
  services.push(service);
  const learned: LearnedActivity[] = [];

  const reviews = standaloneLearningReview(service);

  service.onActivity((event) => {
    if (event.type === "learned") learned.push(event);
  });

  service.onSettled((execution) => reviews.afterExecution(execution));

  return { store, runtime, service, reviews, learned, faux };
}

async function settle(
  service: ReturnType<typeof standaloneBots<Store>>,
  executionId: string,
) {
  const status = () => service.store.getExecution(executionId)?.status;
  await until(() => status() !== "pending" && status() !== "running");

  return status();
}

const agentInput = {
  name: "Learner",
  description: "",
  instructions: "Answer",
  provider: "faux",
  model: "chat",
  enabled: true,
  tools: [],
  mcpServers: [],
  delegates: [],
};

function seedResearchSkill(store: Store, agentId: string) {
  store.createSkill({
    agentId,
    name: "Research",
    description: "",
    instructions: "Check sources",
    documents: [],
  });
}

test("a tool-heavy turn is reviewed on the review model, which patches a skill and reports the change", async () => {
  const prompts: string[] = [];
  const modelsUsed: string[] = [];

  const capture =
    (message: AssistantMessage): FauxResponseFactory =>
    (context, _options, _state, model) => {
      prompts.push(JSON.stringify(context.messages));
      modelsUsed.push(model.id);

      return message;
    };

  const { store, service, learned } = open([
    capture(
      fauxAssistantMessage(
        [fauxToolCall("skill", { action: "view", name: "Research" })],
        { stopReason: "toolUse" },
      ),
    ),
    capture(fauxAssistantMessage("Here is what I found.")),
    capture(
      fauxAssistantMessage(
        [fauxToolCall("skill", { action: "view", name: "Research" })],
        { stopReason: "toolUse" },
      ),
    ),
    capture(
      fauxAssistantMessage(
        [
          fauxToolCall("skill_manage", {
            operations: [
              {
                action: "patch",
                name: "Research",
                oldString: "Check sources",
                newString: "Check primary sources first",
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ),
    capture(fauxAssistantMessage("Patched Research.")),
  ]);

  const agent = store.createAgent({
    ...agentInput,
    review: { enabled: true, skillThreshold: 1, memoryThreshold: 10 },
    reviewModel: { provider: "faux", model: "cheap" },
  });
  seedResearchSkill(store, agent.id);

  const execution = await service.sendChat(agent.id, "Look this up", uuid(1));
  expect(await settle(service, execution.id)).toBe("done");
  await until(() => learned.length === 1);

  expect(learned[0]).toMatchObject({
    type: "learned",
    agentId: agent.id,
    executionId: execution.id,
    changes: [{ target: "skill", action: "update", name: "Research" }],
  });
  expect(store.listSkills(agent.id)[0]?.instructions).toBe(
    "Check primary sources first",
  );

  const change = store.getChange(learned[0]!.changes[0]!.changeId);
  expect(change).toMatchObject({
    actor: "review",
    source: { executionId: execution.id },
  });
  expect(store.reviewCounters(agent.id)).toEqual({ skill: 0, memory: 1 });
  expect(store.listPendingReviews()).toEqual([]);

  expect(modelsUsed.slice(2)).toEqual(["cheap", "cheap", "cheap"]);
  expect(prompts[2]).toContain("reviewing one of your own finished turns");
  expect(prompts[2]).toContain(
    "The turn to review:\\n\\nOwner:\\nLook this up",
  );
  expect(prompts[2]).toContain(
    "Your standing instructions in the owner's chat",
  );
  expect(prompts[2]).toContain("Tool call skill:");
  expect(prompts[2]).toContain('"name":"skill_manage"');
  expect(prompts[2]).not.toContain('"name":"memory"');
  expect(prompts[2]).not.toContain('"name":"history_search"');

  const chat = await service.chatSnapshot(agent.id);
  expect(JSON.stringify(chat.messages)).not.toContain("Patched Research");

  expect(store.listReviewResults(agent.id)).toMatchObject([
    {
      executionId: execution.id,
      changes: [{ id: learned[0]!.changes[0]!.changeId, actor: "review" }],
    },
  ]);
});

test("a review stops before its input budget is exceeded and leaves no changes behind", async () => {
  const { store, service, learned } = open([
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Found it."),
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Nothing to save."),
  ]);

  const agent = store.createAgent({
    ...agentInput,
    review: {
      enabled: true,
      skillThreshold: 1,
      memoryThreshold: 10,
      maxInputTokens: 1000,
    },
  });
  seedResearchSkill(store, agent.id);

  const execution = await service.sendChat(agent.id, "Look this up", uuid(1));
  expect(await settle(service, execution.id)).toBe("done");
  await until(() => store.listPendingReviews().length === 0);
  await Bun.sleep(50);
  expect(learned).toEqual([]);
  expect(store.listChangesOfExecution(execution.id, "review")).toEqual([]);
  expect(store.listSkills(agent.id)[0]?.instructions).toBe("Check sources");
});

test("only the rounds after a turn's last skill write count towards the next review", async () => {
  const { store, service, learned } = open([
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [
        fauxToolCall("skill_manage", {
          operations: [
            {
              action: "patch",
              name: "Research",
              oldString: "Check sources",
              newString: "Check sources twice",
            },
          ],
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done."),
  ]);

  const agent = store.createAgent({
    ...agentInput,
    review: { enabled: true, skillThreshold: 3, memoryThreshold: 3 },
  });

  const execution = await service.sendChat(agent.id, "Learn", uuid(1));
  expect(await settle(service, execution.id)).toBe("done");
  await until(() => store.reviewCounters(agent.id).memory === 4);
  expect(store.reviewCounters(agent.id).skill).toBe(1);
  expect(learned).toEqual([]);
});

test("turns below the threshold are not reviewed, scheduled runs count like chat turns, and a restart drops a pending review", async () => {
  const { store, service, runtime, reviews, learned } = open([
    fauxAssistantMessage("plain answer"),
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [fauxToolCall("skill", { action: "view", name: "Research" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("another plain answer"),
  ]);

  const agent = store.createAgent({
    ...agentInput,
    review: { enabled: true, skillThreshold: 2, memoryThreshold: 2 },
  });

  const first = await service.sendChat(agent.id, "hello", uuid(1));
  expect(await settle(service, first.id)).toBe("done");
  await Bun.sleep(50);
  expect(learned).toEqual([]);
  expect(store.reviewCounters(agent.id)).toEqual({ skill: 0, memory: 0 });

  const schedule = store.createSchedule({
    agentId: agent.id,
    name: "Daily",
    kind: "prompt",
    command: null,
    timeoutSeconds: 600,
    notify: true,
    prompt: "do it",
    cron: null,
    timezone: "UTC",
    runAt: null,
    eventSourceId: null,
    enabled: true,
  });

  const task = await service.dispatch(agent.id, "do it", uuid(2), schedule.id);
  expect(await settle(service, task.id)).toBe("done");
  await until(() => store.reviewCounters(agent.id).memory === 2);
  expect(store.reviewCounters(agent.id).skill).toBe(0);
  expect(learned).toEqual([]);

  const conversation = await openReviewConversation(
    runtime,
    agent,
    first,
    { skills: true, memory: false },
    100000,
  );

  store.addPendingReview(first.id, agent.id, conversation);
  await reviews.recover();
  expect(store.listPendingReviews()).toEqual([]);
});

test("a review of a chat turn can update the bot's memory note", async () => {
  const turn = (answer: string, note: string): FauxResponseStep[] => [
    fauxAssistantMessage([fauxToolCall("skill", { name: "missing" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage(answer),
    fauxAssistantMessage(
      [fauxToolCall("memory", { action: "write", content: note })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done."),
  ];

  const { store, service, faux } = open([
    ...turn("For the owner.", "- Owner prefers concise replies."),
  ]);

  const agent = store.createAgent({
    ...agentInput,
    tools: ["memory"],
    review: { enabled: true, skillThreshold: 10, memoryThreshold: 1 },
  });

  const chatTurn = await service.sendChat(agent.id, "hello", uuid(1));
  expect(await settle(service, chatTurn.id)).toBe("done");
  await until(() => faux.getPendingResponseCount() === 0);
  await until(() => store.listPendingReviews().length === 0);
  expect(store.getAgent(agent.id)?.memory).toBe(
    "- Owner prefers concise replies.",
  );
});
