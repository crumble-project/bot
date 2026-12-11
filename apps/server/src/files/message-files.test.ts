import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Effect } from "effect";
import { Store } from "../../test/support/store";
import { attachmentEnv } from "../../test/support/attachment-env";
import { Library } from "./library";
import { FileStore } from "./file-store";
import { modelBlocks, resolveMessageFiles } from "./message-files";
import { attachmentPath } from "./workspace-attachments";
import { httpStatus } from "../shared/errors";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "message-files-"));
  const store = new Store(dir);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => store.close());
  const agent = store.createAgent({
    name: "Ada",
    description: "",
    instructions: "",
    provider: "faux",
    model: "chat",
    tools: [],
    mcpServers: [],
    delegates: [],
  });
  const library = store.runtime.runSync(Library);
  const fileStore = store.runtime.runSync(FileStore);
  const ref = { kind: "bot" as const, agentId: agent.id };
  const environment = { env: attachmentEnv(dir), context: BACKGROUND_CONTEXT };
  const upload = (name: string, text: string, mimeType = "text/plain") =>
    Effect.runPromise(
      library.upload(ref, { name, mimeType, body: new Blob([text]).stream() }),
    );
  const deliver = (ids: string[]) =>
    Effect.runPromise(
      resolveMessageFiles(library, fileStore, ref, ids, environment),
    );
  return { dir, upload, deliver, environment, library, fileStore, ref };
}

test("sanitizes attachment filenames without letting IDs escape their directory", () => {
  expect(attachmentPath("one", "../../a\\report?.pdf")).toBe(
    "/workspace/attachments/one/report_.pdf",
  );
  expect(attachmentPath("one", "..")).toBe("/workspace/attachments/one/file");
  expect(() => attachmentPath("../escape", "safe")).toThrow(
    "Invalid attachment ID",
  );
});

test("delivers same-named attachments to distinct readable paths", async () => {
  const { dir, upload, deliver } = setup();
  const first = await upload("report.txt", "first");
  const second = await upload("report.txt", "second");
  const resolved = await deliver([first.file.id, second.file.id]);
  expect(
    await Bun.file(
      join(dir, "attachments", first.file.id, "report.txt"),
    ).text(),
  ).toBe("first");
  expect(
    await Bun.file(
      join(dir, "attachments", second.file.id, "report.txt"),
    ).text(),
  ).toBe("second");
  const blocks = JSON.stringify(modelBlocks(resolved));
  expect(blocks).toContain(attachmentPath(first.file.id, "report.txt"));
  expect(blocks).toContain(attachmentPath(second.file.id, "report.txt"));
  expect(blocks).not.toContain("library tool");
});

test("retains image blocks alongside the workspace path", async () => {
  const { upload, deliver } = setup();
  const image = await upload("image.png", "image bytes", "image/png");
  const blocks = modelBlocks(await deliver([image.file.id]));
  expect(blocks).toContainEqual({
    type: "image",
    mimeType: "image/png",
    data: Buffer.from("image bytes").toString("base64"),
  });
  expect(JSON.stringify(blocks)).toContain(
    attachmentPath(image.file.id, "image.png"),
  );
});

test("rejects symlinked attachment directories without writing outside the workspace", async () => {
  const { dir, upload, deliver } = setup();
  const file = await upload("secret.txt", "secret");
  const outside = mkdtempSync(join(tmpdir(), "attachment-outside-"));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(dir, "attachments"));
  symlinkSync(outside, join(dir, "attachments", file.file.id));
  await expect(deliver([file.file.id])).rejects.toThrow("Retry the message");
  expect(await Bun.file(join(outside, "secret.txt")).exists()).toBe(false);
});

test("delivery without a workspace is a retryable server failure", async () => {
  const { upload, library, fileStore, ref } = setup();
  const file = await upload("report.txt", "complete");
  const error = await Effect.runPromise(
    resolveMessageFiles(library, fileStore, ref, [file.file.id]).pipe(
      Effect.flip,
    ),
  );
  expect(error._tag).toBe("Unavailable");
  expect(httpStatus(error)).toBe(503);
});

test("delivery with missing original bytes is a retryable server failure", async () => {
  const { dir, upload, library, fileStore, ref, environment } = setup();
  const file = await upload("report.txt", "complete");
  rmSync(join(dir, "files"), { recursive: true });
  const error = await Effect.runPromise(
    resolveMessageFiles(
      library,
      fileStore,
      ref,
      [file.file.id],
      environment,
    ).pipe(Effect.flip),
  );
  expect(error._tag).toBe("Unavailable");
  expect(httpStatus(error)).toBe(503);
});

test("retry replaces a partial copy rather than appending to it", async () => {
  const { dir, upload, deliver } = setup();
  const file = await upload("report.txt", "complete");
  const target = join(dir, "attachments", file.file.id, "report.txt");
  mkdirSync(join(dir, "attachments", file.file.id), { recursive: true });
  await Bun.write(target, "partial");
  await deliver([file.file.id]);
  expect(await Bun.file(target).text()).toBe("complete");
});
