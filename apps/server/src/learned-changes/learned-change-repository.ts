import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import type { ChangeBy } from "../shared/domain";
import { skillInput } from "../contract/skills";
import type { LearnedChange, Skill } from "../contract/skills";
import { ProductDatabase } from "../shared/product-database";
import { nowIso } from "../shared/time";
import { learnedChanges } from "./schema";

const changeSourceSchema = z.object({
  executionId: z.exactOptional(z.string().nullable()),
  conversationId: z.exactOptional(z.string().nullable()),
});

const skillSchema = skillInput.extend({
  id: z.string(),
  agentId: z.string().nullable(),
  createdBy: z.enum(["owner", "bot"]),
  sourceExecutionId: z.string().nullable(),
  useCount: z.number(),
  lastUsedAt: z.string().nullable(),
  pinned: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const isSkillSnapshot = (snapshot: Skill | null): snapshot is Skill =>
  snapshot !== null && skillSchema.safeParse(snapshot).success;

const changeOf = (row: typeof learnedChanges.$inferSelect): LearnedChange => ({
  id: row.id,
  agentId: row.agentId ?? null,
  actor: row.actor,
  target: row.target,
  targetId: row.targetId,
  action: row.action,
  before: row.beforeState
    ? skillSchema.parse(JSON.parse(row.beforeState))
    : null,
  after: row.afterState ? skillSchema.parse(JSON.parse(row.afterState)) : null,
  source: row.source ? changeSourceSchema.parse(JSON.parse(row.source)) : null,
  revertsId: row.revertsId ?? null,
  createdAt: row.createdAt,
});

export class LearnedChangeRepository extends Context.Service<
  LearnedChangeRepository,
  {
    readonly record: (
      by: ChangeBy | null,
      target: LearnedChange["target"],
      agentId: string | null,
      targetId: string,
      before: Skill | null,
      after: Skill | null,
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
>()("crumble/learned-changes/LearnedChangeRepository") {
  static readonly layer = Layer.effect(
    LearnedChangeRepository,
    Effect.gen(function* () {
      const db = yield* ProductDatabase;

      const get = Effect.fn("LearnedChangeRepository.get")(function* (
        changeId: string,
      ) {
        const [row] = yield* db
          .select()
          .from(learnedChanges)
          .where(eq(learnedChanges.id, changeId));

        return row ? changeOf(row) : null;
      }, Effect.orDie);

      const record = Effect.fn("LearnedChangeRepository.record")(function* (
        by: ChangeBy | null,
        target: LearnedChange["target"],
        agentId: string | null,
        targetId: string,
        before: Skill | null,
        after: Skill | null,
        revertsId: string | null = null,
      ) {
        if (!by) {
          return null;
        }
        const changeId = crypto.randomUUID();

        const actionOf = (): LearnedChange["action"] => {
          if (revertsId) {
            return "revert";
          }

          if (before === null) {
            return "create";
          }

          return after === null ? "delete" : "update";
        };

        const action = actionOf();

        return yield* db
          .insert(learnedChanges)
          .values({
            id: changeId,
            agentId,
            actor: by.actor,
            target,
            targetId,
            action,
            beforeState: before ? JSON.stringify(before) : null,
            afterState: after ? JSON.stringify(after) : null,
            source: by.source ? JSON.stringify(by.source) : null,
            revertsId,
            createdAt: yield* nowIso,
          })
          .pipe(
            Effect.as<string | null>(changeId),
            Effect.catchCause((cause) =>
              Effect.logError(
                "Recording a learned change failed",
                target,
                targetId,
                cause,
              ).pipe(Effect.as(null)),
            ),
          );
      });

      const list = Effect.fn("LearnedChangeRepository.list")(function* (
        agentId: string | null | undefined,
        options: {
          limit?: number | undefined;
          before?: string | undefined;
        } = {},
      ) {
        const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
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
          .limit(limit);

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

      return LearnedChangeRepository.of({
        record,
        list,
        get,
        listOfExecution,
      });
    }),
  );
}
