import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { ProductDatabase, atomic } from "../shared/product-database";
import { stationCursors, stationDeliveries, stationJobs } from "./schema";
import type { StationJob } from "./station-client";
export type StationMapping = typeof stationJobs.$inferInsert;
export type StationDelivery = typeof stationDeliveries.$inferSelect;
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
  return {
    cursor,
    reserve: (row: StationMapping) =>
      db.insert(stationJobs).values(row).pipe(Effect.orDie),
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
    consume: Effect.fnUntraced(function* (
      owner: string,
      after: number,
      id: string,
      job?: StationJob,
      kind?: StationDelivery["kind"],
    ) {
      yield* atomic(db)(
        Effect.gen(function* () {
          if (job) {
            yield* db
              .update(stationJobs)
              .set({ card: job })
              .where(lookup(owner, id));
            const identity = job.question?.question_id;
            if (kind && (kind === "terminal" || identity)) {
              const key = [owner, id, kind];
              if (kind === "question" && identity) {
                key.push(identity);
              }
              yield* db
                .insert(stationDeliveries)
                .values({
                  key: JSON.stringify(key),
                  owner,
                  jobId: id,
                  kind,
                  job,
                })
                .onConflictDoNothing();
            }
          }
          after = Math.max(yield* cursor(owner), after);
          yield* db
            .insert(stationCursors)
            .values({ owner, after })
            .onConflictDoUpdate({
              target: stationCursors.owner,
              set: { after },
            });
        }),
      );
    }, Effect.orDie),
    pending: (owner: string) =>
      db
        .select()
        .from(stationDeliveries)
        .where(
          and(
            eq(stationDeliveries.owner, owner),
            isNull(stationDeliveries.receipt),
          ),
        )
        .pipe(Effect.orDie),
    receipt: (key: string, receipt: string) =>
      db
        .update(stationDeliveries)
        .set({ receipt })
        .where(eq(stationDeliveries.key, key))
        .pipe(Effect.orDie),
  };
});
export type StationStore = Effect.Success<typeof stationStore>;
