import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { migrateFile, migrationsFolder } from "./database";

test("removing database skills discards their history but preserves memory changes across reopen", () => {
  const root = mkdtempSync("/tmp/crumble-remove-skills-");
  const before = join(root, "before");
  const file = join(root, "store.sqlite");
  try {
    for (const name of readdirSync(migrationsFolder("store"))) {
      if (name < "20261211155056_remove_database_skills") {
        cpSync(join(migrationsFolder("store"), name), join(before, name), {
          recursive: true,
        });
      }
    }
    Effect.runSync(migrateFile(file, before));
    const db = new Database(file);
    db.run(
      "INSERT INTO skills (id,name,instructions,created_at,updated_at) VALUES ('skill','Research','Private instructions','t','t')",
    );
    db.run(
      "INSERT INTO skill_documents (skill_id,path,content) VALUES ('skill','references/source.md','Private reference')",
    );
    const insert = db.query(
      "INSERT INTO learned_changes (id,agent_id,actor,target,target_id,action,before_state,after_state,source,reverts_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    );
    insert.run(
      "memory",
      "bot",
      "review",
      "memory",
      "bot",
      "update",
      '{"id":"legacy-memory","agentId":"bot","content":"Before","source":null,"createdAt":"t","updatedAt":"t"}',
      '{"id":"legacy-memory","agentId":"bot","content":"After","source":null,"createdAt":"t","updatedAt":"t"}',
      '{"executionId":"execution"}',
      null,
      "t",
    );
    insert.run(
      "skill-change",
      "bot",
      "bot",
      "skill",
      "skill",
      "create",
      null,
      '{"instructions":"Private instructions"}',
      null,
      null,
      "t",
    );
    const memory = db
      .query("SELECT * FROM learned_changes WHERE id = 'memory'")
      .get();
    db.close();
    Effect.runSync(migrateFile(file, migrationsFolder("store")));
    Effect.runSync(migrateFile(file, migrationsFolder("store")));
    const reopened = new Database(file, { readonly: true });
    try {
      expect(reopened.query("SELECT * FROM learned_changes").all()).toEqual([
        memory,
      ]);
      expect(
        reopened
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('skills','skill_documents')",
          )
          .all(),
      ).toEqual([]);
      expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
