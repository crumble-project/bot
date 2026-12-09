import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkillInput } from "../contract/skills";
import {
  initializeSkillFolder,
  readSkillFolder,
  removeSkillFolder,
  updateSkillFolder,
} from "./skill-folder";

const roots: string[] = [];
function root(): string {
  const path = mkdtempSync(join(tmpdir(), "skill-folder-"));
  roots.push(path);
  mkdirSync(join(path, "bot"));
  return path;
}
const input: SkillInput = {
  name: " Testing 雪 ",
  description: ' Quotes: " \\ # :\n\u0085\u2028\u2029 ',
  instructions: "\n\n---\nraw body\r\n\u0000\n",
  documents: [{ path: "references/topic.md", content: "\n raw reference\r\n" }],
};
const next: SkillInput = {
  name: "Next",
  description: "",
  instructions: "Replacement",
  documents: [{ path: "references/new.md", content: "New reference" }],
};
const folder = (path: string) => join(path, "bot", "skills", "skill");
afterEach(() => {
  for (const path of roots.splice(0))
    rmSync(path, { recursive: true, force: true });
});

test("round trips exact fields with version-free YAML and raw bodies", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", {
    ...input,
    pinned: true,
  } as SkillInput);
  expect(readSkillFolder(path, "bot", "skill")).toEqual(input);
  const source = readFileSync(join(folder(path), "SKILL.md"), "utf8");
  expect(source).not.toContain("version:");
  expect(source).not.toContain("pinned:");
  expect(source.endsWith(input.instructions)).toBe(true);
  expect(readFileSync(join(folder(path), "references/topic.md"), "utf8")).toBe(
    input.documents[0]!.content,
  );
});

test("reads edited YAML while ignoring unrelated metadata", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  writeFileSync(
    join(folder(path), "SKILL.md"),
    "---\r\nname: Edited\r\ndescription: |-\r\n  Two\r\n  lines\r\nversion: 99\r\npinned: true\r\n---\r\n\r\nBody\r\n",
  );
  expect(readSkillFolder(path, "bot", "skill")).toEqual({
    ...input,
    name: "Edited",
    description: "Two\nlines",
    instructions: "\r\nBody\r\n",
  });
});

test("identical initialization preserves editor formatting and refuses differing orphan content", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  const file = join(folder(path), "SKILL.md");
  const inode = lstatSync(file).ino;
  initializeSkillFolder(path, "bot", "skill", input);
  expect(lstatSync(file).ino).toBe(inode);
  expect(() => initializeSkillFolder(path, "bot", "skill", next)).toThrow(
    "differs",
  );
  expect(readSkillFolder(path, "bot", "skill")).toEqual(input);
});

test("updates the whole package and removes stale references", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  updateSkillFolder(path, "bot", "skill", next);
  expect(readSkillFolder(path, "bot", "skill")).toEqual(next);
  expect(readdirSync(join(folder(path), "references"))).toEqual(["new.md"]);
  expect(readdirSync(join(path, "bot", "skills"))).toEqual(["skill"]);
});

test.each([
  { ...next, name: " " },
  { ...next, description: "x".repeat(301) },
  { ...next, instructions: "x".repeat(32001) },
  { ...next, documents: [{ path: "references/../escape.md", content: "bad" }] },
  { ...next, documents: [{ path: "references/a.md", content: "" }] },
  {
    ...next,
    documents: [{ path: "references/a.md", content: "x".repeat(64001) }],
  },
  {
    ...next,
    documents: Array.from({ length: 21 }, (_, i) => ({
      path: `references/a${i}.md`,
      content: "x",
    })),
  },
  { ...next, documents: [input.documents[0]!, input.documents[0]!] },
])("invalid input leaves the complete old package untouched %#", (invalid) => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  expect(() =>
    updateSkillFolder(path, "bot", "skill", {
      ...invalid,
      documents: [...invalid.documents],
    }),
  ).toThrow();
  expect(readSkillFolder(path, "bot", "skill")).toEqual(input);
  expect(readdirSync(join(path, "bot", "skills"))).toEqual(["skill"]);
});

test("requires an existing bot profile and existing package for update", () => {
  const path = root();
  expect(() =>
    initializeSkillFolder(path, "missing", "skill", input),
  ).toThrow();
  expect(() => updateSkillFolder(path, "bot", "skill", next)).toThrow();
  expect(readdirSync(path)).toEqual(["bot"]);
  expect(readdirSync(join(path, "bot"))).toEqual([]);
});

test.each(["", ".", "..", "../escape", "/absolute", "a/b", "a\\b", "a\u0000b"])(
  "rejects unsafe ids %j",
  (id) => {
    const path = root();
    for (const [bot, skill] of [
      [id, "skill"],
      ["bot", id],
    ]) {
      expect(() => initializeSkillFolder(path, bot!, skill!, input)).toThrow();
      expect(() => readSkillFolder(path, bot!, skill!)).toThrow();
      expect(() => updateSkillFolder(path, bot!, skill!, next)).toThrow();
      expect(() => removeSkillFolder(path, bot!, skill!)).toThrow();
    }
  },
);

test.each([
  "root",
  "bot",
  "skills",
  "skill",
  "SKILL.md",
  "references",
  "references/topic.md",
])("refuses symlinks at %s without changing targets", (part) => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  const selected =
    part === "root"
      ? path
      : part === "bot"
        ? join(path, "bot")
        : part === "skills"
          ? join(path, "bot", "skills")
          : part === "skill"
            ? folder(path)
            : join(folder(path), part);
  const target = join(root(), "target");
  renameSync(selected, target);
  symlinkSync(target, selected);
  expect(() => readSkillFolder(path, "bot", "skill")).toThrow();
  expect(() => initializeSkillFolder(path, "bot", "skill", input)).toThrow();
  expect(() => updateSkillFolder(path, "bot", "skill", next)).toThrow();
  expect(() => removeSkillFolder(path, "bot", "skill")).toThrow();
  expect(existsSync(target)).toBe(true);
});

test("refuses mutations of unmanaged files without deleting them", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  writeFileSync(join(folder(path), "notes.txt"), "manual");
  expect(() => updateSkillFolder(path, "bot", "skill", next)).toThrow(
    "Unmanaged",
  );
  expect(() => removeSkillFolder(path, "bot", "skill")).toThrow("Unmanaged");
  expect(readFileSync(join(folder(path), "notes.txt"), "utf8")).toBe("manual");
});

test("recovers an interrupted swap before returning old content", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  const backup = join(path, "bot", "skills", ".skill-skill.backup");
  renameSync(folder(path), backup);
  expect(readSkillFolder(path, "bot", "skill")).toEqual(input);
  expect(existsSync(backup)).toBe(false);
});

test("cleans a completed swap backup without reverting the published package", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  const backup = join(path, "bot", "skills", ".skill-skill.backup");
  renameSync(folder(path), backup);
  mkdirSync(folder(path));
  writeFileSync(
    join(folder(path), "SKILL.md"),
    "---\nname: Next\ndescription: ''\n---\nNew body",
  );
  expect(readSkillFolder(path, "bot", "skill").instructions).toBe("New body");
  expect(existsSync(backup)).toBe(false);
});

test("replaces a package with empty instructions and no references", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  const empty = { ...next, instructions: "", documents: [] };
  updateSkillFolder(path, "bot", "skill", empty);
  expect(readSkillFolder(path, "bot", "skill")).toEqual(empty);
  expect(readdirSync(folder(path))).toEqual(["SKILL.md"]);
});

test.each([
  "Missing frontmatter",
  "---\nname: 42\ndescription: Text\n---\nBody",
  "---\nname: Name\n---\nBody",
  `---\nname: Name\ndescription: Text\n---\n${"x".repeat(32001)}`,
  "x".repeat(512 * 1024 + 1),
])(
  "refuses malformed on-disk packages without replacing bytes %#",
  (source) => {
    const path = root();
    initializeSkillFolder(path, "bot", "skill", input);
    const file = join(folder(path), "SKILL.md");
    writeFileSync(file, source);
    expect(() => readSkillFolder(path, "bot", "skill")).toThrow();
    expect(() => initializeSkillFolder(path, "bot", "skill", input)).toThrow();
    expect(() => updateSkillFolder(path, "bot", "skill", next)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(source);
  },
);

test("refuses an unsafe manually added reference without deleting it", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  const file = join(folder(path), "references", "NOTES.txt");
  writeFileSync(file, "manual");
  expect(() => readSkillFolder(path, "bot", "skill")).toThrow();
  expect(() => updateSkillFolder(path, "bot", "skill", next)).toThrow();
  expect(readFileSync(file, "utf8")).toBe("manual");
});

test("removes only the selected package and tolerates repeated removal", () => {
  const path = root();
  initializeSkillFolder(path, "bot", "skill", input);
  initializeSkillFolder(path, "bot", "other", next);
  removeSkillFolder(path, "bot", "skill");
  removeSkillFolder(path, "bot", "skill");
  expect(existsSync(folder(path))).toBe(false);
  expect(readSkillFolder(path, "bot", "other")).toEqual(next);
});
