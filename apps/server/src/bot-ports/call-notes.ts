import { Context, Effect, Layer, Option, Ref } from "effect";
import type { Scope } from "effect";
import { makeScopedSlot } from "./scoped-registry";

export type CallLine = { speaker: "bot" | "callee"; text: string };

export type OutsideCallNote = { callee: string; goal: string } & (
  | { kind: "ended"; transcript: Array<CallLine> }
  | { kind: "objected" }
  | { kind: "missed" }
);

export type CallNoteSource = (
  agentId: string,
  callId: string,
) => Effect.Effect<Option.Option<OutsideCallNote>>;

export class CallNotes extends Context.Service<
  CallNotes,
  {
    readonly note: CallNoteSource;
    readonly provide: (
      source: CallNoteSource,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("crumble/bot-ports/CallNotes") {
  static readonly layer = Layer.effect(
    CallNotes,
    Effect.gen(function* () {
      const slot = yield* makeScopedSlot<CallNoteSource>();

      const note: CallNoteSource = (agentId, callId) =>
        Effect.flatMap(Ref.get(slot.ref), (source) =>
          Option.match(source, {
            onNone: () => Effect.succeed(Option.none()),
            onSome: (provided) => provided(agentId, callId),
          }),
        );

      return CallNotes.of({ note, provide: slot.provide });
    }),
  );
}
