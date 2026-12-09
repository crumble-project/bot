import { join } from "node:path";
import {
  initializeProfile,
  readProfile,
  removeProfile,
  updateProfile,
} from "./profile-folder";
import { asc, eq, ne } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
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

export type AgentPatch = Partial<
  Omit<AgentInput, "id" | "createdAt" | "updatedAt">
>;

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
    readonly create: (
      input: AgentInput,
      agentId?: string,
    ) => Effect.Effect<Agent>;
    readonly update: (
      agentId: string,
      patch: AgentPatch,
    ) => Effect.Effect<Agent | null>;
    readonly setMemory: (
      agentId: string,
      memory: string,
    ) => Effect.Effect<void>;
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
          .where(eq(agents.profileMigrated, false))
          .pipe(Effect.orDie);
        const cleared = {
          name: "",
          description: "",
          instructions: "",
          memory: "",
          profileMigrated: true,
        };
        for (const row of legacy) {
          initializeProfile(root, row.id, {
            name: row.name,
            description: row.description,
            instructions: row.instructions,
            memory: row.memory,
          });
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

          const agent: Agent = {
            id: row.id,
            ...readProfile(root, row.id),
            avatar: avatarDefinitionSchema.parse(JSON.parse(row.avatar)),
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
                avatar: JSON.stringify(
                  avatarDefinitionSchema.parse(
                    input.avatar ?? defaultAvatarDefinition(agentId),
                  ),
                ),
                createdAt: at,
                updatedAt: at,
              });

              initializeProfile(root, agentId, {
                name: input.name,
                description: input.description,
                instructions: input.instructions,
                memory: input.memory ?? "",
              });
            }),
          );

          return required(yield* get(agentId), "The agent was not stored");
        }, Effect.orDie);

        const update = Effect.fn("AgentRepository.update")(function* (
          agentId: string,
          patch: AgentPatch,
        ) {
          return yield* db.transaction(() =>
            Effect.gen(function* () {
              const old = yield* get(agentId);
              if (!old) {
                return null;
              }
              yield* db
                .update(agents)
                .set({
                  ...columns({ ...old, ...patch }),
                  avatar: JSON.stringify(
                    avatarDefinitionSchema.parse({
                      material: old.avatar.material,
                      ...(patch.avatar ?? old.avatar),
                    }),
                  ),
                  updatedAt: yield* nowIso,
                })
                .where(eq(agents.id, agentId));

              if (
                patch.name !== undefined ||
                patch.description !== undefined ||
                patch.instructions !== undefined ||
                patch.memory !== undefined
              ) {
                updateProfile(root, agentId, patch);
              }
              return yield* get(agentId);
            }),
          );
        }, Effect.orDie);

        const setMemory = Effect.fn("AgentRepository.setMemory")(function* (
          agentId: string,
          memory: string,
        ) {
          yield* db.transaction(() =>
            Effect.gen(function* () {
              const changed = yield* db
                .update(agents)
                .set({ updatedAt: yield* nowIso })
                .where(eq(agents.id, agentId))
                .returning({ id: agents.id });
              if (changed.length) {
                updateProfile(root, agentId, { memory });
              }
            }),
          );
        }, Effect.orDie);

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
          create,
          update,
          setMemory,
          delete: remove,
        });
      }),
    );
  }
}
