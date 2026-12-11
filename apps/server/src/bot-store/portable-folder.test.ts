import { expect, test } from "bun:test";
import { defaultAvatarDefinition } from "../contract/avatar";
import { type BotProfile, formatProfileSoul } from "./profile-folder";
import {
  decodeFolder,
  encodeFolder,
  folderRevision,
  MAX_PORTABLE_FOLDER_FILES,
} from "./portable-folder";

const profile: BotProfile = {
  name: "Aster",
  description: "Helpful bot",
  instructions: "\n# Purpose\r\nHelp 雪.\n",
  memory: "Remember this.\n",
  avatar: defaultAvatarDefinition("bot"),
};
const newFiles = () =>
  encodeFolder(profile).filter((file) => file.path !== "revision.txt");
function changed(path: string, content: string) {
  return newFiles().map((file) =>
    file.path === path ? { path, content } : file,
  );
}

test("round trips portable profile fields", () => {
  const files = encodeFolder(profile);
  expect(files.map((file) => file.path)).toEqual([
    "MEMORY.md",
    "SOUL.md",
    "avatar.json",
    "revision.txt",
  ]);
  expect(decodeFolder(files)).toEqual({
    profile,
    revision: folderRevision(profile),
  });
});

test("accepts a new folder without a baseline revision", () => {
  expect(decodeFolder(newFiles())).toEqual({ profile });
});

test("retains an old baseline after editing portable values", () => {
  const files = encodeFolder(profile);
  const revision = folderRevision(profile);
  const decoded = decodeFolder(
    files.map((file) =>
      file.path === "MEMORY.md" ? { ...file, content: "Edited" } : file,
    ),
  );
  expect(decoded.profile.memory).toBe("Edited");
  expect(decoded.revision).toBe(revision);
  expect(folderRevision(decoded.profile)).not.toBe(revision);
});

test("canonicalizes schema values and ignores host fields", () => {
  const dirty = {
    ...profile,
    name: " Aster ",
    model: "private",
    tools: ["secret"],
    delegates: ["host"],
  };
  expect(encodeFolder(dirty)).toEqual(encodeFolder(profile));
  expect(folderRevision(dirty)).toBe(folderRevision(profile));
});

test("revision is deterministic across avatar property order", () => {
  const avatar = Object.fromEntries(
    Object.entries(profile.avatar).reverse(),
  ) as typeof profile.avatar;
  expect(folderRevision({ ...profile, avatar })).toBe(folderRevision(profile));
});

test.each(["name", "description", "instructions", "memory"] as const)(
  "revision covers profile %s",
  (field) => {
    expect(
      folderRevision({ ...profile, [field]: profile[field] + "!" }),
    ).not.toBe(folderRevision(profile));
  },
);

test("revision covers avatar changes", () => {
  expect(
    folderRevision({
      ...profile,
      avatar: { ...profile.avatar, color: "#123456" },
    }),
  ).not.toBe(folderRevision(profile));
});

test("reads editor YAML without hashing its formatting", () => {
  const files = changed(
    "SOUL.md",
    `---\r\n# comment\r\ndescription: Helpful bot\r\nname: Aster\r\nversion: 1\r\n---\r\n${profile.instructions}`,
  );
  const decoded = decodeFolder(files.reverse());
  expect(folderRevision(decoded.profile)).toBe(folderRevision(profile));
});

test.each([
  "../SOUL.md",
  "/SOUL.md",
  "skills/a/SKILL.md",
  "skills/a/references/a.md",
  "workspace/skills/a/SKILL.md",
  "model.json",
  "skills/shared.json",
  "SOUL.md/",
  "revision.txt\u0000",
])("rejects unmanaged path %j", (path) => {
  expect(() =>
    decodeFolder([...newFiles(), { path, content: "bad" }]),
  ).toThrow();
});

test("rejects duplicate paths", () => {
  const files = newFiles();
  expect(() => decodeFolder([...files, files[0]!])).toThrow("Duplicate");
});

test.each(["SOUL.md", "MEMORY.md", "avatar.json"])("requires %s", (path) => {
  expect(() =>
    decodeFolder(newFiles().filter((file) => file.path !== path)),
  ).toThrow("Missing");
});

test.each([
  "",
  "A".repeat(64),
  "a".repeat(63),
  "a".repeat(65),
  "a".repeat(64) + "\n\n",
  "a".repeat(64) + "\r\n",
  " " + "a".repeat(64),
])("rejects malformed baseline %j", (content) => {
  expect(() =>
    decodeFolder([...newFiles(), { path: "revision.txt", content }]),
  ).toThrow();
});

test("accepts a lowercase baseline with one optional final newline", () => {
  for (const suffix of ["", "\n"]) {
    expect(
      decodeFolder([
        ...newFiles(),
        { path: "revision.txt", content: "a".repeat(64) + suffix },
      ]).revision,
    ).toBe("a".repeat(64));
  }
});

test.each([
  { ...profile, name: "" },
  { ...profile, name: "x".repeat(81) },
  { ...profile, description: "x".repeat(1001) },
  { ...profile, instructions: "x".repeat(32001) },
  { ...profile, memory: "x".repeat(32001) },
])("enforces imported profile limits (case %#)", (invalid) => {
  expect(() => encodeFolder(invalid)).toThrow();
  const files = changed("SOUL.md", formatProfileSoul(invalid)).map((file) =>
    file.path === "MEMORY.md" ? { ...file, content: invalid.memory } : file,
  );
  expect(() => decodeFolder(files)).toThrow();
});

test.each(["{}", "{", JSON.stringify({ ...profile.avatar, color: "bad" })])(
  "rejects malformed avatars %s",
  (content) => {
    expect(() => decodeFolder(changed("avatar.json", content))).toThrow();
  },
);

test("rejects too many files before parsing contents", () => {
  expect(() =>
    decodeFolder(
      Array.from({ length: MAX_PORTABLE_FOLDER_FILES + 1 }, () => ({
        path: "SOUL.md",
        content: "",
      })),
    ),
  ).toThrow("Too many");
});

test("bounds file content by UTF-8 bytes rather than characters", () => {
  expect(() =>
    decodeFolder(
      changed("MEMORY.md", "雪".repeat(Math.ceil((512 * 1024) / 3))),
    ),
  ).toThrow("byte limits");
});
