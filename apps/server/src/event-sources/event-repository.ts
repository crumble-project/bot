import { asc, eq, lt, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { ProductDatabase } from "../shared/product-database";
import { nowIso } from "../shared/time";
import { eventSources, relayEvents, rejectedRelayEvents } from "./schema";

export type EventSource = typeof eventSources.$inferSelect;

export const DELETED_SOURCE = "Deleted source";

export type RelayEvent = Omit<typeof relayEvents.$inferSelect, "storedAt">;

export class EventConsumers extends Context.Service<
  EventConsumers,
  {
    readonly stored: (
      event: { id: string; sourceId: string },
      at: string,
    ) => Effect.Effect<number>;
    readonly usage: (sourceId: string) => Effect.Effect<number>;
  }
>()("crumble/event-sources/EventConsumers") {}

export class EventRepository extends Context.Service<
  EventRepository,
  {
    readonly listSources: Effect.Effect<Array<EventSource>>;
    readonly getSource: (id: string) => Effect.Effect<EventSource | null>;
    readonly addSource: (
      source: typeof eventSources.$inferInsert,
    ) => Effect.Effect<void>;
    readonly updateSource: (
      id: string,
      value: Pick<EventSource, "name" | "signatureScheme">,
    ) => Effect.Effect<void>;
    readonly rejectEvent: (id: string, sourceId: string) => Effect.Effect<void>;
    readonly removeSource: (id: string) => Effect.Effect<boolean>;
    readonly storeEvent: (
      event: RelayEvent,
    ) => Effect.Effect<{ stored: boolean; runs: number }>;
    readonly getEvent: (id: string) => Effect.Effect<RelayEvent | null>;
    readonly eventWithSource: (
      id: string,
    ) => Effect.Effect<{ record: RelayEvent; sourceName: string } | null>;
    readonly prune: (before: string) => Effect.Effect<number>;
  }
>()("crumble/event-sources/EventRepository") {
  static readonly layer = Layer.effect(
    EventRepository,
    Effect.gen(function* () {
      const db = yield* ProductDatabase;
      const consumers = yield* EventConsumers;

      const listSources = db
        .select()
        .from(eventSources)
        .orderBy(asc(eventSources.createdAt))
        .pipe(Effect.orDie);

      const getSource = Effect.fn("EventRepository.getSource")(function* (
        id: string,
      ) {
        const [row] = yield* db
          .select()
          .from(eventSources)
          .where(eq(eventSources.id, id));

        return row ?? null;
      }, Effect.orDie);

      const addSource = Effect.fn("EventRepository.addSource")(function* (
        source: typeof eventSources.$inferInsert,
      ) {
        yield* db.insert(eventSources).values(source);
      }, Effect.orDie);

      const updateSource = Effect.fnUntraced(function* (
        id: string,
        value: Pick<EventSource, "name" | "signatureScheme">,
      ) {
        yield* db
          .update(eventSources)
          .set(value)
          .where(eq(eventSources.id, id));
      }, Effect.orDie);

      const rejectEvent = Effect.fnUntraced(function* (
        id: string,
        sourceId: string,
      ) {
        const storedAt = yield* nowIso;
        yield* db.transaction(() =>
          Effect.gen(function* () {
            const accepted = yield* db
              .select({ id: relayEvents.id })
              .from(relayEvents)
              .where(eq(relayEvents.id, id));
            if (accepted.length) {
              return;
            }
            const rows = yield* db
              .insert(rejectedRelayEvents)
              .values({ id, storedAt })
              .onConflictDoNothing()
              .returning();
            if (rows.length) {
              yield* db
                .update(eventSources)
                .set({ rejectedCount: sql`${eventSources.rejectedCount} + 1` })
                .where(eq(eventSources.id, sourceId));
            }
          }),
        );
      }, Effect.orDie);

      const removeSource = Effect.fn("EventRepository.removeSource")(function* (
        id: string,
      ) {
        const deleted = yield* db
          .delete(eventSources)
          .where(eq(eventSources.id, id))
          .returning({ id: eventSources.id });

        return deleted.length > 0;
      }, Effect.orDie);

      const storeEvent = Effect.fn("EventRepository.storeEvent")(function* (
        event: RelayEvent,
      ) {
        const now = yield* nowIso;

        return yield* db.transaction(() =>
          Effect.gen(function* () {
            const rejected = yield* db
              .select()
              .from(rejectedRelayEvents)
              .where(eq(rejectedRelayEvents.id, event.id));
            if (rejected.length) {
              return { stored: false, runs: 0 };
            }
            const rows = yield* db
              .insert(relayEvents)
              .values({ ...event, storedAt: now })
              .onConflictDoNothing()
              .returning({ id: relayEvents.id });

            if (rows.length === 0) {
              return { stored: false, runs: 0 };
            }

            return { stored: true, runs: yield* consumers.stored(event, now) };
          }),
        );
      }, Effect.orDie);

      const getEvent = Effect.fn("EventRepository.getEvent")(function* (
        id: string,
      ) {
        const [row] = yield* db
          .select()
          .from(relayEvents)
          .where(eq(relayEvents.id, id));

        if (!row) {
          return null;
        }
        const { storedAt: _, ...event } = row;

        return event;
      }, Effect.orDie);

      const eventWithSource = Effect.fnUntraced(function* (id: string) {
        const record = yield* getEvent(id);

        if (!record) {
          return null;
        }
        const source = yield* getSource(record.sourceId);

        return { record, sourceName: source?.name ?? DELETED_SOURCE };
      });

      const prune = Effect.fn("EventRepository.prune")(function* (
        before: string,
      ) {
        yield* db
          .delete(rejectedRelayEvents)
          .where(lt(rejectedRelayEvents.storedAt, before));
        const deleted = yield* db
          .delete(relayEvents)
          .where(lt(relayEvents.storedAt, before))
          .returning({ id: relayEvents.id });

        return deleted.length;
      }, Effect.orDie);

      return EventRepository.of({
        listSources,
        getSource,
        addSource,
        removeSource,
        updateSource,
        rejectEvent,
        storeEvent,
        getEvent,
        eventWithSource,
        prune,
      });
    }),
  );
}
