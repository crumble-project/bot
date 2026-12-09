import { expect, test } from "bun:test";
import { defaultAvatarDefinition } from "../contract/avatar";
import { MAX_SKILL_FILE_BYTES } from "../shared/limits";
import { type BotProfile, formatProfileSoul } from "./profile-folder";
import {
  decodeFolder,
  encodeFolder,
  folderRevision,
  MAX_PORTABLE_FOLDER_BYTES,
  MAX_PORTABLE_FOLDER_FILES,
} from "./portable-folder";

const profile: BotProfile = {
  name: "Aster",
  description: "Helpful bot",
  instructions: "\n# Purpose\r\nHelp 雪.\n",
  memory: "Remember this.\n",
  avatar: defaultAvatarDefinition("bot"),
};
const skill = {
  id: "own-1",
  name: "Research",
  description: "Find sources",
  instructions: "\nRead primary sources.\n",
  documents: [
    { path: "references/z.md", content: "Last\n" },
    { path: "references/a.md", content: "First 雪\n" },
  ],
};
const sortedSkill = { ...skill, documents: [...skill.documents].reverse() };
const newFiles = () =>
  encodeFolder(profile, [skill]).filter((file) => file.path !== "revision.txt");
function changed(path: string, content: string) {
  return newFiles().map((file) =>
    file.path === path ? { path, content } : file,
  );
}

test("round trips portable profile fields and owned skill references", () => {
  const files = encodeFolder(profile, [skill]);
  expect(files.map((file) => file.path)).toEqual([
    "MEMORY.md",
    "SOUL.md",
    "avatar.json",
    "revision.txt",
    "skills/own-1/SKILL.md",
    "skills/own-1/references/a.md",
    "skills/own-1/references/z.md",
  ]);
  expect(decodeFolder(files)).toEqual({
    profile,
    skills: [sortedSkill],
    revision: folderRevision(profile, [skill]),
  });
});

test("accepts a new folder without a baseline revision", () => {
  expect(decodeFolder(newFiles())).toEqual({ profile, skills: [sortedSkill] });
  expect(decodeFolder(encodeFolder(profile, []))).toEqual({
    profile,
    skills: [],
    revision: folderRevision(profile, []),
  });
});

test("retains an old baseline after editing portable values", () => {
  const files = encodeFolder(profile, [skill]);
  const revision = folderRevision(profile, [skill]);
  const decoded = decodeFolder(
    files.map((file) =>
      file.path === "MEMORY.md" ? { ...file, content: "Edited" } : file,
    ),
  );
  expect(decoded.profile.memory).toBe("Edited");
  expect(decoded.revision).toBe(revision);
  expect(folderRevision(decoded.profile, decoded.skills)).not.toBe(revision);
});

test("canonicalizes schema values and ignores host fields", () => {
  const dirty = {
    ...profile,
    name: " Aster ",
    model: "private",
    tools: ["secret"],
    delegates: ["host"],
  };
  const dirtySkill = {
    ...skill,
    name: " Research ",
    agentId: "host",
    pinned: true,
  };
  expect(encodeFolder(dirty, [dirtySkill])).toEqual(
    encodeFolder(profile, [skill]),
  );
  expect(folderRevision(dirty, [dirtySkill])).toBe(
    folderRevision(profile, [skill]),
  );
});

test("revision is deterministic across skill, reference, and avatar property order", () => {
  const other = { ...skill, id: "own-2" };
  expect(encodeFolder(profile, [other, skill])).toEqual(
    encodeFolder(profile, [sortedSkill, other]),
  );
  const avatar = Object.fromEntries(
    Object.entries(profile.avatar).reverse(),
  ) as typeof profile.avatar;
  expect(folderRevision({ ...profile, avatar }, [skill])).toBe(
    folderRevision(profile, [sortedSkill]),
  );
});

test.each(["name", "description", "instructions", "memory"] as const)(
  "revision covers profile %s",
  (field) => {
    expect(
      folderRevision({ ...profile, [field]: profile[field] + "!" }, [skill]),
    ).not.toBe(folderRevision(profile, [skill]));
  },
);

test("revision covers avatar changes", () => {
  expect(
    folderRevision(
      { ...profile, avatar: { ...profile.avatar, color: "#123456" } },
      [skill],
    ),
  ).not.toBe(folderRevision(profile, [skill]));
});

test.each(["id", "name", "description", "instructions"] as const)(
  "revision covers skill %s",
  (field) => {
    expect(
      folderRevision(profile, [{ ...skill, [field]: skill[field] + "x" }]),
    ).not.toBe(folderRevision(profile, [skill]));
  },
);

test("revision covers reference paths and contents", () => {
  const revision = folderRevision(profile, [skill]);
  for (const documents of [
    [],
    [{ path: "references/new.md", content: "Last\n" }],
    [{ ...skill.documents[0]!, content: "Changed" }],
  ]) {
    expect(folderRevision(profile, [{ ...skill, documents }])).not.toBe(
      revision,
    );
  }
  expect(folderRevision(profile, [])).not.toBe(revision);
});

test("reads editor YAML without hashing its formatting", () => {
  const files = changed(
    "SOUL.md",
    `---\r\n# comment\r\ndescription: Helpful bot\r\nname: Aster\r\nversion: 1\r\n---\r\n${profile.instructions}`,
  );
  const decoded = decodeFolder(files.reverse());
  expect(folderRevision(decoded.profile, decoded.skills)).toBe(
    folderRevision(profile, [skill]),
  );
});

test.each([
  "../SOUL.md",
  "/SOUL.md",
  "skills/a/../SKILL.md",
  "skills/a/references/../secret.md",
  "skills/a/references/deep/file.md",
  "skills/a/references/A.md",
  "skills/a/SKILL.md\n",
  "skills/a/references/a.md\n",
  "skills/a\\SKILL.md",
  "model.json",
  "skills/shared.json",
  "skills/.hidden/SKILL.md",
  "SOUL.md/",
  "revision.txt\u0000",
])("rejects unmanaged path %j", (path) => {
  expect(() =>
    decodeFolder([...newFiles(), { path, content: "bad" }]),
  ).toThrow();
});

test("rejects duplicate paths including filesystem case aliases", () => {
  const files = newFiles();
  expect(() => decodeFolder([...files, files[0]!])).toThrow("Duplicate");
  expect(() =>
    decodeFolder([...files, { path: "skills/OWN-1/SKILL.md", content: "" }]),
  ).toThrow("Duplicate");
});

test.each(["SOUL.md", "MEMORY.md", "avatar.json", "skills/own-1/SKILL.md"])(
  "requires %s",
  (path) => {
    expect(() =>
      decodeFolder(newFiles().filter((file) => file.path !== path)),
    ).toThrow("Missing");
  },
);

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
  expect(() => encodeFolder(invalid, [])).toThrow();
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

test("enforces skill domain limits", () => {
  expect(() =>
    decodeFolder(
      changed(
        "skills/own-1/SKILL.md",
        "---\nname: Research\ndescription: Find sources\n---\n" +
          "x".repeat(32001),
      ),
    ),
  ).toThrow();
  expect(() =>
    decodeFolder(changed("skills/own-1/references/a.md", "")),
  ).toThrow();
  expect(() =>
    decodeFolder(changed("skills/own-1/references/a.md", "x".repeat(64001))),
  ).toThrow();
  const documents = Array.from({ length: 21 }, (_, i) => ({
    path: `skills/own-1/references/${i}.md`,
    content: "x",
  }));
  expect(() =>
    decodeFolder([
      ...newFiles().filter((file) => !file.path.includes("references/")),
      ...documents,
    ]),
  ).toThrow();
});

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
      changed("MEMORY.md", "雪".repeat(Math.ceil(MAX_SKILL_FILE_BYTES / 3))),
    ),
  ).toThrow("byte limits");
});

test("bounds total content before parsing domain values", () => {
  const files = Array.from(
    { length: MAX_PORTABLE_FOLDER_BYTES / MAX_SKILL_FILE_BYTES + 1 },
    (_, i) => ({
      path: `skills/s${i}/SKILL.md`,
      content: "x".repeat(MAX_SKILL_FILE_BYTES),
    }),
  );
  expect(() => decodeFolder(files)).toThrow("byte limits");
});

test("rejects unsafe and repeated skill ids on export", () => {
  for (const id of ["..", "a/b", "a\n", "a".repeat(129)]) {
    expect(() => encodeFolder(profile, [{ ...skill, id }])).toThrow();
  }
  expect(() => encodeFolder(profile, [skill, skill])).toThrow("Duplicate");
});
