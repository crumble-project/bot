import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../test/support/store";
import { Effect } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import { encodeFolder } from "../bot-store/portable-folder";
import { agentInput } from "../contract/agents";
import { importAgentFolder, updateAgentFolder } from "./agent-folder";

const opened: Array<{ store: Store; directory: string }> = [];
afterEach(() => {
  for (const { store, directory } of opened.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "crumble-agent-folder-"));
  const store = new Store(directory);
  opened.push({ store, directory });
  const agent = store.createAgent(
    agentInput.parse({
      name: "Aster",
      description: "Helpful bot",
      instructions: "Help with research",
      memory: "Prefers primary sources",
      provider: "openai",
      model: "gpt-4.1",
    }),
  );
  return { store, agent };
}

test("imports profile files into an independent bot without host configuration", async () => {
  const { store, agent } = setup();
  const imported = await store.runtime.runPromise(
    importAgentFolder(encodeFolder(agent)),
  );
  expect(imported.id).not.toBe(agent.id);
  expect(imported).toMatchObject({
    name: agent.name,
    description: agent.description,
    instructions: agent.instructions,
    memory: agent.memory,
    avatar: agent.avatar,
    provider: "soma",
    model: "default",
    mcpServers: [],
  });
});

test("updates profile files without replacing host configuration", async () => {
  const { store, agent } = setup();
  const files = encodeFolder(agent).map((file) =>
    file.path === "MEMORY.md" ? { ...file, content: "Edited memory" } : file,
  );
  const updated = await store.runtime.runPromise(
    updateAgentFolder(agent.id, files),
  );
  expect(updated).toMatchObject({
    id: agent.id,
    memory: "Edited memory",
    provider: agent.provider,
    model: agent.model,
  });
  expect(store.getAgent(agent.id)?.memory).toBe("Edited memory");
});

test("rejects a stale folder without overwriting newer profile changes", async () => {
  const { store, agent } = setup();
  const files = encodeFolder(agent);
  store.updateAgent(agent.id, { memory: "Newer memory" });
  await expect(
    store.runtime.runPromise(updateAgentFolder(agent.id, files)),
  ).rejects.toMatchObject({ _tag: "Conflict" });
  expect(store.getAgent(agent.id)?.memory).toBe("Newer memory");
});

test("rejects a folder containing skills before creating another bot", async () => {
  const { store, agent } = setup();
  await expect(
    store.runtime.runPromise(
      importAgentFolder([
        ...encodeFolder(agent),
        { path: "skills/research/SKILL.md", content: "Research instructions" },
      ]),
    ),
  ).rejects.toMatchObject({ _tag: "InvalidInput" });
  expect(
    store
      .run(Effect.flatMap(AgentRepository, (agents) => agents.list))
      .map((bot) => bot.id),
  ).toEqual([agent.id]);
});
