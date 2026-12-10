import { Effect } from "effect";
import { StationHttpError } from "./station-client";
import type { StationAnswerInput, StationClient } from "./station-client";
import type {
  StationDelivery,
  StationMapping,
  StationStore,
} from "./station-store";
export type StationCallbacks = {
  deliver: (
    mapping: StationMapping,
    delivery: StationDelivery,
  ) => Promise<string>;
  terminal: (
    mapping: StationMapping,
    delivery: StationDelivery,
  ) => Promise<void>;
};
const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error });
export function makeStationConsumer(
  store: StationStore,
  client: Pick<StationClient, "get" | "events" | "answer">,
  callbacks: StationCallbacks,
) {
  const drain = Effect.fn("StationConsumer.drain")(function* (owner: string) {
    for (const delivery of yield* store.pending(owner)) {
      const mapping = yield* store.get(owner, delivery.jobId);
      if (!mapping) {
        return yield* Effect.fail(new Error("Missing Station job mapping"));
      }
      if (delivery.kind === "terminal") {
        yield* attempt(() => callbacks.terminal(mapping, delivery));
      }
      const receipt = yield* attempt(() =>
        callbacks.deliver(mapping, delivery),
      );
      yield* store.receipt(delivery.key, receipt);
    }
  });
  return {
    drain,
    poll: Effect.fn("StationConsumer.poll")(function* (owner: string) {
      yield* drain(owner);
      const after = yield* store.cursor(owner);
      const page = yield* attempt(() => client.events(owner, after));
      for (const event of [...page.events].sort((a, b) => a.id - b.id)) {
        if (event.id <= after) {
          continue;
        }
        const mapping = yield* store.get(owner, event.jobId);
        const job = mapping
          ? yield* attempt(() => client.get(owner, event.jobId))
          : undefined;
        const kind =
          event.type === "terminal"
            ? "terminal"
            : event.type === "question"
              ? "question"
              : undefined;
        yield* store.consume(owner, event.id, event.jobId, job, kind);
      }
      yield* drain(owner);
      return page.events.length;
    }),
    answer: Effect.fn("StationConsumer.answer")(function* (
      owner: string,
      id: string,
      input: StationAnswerInput,
    ) {
      if (!(yield* store.get(owner, id))) {
        return yield* Effect.fail(new Error("Unknown Station job"));
      }
      const result = yield* attempt(async () => {
        try {
          return {
            kind: "answered" as const,
            answer: await client.answer(owner, id, input),
          };
        } catch (error) {
          if (error instanceof StationHttpError && error.staleQuestion) {
            return {
              kind: "conflict" as const,
              job: await client.get(owner, id),
            };
          }
          throw error;
        }
      });
      if (result.kind === "conflict") {
        yield* store.consume(owner, yield* store.cursor(owner), id, result.job);
      }
      return result;
    }),
  };
}
