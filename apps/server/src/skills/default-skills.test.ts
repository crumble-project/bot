import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { DefaultSkills, loadDefaultSkills } from "./default-skills";

test("loads frontmatter and body skills in deterministic directory order", async () => {
  const root = mkdtempSync(join(tmpdir(), "crumble-default-skills-"));

  try {
    for (const name of ["z-last", "a-first"]) mkdirSync(join(root, name));
    await Bun.write(join(root, "z-last", "SKILL.md"), "Body only");
    await Bun.write(
      join(root, "a-first", "SKILL.md"),
      "---\nname: First\ndescription: Desc\n---\nInstructions",
    );
    expect(loadDefaultSkills(root).map((skill) => skill.name)).toEqual([
      "First",
      "z-last",
    ]);
    expect(loadDefaultSkills(root)[0]).toMatchObject({
      id: "common:a-first/SKILL.md",
      instructions: "Instructions",
      path: "a-first/SKILL.md",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loads quoted names, descriptions, and references from a copied skill folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "crumble-copied-skills-"));
  try {
    const folder = join(root, "original-id");
    mkdirSync(join(folder, "references"), { recursive: true });
    const name = 'Review "release" notes';
    const description = "Read the notes:\ncheck references";
    await Bun.write(
      join(folder, "SKILL.md"),
      `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\nRead the checklist.`,
    );
    await Bun.write(
      join(folder, "references/checklist.md"),
      "Check the version.",
    );
    expect(loadDefaultSkills(root)[0]).toMatchObject({
      name,
      description,
      instructions: "Read the checklist.",
      documents: [
        { path: "references/checklist.md", content: "Check the version." },
      ],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects malformed or empty skill documents and tolerates an empty catalog", async () => {
  const root = mkdtempSync(join(tmpdir(), "crumble-default-skills-"));

  try {
    expect(loadDefaultSkills(join(root, "missing"))).toEqual([]);
    mkdirSync(join(root, "empty"));
    await Bun.write(join(root, "empty", "SKILL.md"), "---\nname: Empty\n---\n");
    expect(() => loadDefaultSkills(root)).toThrow("no instructions");
    await Bun.write(join(root, "empty", "SKILL.md"), "---\nname: Empty\n");
    expect(() => loadDefaultSkills(root)).toThrow(
      "Invalid common skill frontmatter",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reloads added, symlinked, and removed skills live and keeps last good snapshot on error", async () => {
  const root = mkdtempSync(join(tmpdir(), "crumble-default-skills-"));
  const external = mkdtempSync(join(tmpdir(), "crumble-external-skill-"));

  try {
    const list = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* DefaultSkills;

        return () => Effect.runPromise(service.list);
      }).pipe(Effect.provide(DefaultSkills.layer(root, true))),
    );

    expect(await list()).toEqual([]);

    mkdirSync(join(root, "local"));
    await Bun.write(
      join(root, "local", "SKILL.md"),
      "---\nname: Local\ndescription: Local skill\n---\nLocal steps",
    );
    expect((await list()).map((skill) => skill.name)).toEqual(["Local"]);

    await Bun.write(
      join(external, "SKILL.md"),
      "---\nname: Linked\ndescription: Linked skill\n---\nLinked steps",
    );
    symlinkSync(external, join(root, "linked"));
    expect((await list()).map((skill) => skill.name)).toEqual([
      "Linked",
      "Local",
    ]);

    await Bun.write(join(root, "local", "SKILL.md"), "---\nname: Broken\n");
    expect((await list()).map((skill) => skill.name)).toEqual([
      "Linked",
      "Local",
    ]);

    rmSync(join(root, "local"), { recursive: true, force: true });
    expect((await list()).map((skill) => skill.name)).toEqual(["Linked"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  }
});
