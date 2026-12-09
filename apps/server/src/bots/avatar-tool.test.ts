import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { examples, materialIds } from "open-bot-avatar";
import { AgentRepository } from "../bot-store/agent-repository";
import { readProfile, updateProfile } from "../bot-store/profile-folder";
import { encodeFolder } from "../bot-store/portable-folder";
import { ProductDatabase } from "../shared/product-database";
import { agentInput } from "../contract/agents";
import { conversationIdOf } from "../shared/entry-ids";
import { avatarExtension } from "./avatar-tool";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), "avatar-tool-"));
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
  const { tool } = avatarExtension(
    agent,
    {
      writeAvatar: async (id, avatar, expected) => {
        const result = await runtime.runPromise(
          repo.update(id, { avatar }, expected).pipe(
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
    (snapshot) => runtime.runSync(repo.get(snapshot.id)),
    () => turn,
  );
  type Api = Parameters<typeof tool.execute>[1];
  const run = (input: unknown) =>
    tool.execute(
      input as Parameters<typeof tool.execute>[0],
      {
        conversationId: conversationIdOf(1),
      } as Api,
      BACKGROUND_CONTEXT,
    );
  const root = join(directory, "profiles");
  return {
    agent,
    other,
    run,
    tool,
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

test("reads only its own persisted avatar without a capability grant", async () => {
  const f = await setup();
  const result = await f.run({ action: "read" });
  expect(result.output).toEqual([
    { type: "text", text: JSON.stringify({ avatar: f.agent.avatar }) },
  ]);
});

test("persists successive partial edits to its own avatar.json and profile download", async () => {
  const f = await setup();
  for (const material of materialIds) {
    await f.run({ action: "update", avatar: { material } });
    expect(f.read().avatar.material).toBe(material);
  }
  await f.run({
    action: "update",
    avatar: { color: "#123456", eyeColor: "#abc" },
  });
  const expected = {
    ...f.agent.avatar,
    material: materialIds.at(-1),
    color: "#123456",
    eyeColor: "#abc",
  };
  const profile = readProfile(f.root, f.agent.id);
  expect(profile.avatar).toEqual(expected);
  expect(
    JSON.parse(readFileSync(join(f.root, f.agent.id, "avatar.json"), "utf8")),
  ).toEqual(expected);
  expect(
    encodeFolder(profile, []).find((file) => file.path === "avatar.json")
      ?.content,
  ).toBe(JSON.stringify(expected) + "\n");
  expect(readProfile(f.root, f.other.id).avatar).toEqual(f.other.avatar);
  expect(profile.instructions).toBe(f.agent.instructions);
  expect(profile.memory).toBe(f.agent.memory);
  expect(f.read().profileRevision).not.toBe(f.agent.profileRevision);
});

test("accepts validated replacement geometry", async () => {
  const f = await setup();
  const definition = examples.find(
    (example) => example.body.path !== f.agent.avatar.definition.body.path,
  )!;
  await f.run({ action: "update", avatar: { definition } });
  expect(f.read().avatar.definition).toEqual(definition);
});

for (const avatar of [
  { color: "red" },
  { eyeColor: "url(https://example.com)" },
  { material: "unsupported" },
  {
    definition: {
      version: 1,
      id: "bad",
      name: "Bad",
      body: { path: "M 0 0 L 1 1" },
      eyes: { x: 50, y: 50, spacing: 10, scale: 1 },
    },
  },
  { instructions: "Overwritten" },
]) {
  test(`rejects invalid avatar input ${JSON.stringify(avatar)}`, async () => {
    const f = await setup();
    await expect(f.run({ action: "update", avatar })).rejects.toThrow();
    expect(f.read()).toEqual(f.agent);
  });
}

test("does not overwrite a profile changed before the first avatar edit", async () => {
  const f = await setup();
  updateProfile(f.root, f.agent.id, { memory: "New owner memory" });
  const before = f.read();
  await expect(
    f.run({ action: "update", avatar: { color: "#123" } }),
  ).rejects.toThrow("profile changed");
  expect(f.read()).toEqual(before);
});

test("rejects target IDs instead of editing another bot", async () => {
  const f = await setup();
  await expect(
    f.run({ action: "update", agentId: f.other.id, avatar: { color: "#123" } }),
  ).rejects.toThrow();
  expect(readProfile(f.root, f.other.id).avatar).toEqual(f.other.avatar);
  expect(f.read()).toEqual(f.agent);
});

for (const patch of [
  { memory: "Owner memory" },
  { instructions: "Owner instructions" },
  { avatar: { color: "#456" } },
]) {
  test(`does not overwrite a concurrent profile edit to ${Object.keys(patch)[0]}`, async () => {
    const f = await setup();
    await f.run({ action: "update", avatar: { color: "#123" } });
    updateProfile(
      f.root,
      f.agent.id,
      patch.avatar
        ? { avatar: { ...f.read().avatar, ...patch.avatar } }
        : patch,
    );
    const before = f.read();
    await f.run({ action: "read" });
    await expect(
      f.run({ action: "update", avatar: { eyeColor: "#abc" } }),
    ).rejects.toThrow("profile changed");
    expect(f.read()).toEqual(before);
    f.nextTurn();
    await f.run({ action: "update", avatar: { eyeColor: "#abc" } });
    expect(f.read().avatar).toEqual({ ...before.avatar, eyeColor: "#abc" });
  });
}

for (const action of ["read", "update"]) {
  test(`rejects ${action} after the bot is disabled`, async () => {
    const f = await setup();
    await f.disable();
    await expect(
      f.run(
        action === "read" ? { action } : { action, avatar: { color: "#123" } },
      ),
    ).rejects.toThrow("disabled");
    expect(f.read().avatar).toEqual(f.agent.avatar);
  });
}

test("rejects edits after the bot is deleted", async () => {
  const f = await setup();
  await f.remove();
  await expect(
    f.run({ action: "update", avatar: { color: "#123" } }),
  ).rejects.toThrow("disabled");
});
