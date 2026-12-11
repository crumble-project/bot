import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import type { LearnedChange } from "../contract/learned-changes";
import type { ChangeBy } from "../shared/domain";
import { ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { nowIso } from "../shared/time";
import { AgentRepository } from "./agent-repository";
import type { AgentPatch } from "./agent-repository";
import { learnedChanges } from "./schema.learned-changes";

const sourceSchema = z.object({
  executionId: z.exactOptional(z.string().nullable()),
  conversationId: z.exactOptional(z.string().nullable()),
});

const memorySnapshot = z.union([
  z.string(),
  z.object({ content: z.string() }).transform((snapshot) => snapshot.content),
]);

const changeOf = (row: typeof learnedChanges.$inferSelect): LearnedChange => ({
  id: row.id,
  agentId: row.agentId,
  actor: row.actor,
  target: row.target,
  targetId: row.targetId,
  action: row.action,
  before:
    row.beforeState === null
      ? null
      : memorySnapshot.parse(JSON.parse(row.beforeState)),
  after:
    row.afterState === null
      ? null
      : memorySnapshot.parse(JSON.parse(row.afterState)),
  source:
    row.source === null ? null : sourceSchema.parse(JSON.parse(row.source)),
  revertsId: row.revertsId,
  createdAt: row.createdAt,
});

export class LearnedChangeRepository extends Context.Service<
  LearnedChangeRepository,
  {
    readonly record: (
      by: ChangeBy | null,
      agentId: string,
      before: string | null,
      after: string | null,
      revertsId?: string | null,
    ) => Effect.Effect<string | null>;
    readonly list: (
      agentId: string | null | undefined,
      options?: { limit?: number | undefined; before?: string | undefined },
    ) => Effect.Effect<Array<LearnedChange>>;
    readonly get: (changeId: string) => Effect.Effect<LearnedChange | null>;
    readonly listOfExecution: (
      executionId: string,
      actor: LearnedChange["actor"],
    ) => Effect.Effect<Array<LearnedChange>>;
  }
>()("crumble/bot-store/LearnedChangeRepository") {
  static readonly layer = Layer.effect(
    LearnedChangeRepository,
    Effect.gen(function* () {
      const db = yield* ProductDatabase;
      const get = Effect.fn("LearnedChangeRepository.get")(function* (
        id: string,
      ) {
        const [row] = yield* db
          .select()
          .from(learnedChanges)
          .where(eq(learnedChanges.id, id));
        return row ? changeOf(row) : null;
      }, Effect.orDie);
      const record = Effect.fn("LearnedChangeRepository.record")(function* (
        by: ChangeBy | null,
        agentId: string,
        before: string | null,
        after: string | null,
        revertsId: string | null = null,
      ) {
        if (!by) {
          return null;
        }
        const id = crypto.randomUUID();
        yield* db.insert(learnedChanges).values({
          id,
          agentId,
          actor: by.actor,
          target: "memory",
          targetId: agentId,
          action: revertsId
            ? "revert"
            : before === null
              ? "create"
              : after === null
                ? "delete"
                : "update",
          beforeState: before === null ? null : JSON.stringify(before),
          afterState: after === null ? null : JSON.stringify(after),
          source: by.source ? JSON.stringify(by.source) : null,
          revertsId,
          createdAt: yield* nowIso,
        });
        return id;
      }, Effect.orDie);
      const list = Effect.fn("LearnedChangeRepository.list")(function* (
        agentId: string | null | undefined,
        options: {
          limit?: number | undefined;
          before?: string | undefined;
        } = {},
      ) {
        const cursor = options.before ? yield* get(options.before) : null;
        const clauses: Array<SQL> = [];
        if (agentId === null) {
          clauses.push(isNull(learnedChanges.agentId));
        } else if (agentId !== undefined) {
          clauses.push(eq(learnedChanges.agentId, agentId));
        }
        if (cursor) {
          const clause = or(
            lt(learnedChanges.createdAt, cursor.createdAt),
            and(
              eq(learnedChanges.createdAt, cursor.createdAt),
              sql`rowid < (SELECT rowid FROM learned_changes WHERE id = ${cursor.id})`,
            ),
          );
          if (clause) {
            clauses.push(clause);
          }
        }
        const rows = yield* db
          .select()
          .from(learnedChanges)
          .where(and(...clauses))
          .orderBy(desc(learnedChanges.createdAt), sql`rowid DESC`)
          .limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
        return rows.map(changeOf);
      }, Effect.orDie);
      const listOfExecution = Effect.fn(
        "LearnedChangeRepository.listOfExecution",
      )(function* (executionId: string, actor: LearnedChange["actor"]) {
        const rows = yield* db
          .select()
          .from(learnedChanges)
          .where(
            and(
              eq(learnedChanges.actor, actor),
              sql`json_extract(${learnedChanges.source}, '$.executionId') = ${executionId}`,
            ),
          )
          .orderBy(asc(learnedChanges.createdAt), sql`rowid`);
        return rows.map(changeOf);
      }, Effect.orDie);
      return LearnedChangeRepository.of({ record, get, list, listOfExecution });
    }),
  );
}

export const learnedProfileWriter = (
  agents: AgentRepository["Service"],
  changes: LearnedChangeRepository["Service"],
) =>
  Effect.fn("writeLearnedProfile")(function* (
    id: string,
    patch: AgentPatch,
    revision: string,
    by: ChangeBy,
  ) {
    const before = yield* agents.get(id);
    const saved = yield* agents.update(id, patch, revision);
    if (before && saved && before.memory !== saved.memory) {
      yield* changes.record(by, id, before.memory, saved.memory);
    }
    return saved;
  });

export class ChangeReverter extends Context.Service<
  ChangeReverter,
  {
    readonly revert: (
      id: string,
      by: ChangeBy,
    ) => Effect.Effect<LearnedChange | null>;
  }
>()("crumble/bot-store/ChangeReverter") {
  static readonly layer = Layer.effect(
    ChangeReverter,
    Effect.gen(function* () {
      const changes = yield* LearnedChangeRepository;
      const agents = yield* AgentRepository;
      const revert = Effect.fn("ChangeReverter.revert")(function* (
        id: string,
        by: ChangeBy,
      ) {
        const change = yield* changes.get(id);
        if (!change) {
          return null;
        }
        const agent = yield* agents.get(change.agentId ?? change.targetId);
        if (!agent) {
          return null;
        }
        yield* agents.setMemory(agent.id, change.before ?? "");
        const revertId = yield* changes.record(
          by,
          agent.id,
          agent.memory,
          change.before,
          change.id,
        );
        return yield* changes.get(
          required(revertId, "The revert was not recorded"),
        );
      });
      return ChangeReverter.of({ revert });
    }),
  );
}
