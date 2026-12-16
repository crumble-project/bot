import { afterEach, expect } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import type { BotToolGroup } from "../bot-ports/bot-tools";
import {
  agentRuntime,
  axonTest as test,
  closeAgentRuntimes,
  say,
  scriptedAxon,
} from "../../test/support/runtime";
import type { ScriptedTurn } from "../../test/support/runtime";

// A stop covers every submission admitted before it, even one still
// preparing its turn, and nothing admitted after it.

const directories: Array<string> = [];

afterEach(async () => {
  await closeAgentRuntimes();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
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

// The first turn config the runtime builds waits for `open`: a submission
// sits in its preparation until the test lets it go.
function setup(turns: Array<ScriptedTurn>) {
  const directory = mkdtempSync(join(tmpdir(), "crumble-cancel-"));
  directories.push(directory);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const scripted = scriptedAxon(turns);
  const preparing = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let configs = 0;
  const runtime = agentRuntime(
    {
      models,
      axon: scripted.axon,
      toolGroups: async (): Promise<ReadonlyArray<BotToolGroup>> => {
        if (configs++ === 0) {
          preparing.resolve();
          await gate.promise;
        }

        return [];
      },
    },
    { dataDir: directory },
  );

  return {
    runtime,
    scripted,
    directory,
    preparing: preparing.promise,
    open: () => gate.resolve(),
  };
}

const assistantTexts = (messages: Array<{ role: string; content: string }>) =>
  messages
    .filter((message) => message.role === "assistant")
    .map((message) => message.content);

test("a stop while a submission prepares its turn settles it unanswered, and the next message runs", async () => {
  // Each Axon launch takes the next script, and only one turn launches.
  const { runtime, scripted, preparing, open } = setup([
    [say("Fresh answer.")],
  ]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);

  const submitting = runtime.submit(agent, conversation, "first", "first");
  await preparing;
  await runtime.abort(agent, conversation);
  open();

  const first = await submitting;
  expect((await runtime.wait(first, agent)).status).toBe("unanswered");
  // The stopped turn never reached Axon.
  expect(scripted.launches).toHaveLength(0);

  const second = await runtime.submit(agent, conversation, "second", "second");
  expect((await runtime.wait(second, agent)).status).toBe("done");
  expect(await runtime.response(agent, conversation, first)).toEqual([]);
  expect(await runtime.response(agent, conversation, second)).toEqual([
    "Fresh answer.",
  ]);
  expect(assistantTexts((await runtime.history(agent)).messages)).toEqual([
    "Fresh answer.",
  ]);
  expect(scripted.launches).toHaveLength(1);
});

test("a stop doesn't cover a message submitted while it is being applied", async () => {
  const { runtime, scripted, preparing, open } = setup([
    [say("Answer to the later message.")],
  ]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);

  const submitting = runtime.submit(agent, conversation, "stopped", "stopped");
  await preparing;
  const stopping = runtime.abort(agent, conversation);
  const later = runtime.submit(agent, conversation, "later", "later");
  await stopping;
  open();

  const stopped = await submitting;
  const kept = await later;
  expect((await runtime.wait(stopped, agent)).status).toBe("unanswered");
  expect((await runtime.wait(kept, agent)).status).toBe("done");
  expect(await runtime.response(agent, conversation, kept)).toEqual([
    "Answer to the later message.",
  ]);
  expect(scripted.launches).toHaveLength(1);
});

test("deleting a bot waits out a submission it stopped, so nothing it writes outlives the deletion", async () => {
  const { runtime, scripted, directory, preparing, open } = setup([
    [say("Never written.")],
  ]);
  const agent = makeAgent();
  const conversation = await runtime.openChat(agent);

  const submitting = runtime.submit(agent, conversation, "hello", "hello");
  await preparing;
  const deleting = runtime.deleteAgent(agent.id);
  await expect(
    runtime.submit(agent, conversation, "during", "during"),
  ).rejects.toThrow("is being deleted");
  open();

  await submitting;
  await deleting;
  expect(scripted.launches).toHaveLength(0);
  expect(
    readdirSync(directory, { recursive: true }).filter((name) =>
      String(name).includes(agent.id),
    ),
  ).toEqual([]);
});
