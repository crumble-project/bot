import { Context, Effect, Layer } from "effect";
import type { ChangeBy } from "../shared/domain";
import type { LearnedChange } from "../contract/skills";
import { ProductDatabase } from "../shared/product-database";
import {
  isSkillSnapshot,
  LearnedChangeRepository,
} from "../learned-changes/learned-change-repository";
import { SkillRepository } from "../skills/skill-repository";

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
      const db = yield* ProductDatabase;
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

        return yield* db.transaction(() =>
          Effect.gen(function* () {
            const current = yield* skills.get(change.targetId);
            const before = isSkillSnapshot(change.before)
              ? change.before
              : null;

            if (current) {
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

            return revertId ? yield* changes.get(revertId) : null;
          }),
        );
      }, Effect.orDie);

      return ChangeReverter.of({ revert });
    }),
  );
}
