import { expect, test } from "bun:test";
import { readProfileFolder } from "./profile-folder";

function file(path: string, content = "", size = content.length) {
  return {
    name: path.split("/").at(-1)!,
    webkitRelativePath: path,
    size,
    text: async () => content,
  };
}

test("strips only the selected root while retaining nested paths and revision bytes", async () => {
  expect(
    await readProfileFolder([
      file("ROOT/profile.json", "{}"),
      file("ROOT/notes/nested/context.md", "instructions"),
      file("ROOT/revision.txt", "revision-token\n"),
      file("ROOT/.DS_Store", "ignored"),
      file("ROOT/notes/.DS_Store", "ignored"),
    ]),
  ).toEqual({
    files: [
      { path: "profile.json", content: "{}" },
      { path: "notes/nested/context.md", content: "instructions" },
      { path: "revision.txt", content: "revision-token\n" },
    ],
  });
});

test("rejects more than 512 files before reading text", async () => {
  const unreadable = {
    ...file("ROOT/file"),
    text: async () => {
      throw new Error("Text was loaded");
    },
  };
  await expect(
    readProfileFolder(Array.from({ length: 513 }, () => unreadable)),
  ).rejects.toThrow("512 files");
});

test("rejects more than 8 MiB before reading text", async () => {
  const unreadable = {
    ...file("ROOT/file", "", 8 * 1024 * 1024 + 1),
    text: async () => {
      throw new Error("Text was loaded");
    },
  };
  await expect(readProfileFolder([unreadable])).rejects.toThrow("8 MiB");
});

test("accepts exactly 512 files totaling 8 MiB", async () => {
  const folder = await readProfileFolder(
    Array.from({ length: 512 }, (_, index) =>
      file(`ROOT/${index}`, "text", 16384),
    ),
  );
  expect(folder.files).toHaveLength(512);
  expect(folder.files.at(-1)).toEqual({ path: "511", content: "text" });
});

test("rejects selections without a folder root", async () => {
  await expect(readProfileFolder([file("profile.json")])).rejects.toThrow(
    "Choose a folder",
  );
});

test("rejects a folder containing only OS metadata", async () => {
  await expect(readProfileFolder([file("ROOT/.DS_Store")])).rejects.toThrow(
    "extracted profile folder",
  );
});
