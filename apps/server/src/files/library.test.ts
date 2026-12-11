import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Store } from "../../test/support/store";
import { migrateFile, migrationsFolder } from "../shared/database";
import { Library } from "./library";
import { defaultAvatarDefinition } from "../contract/avatar";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "attachments-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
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
  const library = { kind: "bot" as const, agentId: bot.id };
  return { store, library, dir };
}

for (const mimeType of [
  "application/pdf",
  "text/plain",
  "application/octet-stream",
]) {
  test(`uploads ${mimeType} as original bytes`, async () => {
    const { store, library } = setup();
    const bytes = new Uint8Array([0, 255, 13, 10, 128]);
    const service = store.run(Library);
    const uploaded = await Effect.runPromise(
      service.upload(library, {
        name: "original.bin",
        mimeType,
        body: new Blob([bytes]).stream(),
      }),
    );
    const downloaded = await Effect.runPromise(
      service.download(library, uploaded.file.id),
    );
    expect(
      new Uint8Array(await new Response(downloaded.body).arrayBuffer()),
    ).toEqual(bytes);
    expect(downloaded.file).toEqual(uploaded.file);
  });
}

test("validation rejects another bot's file", async () => {
  const { store, library } = setup();
  const other = store.duplicateAgent(library.agentId, "Grace")!;
  const service = store.run(Library);
  const uploaded = await Effect.runPromise(
    service.upload(library, {
      name: "private.txt",
      mimeType: "text/plain",
      body: new Blob(["private"]).stream(),
    }),
  );
  await Effect.runPromise(service.validate(library, [uploaded.file.id]));
  const error = await Effect.runPromise(
    service
      .validate({ kind: "bot", agentId: other.id }, [uploaded.file.id])
      .pipe(Effect.flip),
  );
  expect(error._tag).toBe("InvalidInput");
});

test("migration preserves downloads for legacy library file IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "legacy-attachment-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "migrations");
  const source = migrationsFolder("store");
  for (const name of readdirSync(source)) {
    if (name < "20261211172953_workspace_attachments") {
      cpSync(join(source, name), join(folder, name), { recursive: true });
    }
  }
  await Effect.runPromise(migrateFile(join(dir, "store.sqlite"), folder));
  const agentId = crypto.randomUUID();
  const fileId = crypto.randomUUID();
  const original = "legacy attachment bytes";
  const hash = createHash("sha256").update(original).digest("hex");
  const createdAt = "2026-01-01T00:00:00.000Z";
  const db = new Database(join(dir, "store.sqlite"));
  try {
    db.run(
      `INSERT INTO agents (id, name, avatar, description, instructions, provider, model, tools, mcp_servers, created_at, updated_at) VALUES (?, 'Ada', ?, '', '', 'faux', 'chat', '[]', '[]', ?, ?)`,
      [
        agentId,
        JSON.stringify(defaultAvatarDefinition(agentId)),
        createdAt,
        createdAt,
      ],
    );
    db.run(
      `INSERT INTO library_files (id, agent_id, name, mime_type, size, hash, text, description, created_at) VALUES (?, ?, 'legacy.pdf', 'application/pdf', ?, ?, 'extracted', 'Legacy description', ?)`,
      [fileId, agentId, original.length, hash, createdAt],
    );
    db.run(
      `INSERT INTO deleted_library_files (id, agent_id, name) VALUES (?, ?, 'deleted.pdf')`,
      [crypto.randomUUID(), agentId],
    );
  } finally {
    db.close();
  }
  await Bun.write(join(dir, "files", hash), original);
  await Bun.write(
    join(dir, "files", `${hash}.pdf.txt`),
    "legacy extracted text",
  );
  const store = new Store(dir);
  cleanups.push(() => store.close());
  const service = store.run(Library);
  const downloaded = await Effect.runPromise(
    service.download({ kind: "bot", agentId }, fileId),
  );
  expect(await new Response(downloaded.body).text()).toBe(original);
  expect(downloaded.file).toEqual({
    id: fileId,
    name: "legacy.pdf",
    mimeType: "application/pdf",
    size: original.length,
    createdAt,
  });
});
