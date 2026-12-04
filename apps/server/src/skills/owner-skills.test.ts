import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Store } from "../../test/support/store";
import { agentInput } from "../contract/agents";
import { SkillRepository } from "./skill-repository";
import { standaloneOwnerSkills } from "./skills-test-support";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "crumble-owner-skills-"));
  const store = new Store(dir);

  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return store;
};

test("deleting a shared skill drops it from every bot in one step", () => {
  const store = setup();

  const skill = store.run(
    SkillRepository.use((r) =>
      r.create({
        name: "Shared",
        description: "",
        instructions: "Do it.",
        documents: [],
      }),
    ),
  );

  const agent = store.createAgent({
    ...agentInput.parse({ name: "Ada" }),
    sharedSkills: [skill.id],
  });

  Effect.runSync(standaloneOwnerSkills(store).removeShared(skill.id));

  expect(store.getAgent(agent.id)?.sharedSkills ?? []).toEqual([]);
  expect(store.run(SkillRepository.use((r) => r.get(skill.id)))).toBeNull();
});
