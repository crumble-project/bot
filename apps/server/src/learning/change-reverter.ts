import { Context, Effect, Layer } from "effect";
import type { ChangeBy } from "../shared/domain";
import type { LearnedChange } from "../contract/skills";
import {
  isSkillSnapshot,
  LearnedChangeRepository,
} from "../learned-changes/learned-change-repository";
import { SkillRepository } from "../skills/skill-repository";
import { required } from "../shared/required";

export class ChangeReverter extends Context.Service<
  ChangeReverter,
  {
    readonly revert: (
      changeId: string,
      by: ChangeBy,
    ) => Effect.Effect<LearnedChange | null>;
  }
>()("crumble/learning/ChangeReverter") {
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
            const before = isSkillSnapshot(change.before)
              ? change.before
              : null;

            if (current && !before) {
              yield* skills.discard(change.targetId);
            }

            if (before) {
              yield* skills.restore(before);
            }

            const revertId = yield* changes.record(
              by,
              change.target,
              change.agentId,
              change.targetId,
              current,
              change.before,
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
