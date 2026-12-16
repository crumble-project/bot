import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Effect } from "effect";
import { NodeWorkspaceEnv } from "../../test/support/node-workspace-env";
import { Store } from "../../test/support/store";
import type { ConversationId } from "../chat-log/records";
import { Library } from "./library";
import { sendFileExtension } from "./send-file";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup(maxFileBytes = 1024) {
  const directory = mkdtempSync(join(tmpdir(), "send-file-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  const store = new Store(join(directory, "account"));
  cleanups.push(() => store.close());
  const bot = store.createAgent({
    name: "Ada",
    description: "",
    instructions: "",
    provider: "faux",
    model: "chat",
    tools: [],
    mcpServers: [],
    delegates: [],
  });
  const library = store.run(Library);
  const owner = { kind: "bot" as const, agentId: bot.id };
  const extension = sendFileExtension(bot.id, library, maxFileBytes);
  const tool = extension.tools![0]!;
  const env = new NodeWorkspaceEnv({
    cwd: workspace,
    shellEnv: { HOME: workspace },
  });
  const run = (input: { path: string; caption?: string }) =>
    tool.execute(
      input,
      { env, conversationId: 1 as ConversationId, callId: "call-1" },
      BACKGROUND_CONTEXT,
    );
  return {
    workspace,
    owner,
    library,
    run,
    write: (path: string, bytes: string | Uint8Array) =>
      Bun.write(join(workspace, path), bytes),
    download: (id: string) => Effect.runPromise(library.download(owner, id)),
    ownerUpload: () =>
      Effect.runPromise(
        library.upload(owner, {
          name: "owner.txt",
          mimeType: "text/plain",
          body: new Blob(["same bytes"]).stream(),
        }),
      ),
  };
}

test("explains how to recover when the workspace file is missing", async () => {
  const f = setup();
  await expect(f.run({ path: "missing.txt" })).rejects.toThrow(
    /not found.*workspace path/i,
  );
});

test("asks for an archive instead of sending a directory", async () => {
  const f = setup();
  mkdirSync(join(f.workspace, "folder"));
  await expect(f.run({ path: "folder" })).rejects.toThrow(
    /directory.*archive/i,
  );
});

test("rejects an oversized file with compression or splitting guidance", async () => {
  const f = setup();
  await f.write("large.bin", new Uint8Array(1025));
  await expect(f.run({ path: "large.bin" })).rejects.toThrow(
    /larger than 1 KB.*compress or split/i,
  );
});

test("gives separate sends distinct IDs even when their bytes are identical", async () => {
  const f = setup();
  await f.write("first.txt", "same bytes");
  await f.write("second.txt", "same bytes");
  const first = (await f.run({ path: "first.txt" })).details as {
    id: string;
    name: string;
  };
  const second = (await f.run({ path: "second.txt" })).details as {
    id: string;
    name: string;
  };
  expect(second.id).not.toBe(first.id);
  expect(first.name).toBe("first.txt");
  expect(second.name).toBe("second.txt");
});

for (const ownerFirst of [true, false]) {
  test(`owner uploads keep their deduplicated ID when uploaded ${ownerFirst ? "before" : "after"} a send`, async () => {
    const f = setup();
    await f.write("sent.txt", "same bytes");
    const earlier = ownerFirst ? await f.ownerUpload() : undefined;
    const sent = (await f.run({ path: "sent.txt" })).details as { id: string };
    const owner = earlier ?? (await f.ownerUpload());
    const repeated = await f.ownerUpload();
    expect(owner.existed).toBe(false);
    expect(repeated).toEqual({ file: owner.file, existed: true });
    expect(sent.id).not.toBe(owner.file.id);
    expect((await f.download(sent.id)).file.name).toBe("sent.txt");
    expect((await f.download(owner.file.id)).file.name).toBe("owner.txt");
  });
}

test("sanitizes unsafe characters in the downloadable filename", async () => {
  const f = setup();
  await f.write("report\nfinal.txt", "report");
  const result = await f.run({ path: "report\nfinal.txt" });
  expect(result.details).toMatchObject({ name: "report_final.txt" });
});

test("keeps sent bytes downloadable after the source workspace is deleted", async () => {
  const f = setup();
  const bytes = new Uint8Array([0, 255, 13, 10, 128]);
  await f.write("artifact.bin", bytes);
  const result = await f.run({ path: "artifact.bin", caption: "The artifact" });
  expect(result.details).toMatchObject({
    name: "artifact.bin",
    caption: "The artifact",
    size: bytes.length,
  });
  rmSync(f.workspace, { recursive: true });
  const downloaded = await f.download((result.details as { id: string }).id);
  expect(
    new Uint8Array(await new Response(downloaded.body).arrayBuffer()),
  ).toEqual(bytes);
  expect(downloaded.file.name).toBe("artifact.bin");
});

test("a sent file cannot be downloaded by a different bot or account", async () => {
  const f = setup();
  const other = setup();
  await f.write("private.txt", "private");
  const { details } = await f.run({ path: "private.txt" });
  const { id } = details as { id: string };
  for (const [library, ref] of [
    [f.library, other.owner],
    [other.library, f.owner],
  ] as const) {
    expect(
      await Effect.runPromise(Effect.flip(library.download(ref, id))),
    ).toMatchObject({ _tag: "NotFound" });
  }
});
