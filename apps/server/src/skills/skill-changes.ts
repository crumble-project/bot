import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import { ExecutionRepository } from "../bot-store/execution-repository";
import { skillInput } from "../contract/skills";
import type { LearnedChange, Skill } from "../contract/skills";
import type { ChangeBy, ChangeSource } from "../shared/domain";
import { ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { nowIso } from "../shared/time";
import { learnedChanges } from "./schema";
import { SkillRepository } from "./skill-repository";

export type ChangeContext = {
  submissionIds: Array<string>;
};

export const changeByOf = Effect.fnUntraced(function* (
  agentId: string,
  context: ChangeContext,
) {
  const executions = yield* ExecutionRepository;
  const found = yield* Effect.forEach(context.submissionIds, (id) =>
    executions.findBySubmission(agentId, id),
  );
  const execution = found.findLast((each) => each !== null) ?? null;

  return {
    actor: "bot",
    source: {
      executionId: execution?.id ?? null,
      conversationId: execution?.conversationId ?? null,
    } satisfies ChangeSource,
  } satisfies ChangeBy;
});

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
      agentId: string | null,
      skillId: string,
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
>()("crumble/skills/LearnedChangeRepository") {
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
        agentId: string | null,
        skillId: string,
        before: Skill | null,
        after: Skill | null,
        revertsId: string | null = null,
      ) {
        if (!by) {
          return null;
        }
        const changeId = crypto.randomUUID();
        const action: LearnedChange["action"] = revertsId
          ? "revert"
          : before === null
            ? "create"
            : after === null
              ? "delete"
              : "update";

        return yield* db
          .insert(learnedChanges)
          .values({
            id: changeId,
            agentId,
            actor: by.actor,
            target: "skill",
            targetId: skillId,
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
                "skill",
                skillId,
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

export class ChangeReverter extends Context.Service<
  ChangeReverter,
  {
    readonly revert: (
      changeId: string,
      by: ChangeBy,
    ) => Effect.Effect<LearnedChange | null>;
  }
>()("crumble/skills/ChangeReverter") {
  static readonly layer = Layer.effect(
    ChangeReverter,
    Effect.gen(function* () {
      const changes = yield* LearnedChangeRepository;
      const skills = yield* SkillRepository;

      const revert = Effect.fn("ChangeReverter.revert")(function* (
        changeId: string,
        by: ChangeBy,
      ) {
        const change = yield* changes.get(changeId);

        if (!change) {
          return null;
        }

        return yield* skills.transaction(
          Effect.gen(function* () {
            const current = yield* skills.get(change.targetId);
            const before = change.before;

            if (current && !before) {
              yield* skills.discard(change.targetId);
            }

            if (before) {
              yield* skills.restore(before);
            }

            const revertId = yield* changes.record(
              by,
              change.agentId,
              change.targetId,
              current,
              before,
              change.id,
            );

            return yield* changes.get(
              required(revertId, "The revert was not recorded"),
            );
          }),
        );
      }, Effect.orDie);

      return ChangeReverter.of({ revert });
    }),
  );
}
