import { and, eq, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { ProductDatabase, atomic } from "../shared/product-database";
import { stationCursors, stationDeliveries, stationJobs } from "./schema";
import type { StationJob } from "./station-client";
export type StationMapping = typeof stationJobs.$inferSelect;
export type StationDelivery = typeof stationDeliveries.$inferSelect;
export const STATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const terminal = new Set(["completed", "failed", "stopped", "interrupted"]);
const lookup = (owner: string, id: string) =>
  and(eq(stationJobs.owner, owner), eq(stationJobs.id, id));
export const stationStore = Effect.gen(function* () {
  const db = yield* ProductDatabase;
  const cursor = Effect.fnUntraced(function* (owner: string) {
    return (
      (yield* db
        .select()
        .from(stationCursors)
        .where(eq(stationCursors.owner, owner)))[0]?.after ?? 0
    );
  }, Effect.orDie);
  const prune = Effect.fnUntraced(function* (owner: string) {
    const cutoff = (yield* Clock.currentTimeMillis) - STATION_RETENTION_MS;
    for (const [table, column] of [
      [stationJobs, stationJobs.card],
      [stationDeliveries, stationDeliveries.job],
    ] as const) {
      yield* db
        .update(table)
        .set({ [column.name]: sql`json_set(${column}, '$.result', null)` })
        .where(
          and(
            eq(table.owner, owner),
            sql`json_extract(${column}, '$.result') IS NOT NULL`,
            sql`json_extract(${column}, '$.updatedAt') <= ${cutoff}`,
          ),
        );
    }
  }, Effect.orDie);
  const deliveries = (owner: string, condition: SQL) =>
    db
      .select()
      .from(stationDeliveries)
      .where(and(eq(stationDeliveries.owner, owner), condition))
      .pipe(Effect.orDie);
  return {
    cursor,
    prune,
    reserve: (row: typeof stationJobs.$inferInsert) =>
      db
        .insert(stationJobs)
        .values(row)
        .onConflictDoNothing()
        .pipe(Effect.orDie),

    get: Effect.fnUntraced(function* (owner: string, id: string) {
      return (yield* db.select().from(stationJobs).where(lookup(owner, id)))[0];
    }, Effect.orDie),

    list: (owner: string, agentId: string) =>
      db
        .select()
        .from(stationJobs)
        .where(
          and(eq(stationJobs.owner, owner), eq(stationJobs.agentId, agentId)),
        )
        .pipe(Effect.orDie),
    consume: Effect.fnUntraced(
      function* (owner: string, id: string, job?: StationJob, after?: number) {
        if (
          job &&
          job.updatedAt <=
            (yield* Clock.currentTimeMillis) - STATION_RETENTION_MS
        ) {
          job = { ...job, result: null };
        }
        if (job) {
          yield* db
            .update(stationJobs)
            .set({ card: job, start: null })
            .where(lookup(owner, id));
          const identity = job.question?.question_id;
          const kind = terminal.has(job.status)
            ? "terminal"
            : identity
              ? "question"
              : undefined;
          if (kind) {
            yield* db
              .insert(stationDeliveries)
              .values({
                key: JSON.stringify(
                  kind === "terminal"
                    ? [owner, id, kind]
                    : [owner, id, kind, identity],
                ),
                owner,
                jobId: id,
                kind,
                job,
              })
              .onConflictDoNothing();
          }
        }
        after = Math.max(yield* cursor(owner), after ?? 0);
        yield* db
          .insert(stationCursors)
          .values({ owner, after })
          .onConflictDoUpdate({
            target: stationCursors.owner,
            set: { after },
          });
      },
      atomic(db),
      Effect.orDie,
    ),
    history: (owner: string, id: string) =>
      deliveries(owner, eq(stationDeliveries.jobId, id)),
    pending: (owner: string) =>
      deliveries(owner, isNull(stationDeliveries.receipt)),
    receipt: (key: string, receipt: string) =>
      db
        .update(stationDeliveries)
        .set({ receipt })
        .where(eq(stationDeliveries.key, key))
        .pipe(Effect.orDie),
  };
});
export type StationStore = Effect.Success<typeof stationStore>;
