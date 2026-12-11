import { Effect } from "effect";
import {
  ChangeReverter,
  LearnedChangeRepository,
} from "../../src/bot-store/learned-changes";
import type { ChangeBy } from "../../src/shared/domain";
import type { LearnedChange } from "../../src/contract/learned-changes";
import type { StoreRun } from "./store";

export const learningStore = (run: StoreRun) => ({
  listChanges: (
    agentId: string | null | undefined,
    options: { limit?: number | undefined; before?: string | undefined } = {},
  ): Array<LearnedChange> => {
    return run(
      Effect.flatMap(LearnedChangeRepository, (r) => r.list(agentId, options)),
    );
  },
  getChange: (changeId: string) => {
    return run(Effect.flatMap(LearnedChangeRepository, (r) => r.get(changeId)));
  },
  listChangesOfExecution: (
    executionId: string,
    actor: LearnedChange["actor"],
  ) => {
    return run(
      Effect.flatMap(LearnedChangeRepository, (r) =>
        r.listOfExecution(executionId, actor),
      ),
    );
  },
  revertChange: (changeId: string, by: ChangeBy): LearnedChange | null => {
    return run(Effect.flatMap(ChangeReverter, (r) => r.revert(changeId, by)));
  },
});
