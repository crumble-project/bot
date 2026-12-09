import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentRepository } from "../bot-store/agent-repository";
import { readProfile, updateProfile } from "../bot-store/profile-folder";
import { ProductDatabase } from "../shared/product-database";
import { agentInput } from "../contract/agents";
import { conversationIdOf } from "../shared/entry-ids";
import { profileFileTools } from "./profile-file-tools";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "profile-file-tools-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const runtime = ManagedRuntime.make(
    AgentRepository.layer(directory).pipe(
      Layer.provideMerge(ProductDatabase.layer(directory)),
    ),
  );
  cleanups.push(() => runtime.dispose());
  const repo = await runtime.runPromise(AgentRepository);
  const other = await runtime.runPromise(
    repo.create(agentInput.parse({ name: "Other" }), "other"),
  );
  const agent = await runtime.runPromise(
    repo.create(agentInput.parse({ name: "Aster", tools: [] }), "self"),
  );
  let turn = agent;
  const tools = profileFileTools(
    agent,
    {
      currentAgent: (snapshot) => runtime.runSync(repo.get(snapshot.id)),
      readProfileFile: (id, path) =>
        runtime.runSync(repo.readProfileFile(id, path)),
      writeProfile: async (id, patch, expected) => {
        const result = await runtime.runPromise(
          repo.update(id, patch, expected).pipe(
            Effect.match({
              onSuccess: (value) => ({ value }),
              onFailure: (error) => ({ error }),
            }),
          ),
        );
        if ("error" in result) throw result.error;
        return result.value;
      },
    },
    () => turn,
  );
  const run = (name: string, input: unknown) => {
    const tool = tools.find((t) => t.name === name)!;
    return tool.execute(
      input as never,
      { conversationId: conversationIdOf(1) } as Parameters<
        typeof tool.execute
      >[1],
      BACKGROUND_CONTEXT,
    );
  };
  const root = join(directory, "profiles");
  return {
    agent,
    other,
    run,
    root,
    read: () => runtime.runSync(repo.get(agent.id))!,
    nextTurn: () => {
      turn = runtime.runSync(repo.get(agent.id))!;
    },
    disable: () =>
      runtime.runPromise(repo.update(agent.id, { enabled: false })),
    remove: () => runtime.runPromise(repo.delete(agent.id)),
  };
}

test("reads the on-disk files and persists successive edits across the whole profile", async () => {
  const f = await setup();
  for (const path of ["MEMORY.md", "SOUL.md", "avatar.json"]) {
    expect((await f.run("read_file", { path })).output).toEqual([
      {
        type: "text",
        text: readFileSync(join(f.root, f.agent.id, path), "utf8"),
      },
    ]);
  }
  await f.run("edit_file", {
    path: "SOUL.md",
    oldText: 'name: "Aster"',
    newText: 'name: "Nova"',
  });
  await f.run("write_file", { path: "MEMORY.md", content: "line 1\nline 2\n" });
  await f.run("edit_file", {
    path: "MEMORY.md",
    oldText: "line 2",
    newText: "$&",
  });
  await f.run("write_file", {
    path: "avatar.json",
    content: JSON.stringify({ ...f.agent.avatar, material: "flat" }),
  });
  const avatar = { ...f.agent.avatar, material: undefined, eyeColor: "#abc" };
  await f.run("write_file", {
    path: "avatar.json",
    content: JSON.stringify(avatar),
  });
  expect(f.read().avatar.material).toBeUndefined();
  expect(f.read()).toMatchObject({
    name: "Nova",
    memory: "line 1\n$&\n",
    avatar: JSON.parse(JSON.stringify(avatar)),
  });
  expect(readProfile(f.root, f.other.id)).toMatchObject({
    name: f.other.name,
    memory: f.other.memory,
    avatar: f.other.avatar,
  });
});

test("refuses invalid content, ambiguous edits, and non-profile paths without changing any file", async () => {
  const f = await setup();
  for (const [path, content] of [
    ["SOUL.md", "broken"],
    ["MEMORY.md", "m".repeat(1_000_000)],
    ["avatar.json", "{"],
    ["avatar.json", JSON.stringify({ ...f.agent.avatar, color: "red" })],
  ]) {
    await expect(f.run("write_file", { path, content })).rejects.toThrow();
  }
  for (const path of [
    "../other/SOUL.md",
    "/etc/passwd",
    "nested/MEMORY.md",
    "avatar.json.bak",
  ]) {
    await expect(f.run("read_file", { path })).rejects.toThrow();
    await expect(
      f.run("edit_file", { path, oldText: "x", newText: "y" }),
    ).rejects.toThrow();
    await expect(f.run("write_file", { path, content: "x" })).rejects.toThrow();
  }
  for (const oldText of ["---", "not present", ""])
    await expect(
      f.run("edit_file", { path: "SOUL.md", oldText, newText: "x" }),
    ).rejects.toThrow();
  expect(f.read()).toEqual(f.agent);
});

for (const afterSave of [false, true])
  test(`reads do not discard a conflict (after own save: ${afterSave})`, async () => {
    const f = await setup();
    if (afterSave)
      await f.run("write_file", { path: "MEMORY.md", content: "first" });
    updateProfile(f.root, f.agent.id, { instructions: "Owner update" });
    const before = f.read();
    await f.run("read_file", { path: "MEMORY.md" });
    await expect(
      f.run("write_file", { path: "MEMORY.md", content: "draft" }),
    ).rejects.toThrow("profile changed");
    expect(f.read()).toEqual(before);
    f.nextTurn();
    await f.run("write_file", { path: "MEMORY.md", content: "reconciled" });
    expect(f.read()).toMatchObject({
      memory: "reconciled",
      instructions: "Owner update",
    });
  });

test("revokes all file access when the bot is disabled or removed", async () => {
  const f = await setup();
  for (const revoke of [f.disable, f.remove]) {
    await revoke();
    for (const tool of ["read_file", "write_file", "edit_file"])
      await expect(
        f.run(tool, {
          path: "MEMORY.md",
          content: "x",
          oldText: "a",
          newText: "b",
        }),
      ).rejects.toThrow("unavailable");
  }
});
