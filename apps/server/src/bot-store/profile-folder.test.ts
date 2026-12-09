import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotProfile,
  initializeProfile,
  readProfile,
  removeProfile,
  updateProfile,
} from "./profile-folder";

const directories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "bot-profile-"));
  directories.push(root);
  return root;
}

const profile: BotProfile = {
  name: "Aster",
  description: "A helpful bot",
  instructions: "# Purpose\n\nHelp the owner.\n",
  memory: "Remember this.\n",
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("profiles survive a new process without in-memory state", () => {
  const root = join(temporaryRoot(), "profiles");
  initializeProfile(root, "bot-1", profile);
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `import { readProfile } from ${JSON.stringify(import.meta.dir + "/profile-folder.ts")}; process.stdout.write(JSON.stringify(readProfile(process.argv[1], process.argv[2])));`,
      root,
      "bot-1",
    ],
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual(profile);
});

test.each([
  "",
  "\n\nleading and trailing\n\n",
  "---\nname: not metadata\n---\n",
  'quotes: " \\ # :\t\r\nUnicode: 雪 𝄞\u0085\u2028\u2029',
  "\u0000\u0001\b\f\r",
])("preserves every field exactly for legacy string %j", (value) => {
  const root = temporaryRoot();
  const original = {
    name: value,
    description: value,
    instructions: value,
    memory: value,
  };
  initializeProfile(root, "bot", original);
  expect(readProfile(root, "bot")).toEqual(original);
  expect(readFileSync(join(root, "bot", "MEMORY.md"), "utf8")).toBe(value);
});

test("reinitializing an identical profile leaves existing files untouched", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  const path = join(root, "bot", "SOUL.md");
  const edited =
    "---\nversion: 1\nname: Aster\ndescription: A helpful bot\n---\n" +
    profile.instructions;
  writeFileSync(path, edited);
  const inode = lstatSync(path).ino;
  initializeProfile(root, "bot", profile);
  expect(readFileSync(path, "utf8")).toBe(edited);
  expect(lstatSync(path).ino).toBe(inode);
  expect(readdirSync(root)).toEqual(["bot"]);
});

test("initialization refuses to overwrite a different existing profile", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  expect(() =>
    initializeProfile(root, "bot", { ...profile, name: "Other" }),
  ).toThrow("differs");
  expect(readProfile(root, "bot")).toEqual(profile);
});

test("initialization refuses to repair an incomplete existing directory", () => {
  const root = temporaryRoot();
  mkdirSync(join(root, "bot"));
  expect(() => initializeProfile(root, "bot", profile)).toThrow();
  expect(readdirSync(join(root, "bot"))).toEqual([]);
});

test("reads editor-written YAML frontmatter and raw prose without trimming", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  writeFileSync(
    join(root, "bot", "SOUL.md"),
    "---\r\nversion: 1\r\nname: Edited\r\ndescription: |-\r\n  Two lines\r\n  of description\r\n---\r\n\r\n# Edited instructions\r\n",
  );
  writeFileSync(join(root, "bot", "MEMORY.md"), "\nExternal memory\n\n");
  expect(readProfile(root, "bot")).toEqual({
    name: "Edited",
    description: "Two lines\nof description",
    instructions: "\r\n# Edited instructions\r\n",
    memory: "\nExternal memory\n\n",
  });
});

test("patches use current edited files and atomically replace only changed files", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  const directory = join(root, "bot");
  const soulPath = join(directory, "SOUL.md");
  const memoryPath = join(directory, "MEMORY.md");
  writeFileSync(memoryPath, "External memory");
  const soulInode = lstatSync(soulPath).ino;
  const memoryInode = lstatSync(memoryPath).ino;
  updateProfile(root, "bot", { description: "Updated" });
  expect(lstatSync(soulPath).ino).not.toBe(soulInode);
  expect(lstatSync(memoryPath).ino).toBe(memoryInode);
  expect(readProfile(root, "bot")).toEqual({
    ...profile,
    description: "Updated",
    memory: "External memory",
  });
  const soulAfter = readFileSync(soulPath, "utf8");
  updateProfile(root, "bot", { memory: "" });
  expect(lstatSync(memoryPath).ino).not.toBe(memoryInode);
  expect(readFileSync(memoryPath, "utf8")).toBe("");
  expect(readFileSync(soulPath, "utf8")).toBe(soulAfter);
  expect(readdirSync(directory).sort()).toEqual(["MEMORY.md", "SOUL.md"]);
});

test("ignores host configuration fields in runtime patches", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  const patch = { name: "Renamed", model: "private-model", sandbox: true };
  updateProfile(root, "bot", patch);
  expect(readProfile(root, "bot")).toEqual({ ...profile, name: "Renamed" });
  expect(readFileSync(join(root, "bot", "SOUL.md"), "utf8")).not.toContain(
    "private-model",
  );
});

test("refuses symlink profile roots without touching their target", () => {
  const parent = temporaryRoot();
  const target = temporaryRoot();
  initializeProfile(target, "bot", profile);
  const root = join(parent, "profiles");
  symlinkSync(target, root);
  expect(() => readProfile(root, "bot")).toThrow("Not a profile directory");
  expect(() => initializeProfile(root, "bot", profile)).toThrow(
    "Not a profile directory",
  );
  expect(() => updateProfile(root, "bot", { memory: "Bad" })).toThrow();
  expect(() => removeProfile(root, "bot")).toThrow();
  expect(readProfile(target, "bot")).toEqual(profile);
});

test("unchanged patches preserve editor formatting and file identity", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  const path = join(root, "bot", "SOUL.md");
  const inode = lstatSync(path).ino;
  updateProfile(root, "bot", {});
  updateProfile(root, "bot", { memory: undefined });
  updateProfile(root, "bot", profile);
  expect(lstatSync(path).ino).toBe(inode);
});

test.each([
  "",
  ".",
  "..",
  "../escape",
  "/absolute",
  "a/b",
  "a\\b",
  "a\u0000b",
  "C:drive",
])("rejects unsafe id %j in every operation", (id) => {
  const root = temporaryRoot();
  expect(() => readProfile(root, id)).toThrow("Invalid bot profile id");
  expect(() => initializeProfile(root, id, profile)).toThrow(
    "Invalid bot profile id",
  );
  expect(() => updateProfile(root, id, {})).toThrow("Invalid bot profile id");
  expect(() => removeProfile(root, id)).toThrow("Invalid bot profile id");
  expect(readdirSync(root)).toEqual([]);
});

test("refuses symlink profile directories without touching their target", () => {
  const root = temporaryRoot();
  const outside = temporaryRoot();
  initializeProfile(outside, "target", profile);
  symlinkSync(join(outside, "target"), join(root, "bot"));
  expect(() => readProfile(root, "bot")).toThrow("Not a profile directory");
  expect(() => initializeProfile(root, "bot", profile)).toThrow(
    "Not a profile directory",
  );
  expect(() => updateProfile(root, "bot", { memory: "Bad" })).toThrow();
  expect(() => removeProfile(root, "bot")).toThrow();
  expect(readProfile(outside, "target")).toEqual(profile);
});

test("refuses symlink files rather than reading or changing their targets", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  const outside = join(temporaryRoot(), "memory");
  writeFileSync(outside, "Private");
  rmSync(join(root, "bot", "MEMORY.md"));
  symlinkSync(outside, join(root, "bot", "MEMORY.md"));
  expect(() => readProfile(root, "bot")).toThrow("Not a profile file");
  expect(() => updateProfile(root, "bot", { memory: "Bad" })).toThrow();
  expect(readFileSync(outside, "utf8")).toBe("Private");
});

test.each([
  "no frontmatter",
  "---\nversion: 2\nname: Bot\ndescription: Test\n---\nBody",
  "---\nversion: 1\nname: 42\ndescription: Test\n---\nBody",
  "---\nversion: 1\nname: Bot\n---\nBody",
])("rejects malformed or unsupported SOUL.md %j without writing", (text) => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  const path = join(root, "bot", "SOUL.md");
  writeFileSync(path, text);
  expect(() => updateProfile(root, "bot", { name: "Overwrite" })).toThrow();
  expect(readFileSync(path, "utf8")).toBe(text);
});

test("removes only the selected bot folder and tolerates repeated deletion", () => {
  const root = temporaryRoot();
  initializeProfile(root, "bot", profile);
  initializeProfile(root, "other", profile);
  removeProfile(root, "bot");
  removeProfile(root, "bot");
  expect(existsSync(join(root, "bot"))).toBe(false);
  expect(readProfile(root, "other")).toEqual(profile);
});
