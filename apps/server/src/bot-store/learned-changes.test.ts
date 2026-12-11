import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { Store } from "../../test/support/store";
import { agentInput } from "../contract/agents";
import { LearnedChangeRepository } from "./learned-changes";
import { ProductDatabase } from "../shared/product-database";
import { learnedChanges } from "./schema.learned-changes";

function fixture() {
  const dir = mkdtempSync("/tmp/crumble-memory-changes-");
  const store = new Store(dir);
  const bot = store.createAgent(
    agentInput.parse({ name: "Learner", memory: "Current" }),
  );
  const changes = store.run(LearnedChangeRepository);
  return {
    store,
    bot,
    changes,
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("lists memory snapshots newest first and pages without repeating changes", () => {
  const f = fixture();
  try {
    const first = f.store.run(
      f.changes.record(
        { actor: "bot", source: { executionId: "execution" } },
        f.bot.id,
        null,
        "",
      ),
    );
    const second = f.store.run(
      f.changes.record({ actor: "review" }, f.bot.id, "", "Current"),
    );
    const page = f.store.listChanges(f.bot.id, { limit: 1 });
    expect(page).toMatchObject([
      { id: second, target: "memory", before: "", after: "Current" },
    ]);
    expect(f.store.listChanges(f.bot.id, { before: second! })).toMatchObject([
      {
        id: first,
        before: null,
        after: "",
        source: { executionId: "execution" },
      },
    ]);
    expect(f.store.listChangesOfExecution("execution", "bot")).toMatchObject([
      { id: first },
    ]);
    expect(f.store.listChanges("another-bot")).toEqual([]);
  } finally {
    f.close();
  }
});

test("reverting memory restores the earlier text and records the current text for undo", () => {
  const f = fixture();
  try {
    const id = f.store.run(
      f.changes.record({ actor: "bot" }, f.bot.id, "Earlier", "Current"),
    );
    f.store.updateAgent(f.bot.id, { memory: "Later" });
    const reverted = f.store.revertChange(id!, { actor: "owner" });
    expect(f.store.getAgent(f.bot.id)?.memory).toBe("Earlier");
    expect(reverted).toMatchObject({
      target: "memory",
      targetId: f.bot.id,
      action: "revert",
      revertsId: id,
      before: "Later",
      after: "Earlier",
    });
    f.store.revertChange(reverted!.id, { actor: "owner" });
    expect(f.store.getAgent(f.bot.id)?.memory).toBe("Later");
  } finally {
    f.close();
  }
});

test("legacy memory snapshots expose text and revert the owning bot rather than their old memory ID", () => {
  const f = fixture();
  try {
    f.store.run(
      ProductDatabase.use((db) =>
        db.insert(learnedChanges).values({
          id: "legacy",
          agentId: f.bot.id,
          actor: "bot",
          target: "memory",
          targetId: "old-memory-id",
          action: "update",
          beforeState: JSON.stringify({
            id: "old-memory-id",
            agentId: f.bot.id,
            content: "Legacy memory",
            source: null,
            createdAt: "t",
            updatedAt: "t",
          }),
          afterState: JSON.stringify({ content: "Current" }),
          createdAt: "t",
        }),
      ).pipe(Effect.orDie),
    );
    expect(f.store.listChanges(f.bot.id)).toMatchObject([
      { id: "legacy", before: "Legacy memory", after: "Current" },
    ]);
    expect(f.store.revertChange("legacy", { actor: "owner" })).toMatchObject({
      revertsId: "legacy",
      after: "Legacy memory",
    });
    expect(f.store.getAgent(f.bot.id)?.memory).toBe("Legacy memory");
  } finally {
    f.close();
  }
});

test("reverting a memory creation clears the memory", () => {
  const f = fixture();
  try {
    const id = f.store.run(
      f.changes.record({ actor: "bot" }, f.bot.id, null, "Current"),
    );
    expect(f.store.revertChange(id!, { actor: "owner" })?.after).toBeNull();
    expect(f.store.getAgent(f.bot.id)?.memory).toBe("");
  } finally {
    f.close();
  }
});

test("reverting a deleted bot's memory returns no change", () => {
  const f = fixture();
  try {
    const id = f.store.run(
      f.changes.record({ actor: "bot" }, f.bot.id, "Earlier", "Current"),
    );
    f.store.deleteAgent(f.bot.id);
    expect(f.store.revertChange(id!, { actor: "owner" })).toBeNull();
    expect(f.store.revertChange("missing", { actor: "owner" })).toBeNull();
    expect(f.store.listChanges(f.bot.id)).toHaveLength(1);
  } finally {
    f.close();
  }
});
