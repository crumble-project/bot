import { join } from "node:path";
import {
  initializeProfile,
  migrateProfile,
  migrateProfileAvatar,
  ProfileConflict,
  profileRevision,
  readProfile,
  readProfileFile,
  removeProfile,
  updateProfile,
} from "./profile-folder";
import type { ProfileFile } from "./profile-folder";
import { asc, eq, ne, or } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";
import { z } from "zod";
import { agentInput, modelRef } from "../contract/agents";
import type { Agent, AgentInput } from "../contract/agents";
import { ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { nowIso } from "../shared/time";
import { agents } from "./schema";
import {
  avatarDefinitionSchema,
  defaultAvatarDefinition,
} from "../contract/avatar";
import { STANDARD_TOOLS } from "../contract/tools";

export { ProfileConflict } from "./profile-folder";

export type AgentPatch = Partial<
  Omit<AgentInput, "id" | "createdAt" | "updatedAt">
>;

const isProfileConflict = Schema.is(ProfileConflict);

const preserveConflict = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error) =>
      isProfileConflict(error) ? Effect.fail(error) : Effect.die(error),
    ),
  );

const patchProfile = (
  root: string,
  agentId: string,
  patch: AgentPatch,
  expectedProfileRevision?: string,
) =>
  Effect.try(() =>
    updateProfile(root, agentId, patch, expectedProfileRevision),
  ).pipe(
    Effect.catch((error) =>
      isProfileConflict(error.cause)
        ? Effect.fail(error.cause)
        : Effect.die(error.cause),
    ),
  );

const columns = (input: AgentPatch & AgentInput) => ({
  provider: input.provider,
  model: input.model,
  webSearchProvider: input.webSearchProvider ?? null,
  enabled: input.enabled,
  tools: JSON.stringify(input.tools),
  mcpServers: JSON.stringify(input.mcpServers),
  inference: JSON.stringify(input.inference ?? {}),
  desktopModel: input.desktopModel ? JSON.stringify(input.desktopModel) : null,
});

export class AgentRepository extends Context.Service<
  AgentRepository,
  {
    readonly list: Effect.Effect<Array<Agent>>;
    readonly get: (agentId: string) => Effect.Effect<Agent | null>;
    readonly readProfileFile: (
      agentId: string,
      path: ProfileFile,
    ) => Effect.Effect<string>;
    readonly create: (
      input: AgentInput,
      agentId?: string,
    ) => Effect.Effect<Agent>;
    readonly update: {
      (agentId: string, patch: AgentPatch): Effect.Effect<Agent | null>;
      (
        agentId: string,
        patch: AgentPatch,
        expectedProfileRevision: string | undefined,
      ): Effect.Effect<Agent | null, ProfileConflict>;
    };
    readonly setMemory: {
      (agentId: string, memory: string): Effect.Effect<void>;
      (
        agentId: string,
        memory: string,
        expectedProfileRevision: string | undefined,
      ): Effect.Effect<void, ProfileConflict>;
    };
    readonly delete: (agentId: string) => Effect.Effect<boolean>;
  }
>()("crumble/bot-store/AgentRepository") {
  static layer(dataDir: string) {
    const root = join(dataDir, "profiles");
    return Layer.effect(
      AgentRepository,
      Effect.gen(function* () {
        const db = yield* ProductDatabase;

        const legacy = yield* db
          .select()
          .from(agents)
          .where(or(eq(agents.profileMigrated, false), ne(agents.avatar, "")))
          .pipe(Effect.orDie);
        const cleared = {
          name: "",
          description: "",
          instructions: "",
          memory: "",
          profileMigrated: true,
          avatar: "",
        };
        for (const row of legacy) {
          const avatar = avatarDefinitionSchema.parse(JSON.parse(row.avatar));
          if (row.profileMigrated) {
            migrateProfileAvatar(root, row.id, avatar);
          } else {
            migrateProfile(root, row.id, {
              name: row.name,
              description: row.description,
              instructions: row.instructions,
              memory: row.memory,
              avatar,
            });
          }
          yield* db
            .update(agents)
            .set(cleared)
            .where(eq(agents.id, row.id))
            .pipe(Effect.orDie);
        }

        const stringList = z.array(z.string());

        const agentOf = Effect.fnUntraced(function* (
          row: typeof agents.$inferSelect,
        ) {
          const tools: Array<string> = [
            ...new Set([
              ...STANDARD_TOOLS,
              ...stringList.parse(JSON.parse(row.tools)),
            ]),
          ];

          const others = yield* db
            .select({ id: agents.id })
            .from(agents)
            .where(ne(agents.id, row.id))
            .orderBy(asc(agents.createdAt));

          const profile = readProfile(root, row.id);
          const agent: Agent = {
            id: row.id,
            ...profile,
            profileRevision: profileRevision(profile),
            provider: row.provider,
            model: row.model,
            webSearchProvider: row.webSearchProvider,
            enabled: row.enabled,
            tools,
            mcpServers: stringList.parse(JSON.parse(row.mcpServers)),
            delegates: others.map((other) => other.id),
            inference: agentInput.shape.inference.parse(
              JSON.parse(row.inference),
            ),
            ...(row.desktopModel && {
              desktopModel: modelRef.parse(JSON.parse(row.desktopModel)),
            }),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          };

          return agent;
        });

        const list = Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(agents)
            .orderBy(asc(agents.createdAt));

          return yield* Effect.forEach(rows, agentOf);
        }).pipe(Effect.orDie, Effect.withSpan("AgentRepository.list"));

        const get = Effect.fn("AgentRepository.get")(function* (
          agentId: string,
        ) {
          const [row] = yield* db
            .select()
            .from(agents)
            .where(eq(agents.id, agentId));

          return row ? yield* agentOf(row) : null;
        }, Effect.orDie);

        const create = Effect.fn("AgentRepository.create")(function* (
          input: AgentInput,
          agentId: string = crypto.randomUUID(),
        ) {
          const at = yield* nowIso;

          yield* db.transaction(() =>
            Effect.gen(function* () {
              yield* db.insert(agents).values({
                ...cleared,
                id: agentId,
                ...columns(input),
                createdAt: at,
                updatedAt: at,
              });

              initializeProfile(root, agentId, {
                name: input.name,
                description: input.description,
                instructions: input.instructions,
                memory: input.memory ?? "",
                avatar: avatarDefinitionSchema.parse(
                  input.avatar ?? defaultAvatarDefinition(agentId),
                ),
              });
            }),
          );

          return required(yield* get(agentId), "The agent was not stored");
        }, Effect.orDie);

        const updateEffect = Effect.fn("AgentRepository.update")(function* (
          agentId: string,
          patch: AgentPatch,
          expectedProfileRevision?: string,
        ) {
          return yield* db.transaction(() =>
            Effect.gen(function* () {
              const old = yield* get(agentId);
              if (!old) {
                return null;
              }
              yield* patchProfile(
                root,
                agentId,
                patch,
                expectedProfileRevision,
              );
              yield* db
                .update(agents)
                .set({
                  ...columns({ ...old, ...patch }),
                  updatedAt: yield* nowIso,
                })
                .where(eq(agents.id, agentId));

              return yield* get(agentId);
            }),
          );
        }, preserveConflict);

        function update(
          agentId: string,
          patch: AgentPatch,
        ): Effect.Effect<Agent | null>;
        function update(
          agentId: string,
          patch: AgentPatch,
          expectedProfileRevision: string | undefined,
        ): Effect.Effect<Agent | null, ProfileConflict>;
        function update(
          agentId: string,
          patch: AgentPatch,
          expectedProfileRevision?: string,
        ): Effect.Effect<Agent | null, ProfileConflict> {
          return updateEffect(agentId, patch, expectedProfileRevision);
        }

        const setMemoryEffect = Effect.fn("AgentRepository.setMemory")(
          function* (
            agentId: string,
            memory: string,
            expectedProfileRevision?: string,
          ) {
            yield* db.transaction(() =>
              Effect.gen(function* () {
                const [row] = yield* db
                  .select({ id: agents.id })
                  .from(agents)
                  .where(eq(agents.id, agentId));
                if (!row) {
                  return;
                }
                yield* patchProfile(
                  root,
                  agentId,
                  { memory },
                  expectedProfileRevision,
                );
                yield* db
                  .update(agents)
                  .set({ updatedAt: yield* nowIso })
                  .where(eq(agents.id, agentId));
              }),
            );
          },
          preserveConflict,
        );

        function setMemory(
          agentId: string,
          memory: string,
        ): Effect.Effect<void>;
        function setMemory(
          agentId: string,
          memory: string,
          expectedProfileRevision: string | undefined,
        ): Effect.Effect<void, ProfileConflict>;
        function setMemory(
          agentId: string,
          memory: string,
          expectedProfileRevision?: string,
        ): Effect.Effect<void, ProfileConflict> {
          return setMemoryEffect(agentId, memory, expectedProfileRevision);
        }

        const remove = Effect.fn("AgentRepository.delete")(function* (
          agentId: string,
        ) {
          const deleted = yield* db
            .delete(agents)
            .where(eq(agents.id, agentId))
            .returning({ id: agents.id });

          if (deleted.length) {
            removeProfile(root, agentId);
          }
          return deleted.length > 0;
        }, Effect.orDie);

        return AgentRepository.of({
          list,
          get,
          readProfileFile: (id, path) =>
            Effect.sync(() => readProfileFile(root, id, path)),
          create,
          update,
          setMemory,
          delete: remove,
        });
      }),
    );
  }
}
