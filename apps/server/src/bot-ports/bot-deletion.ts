import { Context, Effect, Layer, Ref } from "effect";
import type { Scope } from "effect";
import { makeScopedList } from "./scoped-registry";

export type BotCleanup = (
  agentId: string,
) => Effect.Effect<Effect.Effect<void>>;

export class BotDeletion extends Context.Service<
  BotDeletion,
  {
    readonly register: (
      cleanup: BotCleanup,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly prepare: (agentId: string) => Effect.Effect<Effect.Effect<void>>;
  }
>()("crumble/bot-ports/BotDeletion") {
  static readonly layer = Layer.effect(
    BotDeletion,
    Effect.gen(function* () {
      const cleanups = yield* makeScopedList<BotCleanup>();

      return BotDeletion.of({
        register: cleanups.register,
        prepare: (agentId) =>
          Effect.gen(function* () {
            const after = yield* Effect.forEach(
              yield* Ref.get(cleanups.ref),
              (cleanup) => cleanup(agentId),
            );

            return Effect.forEach(after, (clear) => clear, { discard: true });
          }),
      });
    }),
  );
}
