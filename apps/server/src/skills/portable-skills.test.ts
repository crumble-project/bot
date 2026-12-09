import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../test/support/store";
import { agentInput } from "../contract/agents";

const directories: string[] = [];
const stores = new Set<Store>();

const open = (directory: string) => {
  const store = new Store(directory);
  stores.add(store);
  return store;
};

const close = (store: Store) => {
  store.close();
  stores.delete(store);
};

const makeDirectory = () => {
  const directory = mkdtempSync(join(tmpdir(), "portable-skills-"));
  directories.push(directory);
  return directory;
};

const botInput = agentInput.parse({
  name: "Archivist",
  description: "Keeps records",
  instructions: "Preserve the originals.",
  provider: "openai",
  model: "gpt-4.1",
});

const skillInput = {
  name: "Archive research",
  description: "Find primary sources",
  instructions: "# Research\n\nCheck the original records.\n",
  documents: [
    { path: "references/archive.md", content: "Keep the catalogue number.\n" },
  ],
};

const skillDirectory = (directory: string, botId: string, skillId: string) =>
  join(directory, "profiles", botId, "skills", skillId);

const legacyStore = () => {
  const directory = makeDirectory();
  const store = open(directory);
  const bot = store.createAgent(botInput);
  const created = store.createSkill({
    ...skillInput,
    agentId: bot.id,
    createdBy: "bot",
    sourceExecutionId: "execution-legacy",
    pinned: true,
  });
  store.recordSkillUse(created.id);
  const skill = store.getSkill(created.id)!;
  close(store);
  const folder = skillDirectory(directory, bot.id, skill.id);
  rmSync(folder, { recursive: true, force: true });
  const db = new Database(join(directory, "store.sqlite"));
  try {
    db.run(
      "UPDATE skills SET name = ?, description = ?, instructions = ? WHERE id = ?",
      [skill.name, skill.description, skill.instructions, skill.id],
    );
    db.run("DELETE FROM skill_documents WHERE skill_id = ?", [skill.id]);
    for (const document of skill.documents) {
      db.run(
        "INSERT INTO skill_documents (skill_id, path, content) VALUES (?, ?, ?)",
        [skill.id, document.path, document.content],
      );
    }
  } finally {
    db.close();
  }
  return { directory, folder, bot, skill };
};

afterEach(() => {
  for (const store of stores) close(store);
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("portable bot skills through the real store", () => {
  test("migrates a nonempty legacy name marker without changing identity or lifecycle metadata", () => {
    const { directory, folder, bot, skill } = legacyStore();
    const store = open(directory);
    expect(store.getSkill(skill.id)).toEqual(skill);
    expect(store.listSkills(bot.id)).toEqual([skill]);
    expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toContain(
      skill.instructions,
    );
    expect(readFileSync(join(folder, "references/archive.md"), "utf8")).toBe(
      skill.documents[0]!.content,
    );
    const db = new Database(join(directory, "store.sqlite"));
    try {
      expect(
        db
          .query(
            "SELECT name, description, instructions FROM skills WHERE id = ?",
          )
          .get(skill.id),
      ).toEqual({ name: "", description: "", instructions: "" });
      expect(
        db
          .query("SELECT * FROM skill_documents WHERE skill_id = ?")
          .all(skill.id),
      ).toEqual([]);
    } finally {
      db.close();
    }
    close(store);
    expect(open(directory).getSkill(skill.id)).toEqual(skill);
  });

  test("roundtrips external skill and reference edits through repository reads and patches", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const bot = store.createAgent(botInput);
    const skill = store.createSkill({ ...skillInput, agentId: bot.id });
    const folder = skillDirectory(directory, bot.id, skill.id);
    const edited =
      "---\nname: Edited research\ndescription: An editor description\n---\n# External instructions\n\nUse the handwritten index.\n";
    writeFileSync(join(folder, "SKILL.md"), edited);
    writeFileSync(
      join(folder, "references/archive.md"),
      "External reference.\n",
    );
    writeFileSync(join(folder, "references/new.md"), "A new reference.\n");
    const expected = {
      id: skill.id,
      name: "Edited research",
      description: "An editor description",
      instructions: "# External instructions\n\nUse the handwritten index.\n",
      documents: [
        { path: "references/archive.md", content: "External reference.\n" },
        { path: "references/new.md", content: "A new reference.\n" },
      ],
    };
    expect(store.getSkill(skill.id)).toMatchObject(expected);
    expect(store.listSkills(bot.id)).toMatchObject([expected]);
    expect(store.updateSkill(skill.id, { pinned: true })).toMatchObject({
      ...expected,
      pinned: true,
    });
    expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toBe(edited);
    const documents = [
      { path: "references/new.md", content: "Repository edit.\n" },
    ];
    expect(
      store.updateSkill(skill.id, { name: "Renamed", documents }),
    ).toMatchObject({
      ...expected,
      name: "Renamed",
      documents,
    });
    expect(existsSync(join(folder, "references/archive.md"))).toBe(false);
    expect(readFileSync(join(folder, "references/new.md"), "utf8")).toBe(
      documents[0]!.content,
    );
    close(store);
    expect(open(directory).getSkill(skill.id)).toMatchObject({
      ...expected,
      name: "Renamed",
      documents,
      pinned: true,
    });
  });

  test("keeps the same folder identity across rename, use, deletion and learned-change reverts", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const bot = store.createAgent(botInput);
    const skill = store.createSkill({ ...skillInput, agentId: bot.id });
    const folder = skillDirectory(directory, bot.id, skill.id);
    store.updateSkill(skill.id, {
      name: "Renamed",
      instructions: "Updated.\n",
    });
    store.recordSkillUse(skill.id);
    const updated = store.getSkill(skill.id)!;
    expect(updated).toMatchObject({
      id: skill.id,
      name: "Renamed",
      useCount: 1,
    });
    expect(updated.lastUsedAt).not.toBeNull();
    expect(existsSync(join(folder, "SKILL.md"))).toBe(true);
    expect(store.deleteSkill(skill.id)).toBe(true);
    expect(store.getSkill(skill.id)).toBeNull();
    expect(existsSync(folder)).toBe(false);
    const changes = store.listChanges(bot.id);
    expect(changes.map((change) => change.action)).toEqual([
      "delete",
      "update",
      "create",
    ]);
    expect(
      store.revertChange(changes[0]!.id, { actor: "owner" }),
    ).toMatchObject({
      action: "revert",
      revertsId: changes[0]!.id,
    });
    expect(store.getSkill(skill.id)).toEqual(updated);
    expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toContain(
      "Updated.\n",
    );
    store.revertChange(changes[1]!.id, { actor: "owner" });
    expect(store.getSkill(skill.id)).toEqual(skill);
    expect(readFileSync(join(folder, "references/archive.md"), "utf8")).toBe(
      skillInput.documents[0]!.content,
    );
    store.revertChange(changes[2]!.id, { actor: "owner" });
    expect(store.getSkill(skill.id)).toBeNull();
    expect(existsSync(folder)).toBe(false);
  });

  test("duplicates skill packages under new ids and removes only the deleted bot's packages", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const bot = store.createAgent(botInput);
    const original = store.createSkill({ ...skillInput, agentId: bot.id });
    const copy = store.duplicateAgent(bot.id)!;
    const copied = store.listSkills(copy.id);
    expect(copied).toHaveLength(1);
    const skill = copied[0]!;
    expect(skill).toMatchObject({ ...skillInput, agentId: copy.id });
    expect(skill.id).not.toBe(original.id);
    const folder = skillDirectory(directory, copy.id, skill.id);
    expect(readFileSync(join(folder, "references/archive.md"), "utf8")).toBe(
      skillInput.documents[0]!.content,
    );
    expect(store.deleteAgent(bot.id)).toBe(true);
    expect(existsSync(join(directory, "profiles", bot.id))).toBe(false);
    expect(store.getSkill(original.id)).toBeNull();
    close(store);
    expect(open(directory).getSkill(skill.id)).toEqual(skill);
    expect(existsSync(join(folder, "SKILL.md"))).toBe(true);
  });

  test("keeps shared skills outside bot folders through restart and bot deletion", () => {
    const directory = makeDirectory();
    const store = open(directory);
    const bot = store.createAgent(botInput);
    const shared = store.createSkill(skillInput);
    expect(shared.agentId).toBeNull();
    expect(store.listSkills(null)).toEqual([shared]);
    expect(store.listSkills(bot.id)).toEqual([]);
    expect(existsSync(skillDirectory(directory, bot.id, shared.id))).toBe(
      false,
    );
    expect(store.deleteAgent(bot.id)).toBe(true);
    close(store);
    const reopened = open(directory);
    expect(reopened.getSkill(shared.id)).toEqual(shared);
    expect(reopened.listSkills(null)).toEqual([shared]);
  });

  test("restart refuses a mismatched existing package without clearing original legacy data", () => {
    const { directory, folder, skill } = legacyStore();
    mkdirSync(join(folder, "references"), { recursive: true });
    const conflicting =
      "---\nname: Conflicting\ndescription: Not the legacy skill\n---\nOther instructions.\n";
    writeFileSync(join(folder, "SKILL.md"), conflicting);
    writeFileSync(join(folder, "references/archive.md"), "Other reference.\n");
    const db = new Database(join(directory, "store.sqlite"));
    try {
      const original = db
        .query("SELECT * FROM skills WHERE id = ?")
        .get(skill.id);
      const documents = db
        .query("SELECT * FROM skill_documents WHERE skill_id = ?")
        .all(skill.id);
      expect(() => open(directory)).toThrow();
      expect(
        db.query("SELECT * FROM skills WHERE id = ?").get(skill.id),
      ).toEqual(original);
      expect(
        db
          .query("SELECT * FROM skill_documents WHERE skill_id = ?")
          .all(skill.id),
      ).toEqual(documents);
      expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toBe(conflicting);
      expect(readFileSync(join(folder, "references/archive.md"), "utf8")).toBe(
        "Other reference.\n",
      );
    } finally {
      db.close();
    }
    rmSync(folder, { recursive: true });
    expect(open(directory).getSkill(skill.id)).toEqual(skill);
  });
});
