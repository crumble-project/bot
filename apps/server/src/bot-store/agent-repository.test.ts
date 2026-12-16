import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import { agentInput } from "../contract/agents";
import { ProductDatabase } from "../shared/product-database";
import { AgentRepository, ProfileConflict } from "./agent-repository";
import { profileRevision, readProfile } from "./profile-folder";
import { agents } from "./schema";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agent-repository-"));
  const database = ProductDatabase.layer(dir);
  const runtime = ManagedRuntime.make(
    AgentRepository.layer(dir).pipe(Layer.provideMerge(database)),
  );
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => runtime.dispose());
  const repo = await runtime.runPromise(AgentRepository);
  const agent = await runtime.runPromise(
    repo.create(
      agentInput.parse({
        name: "Aster",
        instructions: "Original instructions",
        memory: "Original memory",
      }),
      "bot",
    ),
  );
  const root = join(dir, "profiles");
  const memoryPath = join(root, agent.id, "MEMORY.md");
  return { runtime, repo, agent, root, memoryPath };
}

test("avatar edits invalidate stale profile revisions and preserve material in partial avatar patches", async () => {
  const { runtime, repo, agent, root } = await setup();
  const avatarPath = join(root, agent.id, "avatar.json");
  const avatar = {
    ...agent.avatar,
    color: "#123456",
    material: "fluffy" as const,
  };
  writeFileSync(avatarPath, JSON.stringify(avatar));
  const current = await runtime.runPromise(repo.get(agent.id));
  expect(current?.avatar).toEqual(avatar);
  expect(current?.profileRevision).not.toBe(agent.profileRevision);
  const error = await runtime.runPromise(
    repo
      .update(agent.id, { name: "Rejected" }, agent.profileRevision)
      .pipe(Effect.flip),
  );
  expect(error).toBeInstanceOf(ProfileConflict);
  const updated = await runtime.runPromise(
    repo.update(
      agent.id,
      { avatar: { ...agent.avatar, color: "#abcdef" } },
      current?.profileRevision,
    ),
  );
  expect(updated?.avatar).toEqual({ ...avatar, color: "#abcdef" });
  expect(JSON.parse(readFileSync(avatarPath, "utf8"))).toEqual(updated?.avatar);
});

test("hydrated bots expose revisions from the authoritative parsed profile", async () => {
  const { runtime, repo, agent, root, memoryPath } = await setup();
  expect(agent.profileRevision).toBe(
    profileRevision(readProfile(root, agent.id)),
  );
  writeFileSync(memoryPath, "External memory");
  const fetched = await runtime.runPromise(repo.get(agent.id));
  const listed = await runtime.runPromise(repo.list);
  expect(fetched?.profileRevision).not.toBe(agent.profileRevision);
  expect(listed[0]?.profileRevision).toBe(fetched?.profileRevision);
});

test("stale profile edits fail without overwriting files or host settings", async () => {
  const { runtime, repo, agent, root, memoryPath } = await setup();
  writeFileSync(memoryPath, "External memory");
  const soulPath = join(root, agent.id, "SOUL.md");
  const soul = readFileSync(soulPath, "utf8");
  const patch = {
    name: "Draft name",
    memory: "Draft memory",
    model: "draft-model",
  };
  const error = await runtime.runPromise(
    repo.update(agent.id, patch, agent.profileRevision).pipe(Effect.flip),
  );
  expect(error).toBeInstanceOf(ProfileConflict);
  expect(error).toMatchObject({
    _tag: "ProfileConflict",
    agentId: agent.id,
    expectedProfileRevision: agent.profileRevision,
    actualProfileRevision: profileRevision(readProfile(root, agent.id)),
  });
  expect(readFileSync(soulPath, "utf8")).toBe(soul);
  expect(readFileSync(memoryPath, "utf8")).toBe("External memory");
  const current = await runtime.runPromise(repo.get(agent.id));
  expect(current?.model).toBe(agent.model);
  expect(current?.updatedAt).toBe(agent.updatedAt);
  expect(patch).toEqual({
    name: "Draft name",
    memory: "Draft memory",
    model: "draft-model",
  });
  const retried = await runtime.runPromise(
    repo.update(agent.id, patch, current?.profileRevision),
  );
  expect(retried).toMatchObject(patch);
});

test("host-only edits still reject stale profile revisions", async () => {
  const { runtime, repo, agent, memoryPath } = await setup();
  writeFileSync(memoryPath, "External memory");
  const error = await runtime.runPromise(
    repo
      .update(agent.id, { model: "other-model" }, agent.profileRevision)
      .pipe(Effect.flip),
  );
  expect(error).toBeInstanceOf(ProfileConflict);
  expect((await runtime.runPromise(repo.get(agent.id)))?.model).toBe(
    agent.model,
  );
});

test("memory CAS uses the whole profile revision without modifying rejected content", async () => {
  const { runtime, repo, agent, memoryPath } = await setup();
  const renamed = await runtime.runPromise(
    repo.update(agent.id, { name: "Renamed" }),
  );
  const error = await runtime.runPromise(
    repo
      .setMemory(agent.id, "Rejected memory", agent.profileRevision)
      .pipe(Effect.flip),
  );
  expect(error).toBeInstanceOf(ProfileConflict);
  expect(readFileSync(memoryPath, "utf8")).toBe(agent.memory);
  expect((await runtime.runPromise(repo.get(agent.id)))?.updatedAt).toBe(
    renamed?.updatedAt,
  );
  await runtime.runPromise(
    repo.setMemory(agent.id, "Accepted memory", renamed?.profileRevision),
  );
  expect(readFileSync(memoryPath, "utf8")).toBe("Accepted memory");
});

test("only one concurrent edit can use the same profile revision", async () => {
  const { runtime, repo, agent } = await setup();
  const outcomes = await runtime.runPromise(
    Effect.all(
      [
        repo
          .update(agent.id, { name: "First draft" }, agent.profileRevision)
          .pipe(Effect.result),
        repo
          .update(agent.id, { name: "Second draft" }, agent.profileRevision)
          .pipe(Effect.result),
      ],
      { concurrency: "unbounded" },
    ),
  );
  expect(outcomes.filter((outcome) => outcome._tag === "Success")).toHaveLength(
    1,
  );
  expect(outcomes.filter((outcome) => outcome._tag === "Failure")).toHaveLength(
    1,
  );
  const success = outcomes.find((outcome) => outcome._tag === "Success");
  expect(success?.success).toEqual(
    await runtime.runPromise(repo.get(agent.id)),
  );
});

test("internal updates without preconditions continue to merge current files", async () => {
  const { runtime, repo, agent, memoryPath } = await setup();
  writeFileSync(memoryPath, "External memory");
  const updated = await runtime.runPromise(
    repo.update(agent.id, { name: "Renamed" }),
  );
  expect(updated).toMatchObject({ name: "Renamed", memory: "External memory" });
  await runtime.runPromise(repo.setMemory(agent.id, "Internal memory"));
  expect(readFileSync(memoryPath, "utf8")).toBe("Internal memory");
});

test("updates keep a stored desktop model without exposing it", async () => {
  const { runtime, repo, agent } = await setup();
  const stored = JSON.stringify({ provider: "soma", model: "desktop-model" });
  const desktopModel = () =>
    runtime.runPromise(
      ProductDatabase.use((db) =>
        db
          .select({ desktopModel: agents.desktopModel })
          .from(agents)
          .where(eq(agents.id, agent.id)),
      ),
    );
  await runtime.runPromise(
    ProductDatabase.use((db) =>
      db
        .update(agents)
        .set({ desktopModel: stored })
        .where(eq(agents.id, agent.id)),
    ),
  );

  const updated = await runtime.runPromise(
    repo.update(agent.id, { name: "Renamed", model: "other-model" }),
  );

  expect(updated).not.toHaveProperty("desktopModel");
  expect(await desktopModel()).toEqual([{ desktopModel: stored }]);
});
