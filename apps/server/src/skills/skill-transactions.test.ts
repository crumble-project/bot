import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Exit } from "effect";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../test/support/store";
import { agentInput } from "../contract/agents";
import { SkillRepository } from "./skill-repository";

const fixtures: Array<{ directory: string; store: Store }> = [];
const setup = () => {
  const directory = mkdtempSync(join(tmpdir(), "skill-transactions-"));
  const store = new Store(directory);
  fixtures.push({ directory, store });
  const bot = store.createAgent(agentInput.parse({ name: "Learner" }));
  const skill = store.createSkill({
    agentId: bot.id,
    name: "Research",
    description: "Find primary sources",
    instructions: "Original instructions",
    documents: [
      { path: "references/original.md", content: "Original reference" },
    ],
  });
  const repository = store.run(SkillRepository);
  const folders = join(directory, "profiles", bot.id, "skills");
  return { directory, store, bot, skill, repository, folders };
};

afterEach(() => {
  for (const { directory, store } of fixtures.splice(0)) {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const [failure, fail] of [
  ["typed failure", Effect.fail("failed batch")],
  ["defect", Effect.die(new Error("defective batch"))],
  ["interruption", Effect.interrupt],
] as const) {
  test(`restores the first folder image and removes new packages after ${failure}`, () => {
    const { store, bot, skill, repository, folders } = setup();
    const changes = store.listChanges(bot.id);
    const exit = store.run(
      Effect.exit(
        repository.transaction(
          Effect.gen(function* () {
            yield* repository.update(skill.id, { instructions: "First edit" });
            yield* repository.update(skill.id, {
              instructions: "Second edit",
              documents: [
                { path: "references/changed.md", content: "Changed reference" },
              ],
            });
            yield* repository.delete(skill.id);
            const created = yield* repository.create({
              agentId: bot.id,
              name: "Temporary",
              description: "Temporary skill",
              instructions: "Temporary instructions",
              documents: [
                { path: "references/temp.md", content: "Temporary reference" },
              ],
            });
            yield* repository.update(created.id, {
              instructions: "Edited temporary",
            });
            expect(yield* repository.get(created.id)).toMatchObject({
              instructions: "Edited temporary",
            });
            expect(yield* repository.get(skill.id)).toBeNull();
            return yield* fail;
          }),
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(store.getSkill(skill.id)).toEqual(skill);
    expect(store.listSkills(bot.id)).toEqual([skill]);
    expect(store.listChanges(bot.id)).toEqual(changes);
    expect(readdirSync(folders)).toEqual([skill.id]);
    expect(existsSync(join(folders, skill.id, "references/original.md"))).toBe(
      true,
    );
    expect(existsSync(join(folders, skill.id, "references/changed.md"))).toBe(
      false,
    );
  });
}

for (const action of ["create", "update", "delete"] as const) {
  test(`a failed ${action} revert preserves the package and its history`, () => {
    const { directory, store, bot, skill, folders } = setup();
    if (action === "update") {
      store.updateSkill(skill.id, { instructions: "Updated instructions" });
    } else if (action === "delete") {
      store.deleteSkill(skill.id);
    }
    const before = store.getSkill(skill.id);
    const changes = store.listChanges(bot.id);
    const packages = readdirSync(folders);
    const db = new Database(join(directory, "store.sqlite"));
    try {
      db.run(`CREATE TRIGGER reject_revert BEFORE INSERT ON learned_changes
        WHEN NEW.reverts_id IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'reject revert history'); END`);
      expect(() =>
        store.revertChange(changes[0]!.id, { actor: "owner" }),
      ).toThrow();
      expect(store.getSkill(skill.id)).toEqual(before);
      expect(store.listChanges(bot.id)).toEqual(changes);
      expect(readdirSync(folders)).toEqual(packages);
    } finally {
      db.close();
    }
  });
}

test("a committed nested transaction still rolls back with its outer batch", () => {
  const { store, bot, skill, repository, folders } = setup();
  const changes = store.listChanges(bot.id);
  const exit = store.run(
    Effect.exit(
      repository.transaction(
        Effect.gen(function* () {
          yield* repository.transaction(
            repository.update(skill.id, { instructions: "Inner edit" }),
          );
          yield* repository.update(skill.id, { instructions: "Outer edit" });
          return yield* Effect.fail("outer batch failed");
        }),
      ),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(store.getSkill(skill.id)).toEqual(skill);
  expect(store.listChanges(bot.id)).toEqual(changes);
  expect(readdirSync(folders)).toEqual([skill.id]);
});

test("a caught nested failure restores only its own folder changes", () => {
  const { store, skill, repository } = setup();
  const result = store.run(
    repository.transaction(
      Effect.gen(function* () {
        yield* repository.update(skill.id, { instructions: "Outer edit" });
        yield* repository
          .transaction(
            Effect.gen(function* () {
              yield* repository.update(skill.id, {
                instructions: "Inner edit",
              });
              return yield* Effect.fail("inner batch failed");
            }),
          )
          .pipe(Effect.catch(() => Effect.void));
        return yield* repository.get(skill.id);
      }),
    ),
  );
  expect(result).toMatchObject({ instructions: "Outer edit" });
  expect(store.getSkill(skill.id)).toEqual(result);
});
