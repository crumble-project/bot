import { Effect, Option, Ref } from "effect";
import type { Scope } from "effect";

export const makeScopedList = <T>(
  sort?: (a: T, b: T) => number,
): Effect.Effect<{
  readonly ref: Ref.Ref<ReadonlyArray<T>>;
  readonly register: (item: T) => Effect.Effect<void, never, Scope.Scope>;
}> =>
  Effect.map(Ref.make<ReadonlyArray<T>>([]), (ref) => ({
    ref,
    register: (item: T) =>
      Effect.acquireRelease(
        Ref.update(ref, (current) => {
          const next = [...current, item];

          return sort ? next.sort(sort) : next;
        }),
        () =>
          Ref.update(ref, (current) => current.filter((each) => each !== item)),
      ),
  }));

export const makeScopedSlot = <T>(): Effect.Effect<{
  readonly ref: Ref.Ref<Option.Option<T>>;
  readonly provide: (item: T) => Effect.Effect<void, never, Scope.Scope>;
}> =>
  Effect.map(Ref.make<Option.Option<T>>(Option.none()), (ref) => ({
    ref,
    provide: (item: T) =>
      Effect.acquireRelease(Ref.set(ref, Option.some(item)), () =>
        Ref.set(ref, Option.none()),
      ),
  }));
