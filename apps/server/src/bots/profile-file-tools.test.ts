import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentRepository } from "../bot-store/agent-repository";
import {
  ChangeReverter,
  LearnedChangeRepository,
  learnedProfileWriter,
} from "../bot-store/learned-changes";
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
    ChangeReverter.layer.pipe(
      Layer.provideMerge(
        Layer.merge(
          AgentRepository.layer(directory),
          LearnedChangeRepository.layer,
        ),
      ),
      Layer.provideMerge(ProductDatabase.layer(directory)),
    ),
  );
  cleanups.push(() => runtime.dispose());
  const repo = await runtime.runPromise(AgentRepository);
  const changes = await runtime.runPromise(LearnedChangeRepository);
  const reverter = await runtime.runPromise(ChangeReverter);
  const writeProfile = learnedProfileWriter(repo, changes);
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
      writeProfile: async (id, patch, expected, by) => {
        const result = await runtime.runPromise(
          writeProfile(id, patch, expected, by).pipe(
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
    changes: () => runtime.runSync(changes.list(agent.id)),
    revert: (id: string) =>
      runtime.runPromise(reverter.revert(id, { actor: "owner" })),
    nextTurn: () => {
      turn = runtime.runSync(repo.get(agent.id))!;
    },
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
  expect(f.changes()).toEqual([]);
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
    expect(f.changes()).toHaveLength(afterSave ? 1 : 0);
    f.nextTurn();
    await f.run("write_file", { path: "MEMORY.md", content: "reconciled" });
    expect(f.read()).toMatchObject({
      memory: "reconciled",
      instructions: "Owner update",
    });
  });

test("records real memory tool writes with their source and restores them through reverts", async () => {
  const f = await setup();
  await f.run("write_file", { path: "MEMORY.md", content: "Earlier" });
  await f.run("edit_file", {
    path: "MEMORY.md",
    oldText: "Earlier",
    newText: "Learned",
  });
  const [edit, write] = f.changes();
  expect(f.changes()).toHaveLength(2);
  expect(write).toMatchObject({
    actor: "bot",
    target: "memory",
    targetId: f.agent.id,
    before: "",
    after: "Earlier",
    source: { conversationId: `${f.agent.id}:1` },
  });
  expect(edit).toMatchObject({
    actor: "bot",
    before: "Earlier",
    after: "Learned",
    source: { conversationId: `${f.agent.id}:1` },
  });
  const reverted = await f.revert(edit!.id);
  expect(f.read().memory).toBe("Earlier");
  expect(readFileSync(join(f.root, f.agent.id, "MEMORY.md"), "utf8")).toBe(
    "Earlier",
  );
  expect(f.changes()).toHaveLength(3);
  expect(reverted).toMatchObject({
    actor: "owner",
    action: "revert",
    revertsId: edit!.id,
    before: "Learned",
    after: "Earlier",
  });
  await f.revert(reverted!.id);
  expect(f.read().memory).toBe("Learned");
  expect(f.changes()).toHaveLength(4);
});

test("does not record unchanged memory or other profile files", async () => {
  const f = await setup();
  await f.run("write_file", { path: "MEMORY.md", content: "" });
  await f.run("edit_file", {
    path: "SOUL.md",
    oldText: "Aster",
    newText: "Nova",
  });
  await f.run("write_file", {
    path: "avatar.json",
    content: JSON.stringify({ ...f.agent.avatar, material: "flat" }),
  });
  expect(f.changes()).toEqual([]);
});

test("revokes all file access when the bot is removed", async () => {
  const f = await setup();
  await f.remove();
  for (const tool of ["read_file", "write_file", "edit_file"])
    await expect(
      f.run(tool, {
        path: "MEMORY.md",
        content: "x",
        oldText: "a",
        newText: "b",
      }),
    ).rejects.toThrow("unavailable");
});
