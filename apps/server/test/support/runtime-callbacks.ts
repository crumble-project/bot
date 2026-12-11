import { Effect } from "effect";
import { hostModels } from "../../src/providers/providers";
import type { RuntimeCallbacks } from "../../src/bots/runtime";
import { InvalidInput } from "../../src/shared/errors";

const noProfileStore = () => {
  throw new Error("no profile store in this test");
};

export const runtimeCallbacks = (
  overrides: Partial<RuntimeCallbacks> = {},
): RuntimeCallbacks => ({
  models: hostModels(undefined, []),
  currentAgent: (agent) => agent,
  ownerTimezone: () => {},
  readProfileFile: noProfileStore,
  writeProfile: noProfileStore,
  validateFiles: (_agentId, ids) =>
    ids.length
      ? Effect.fail(new InvalidInput({ message: "File not found" }))
      : Effect.void,
  resolveFiles: (_agentId, ids) =>
    Effect.succeed(ids.map((id) => ({ file: { id, deleted: true as const } }))),
  existingFiles: () => Effect.succeed(new Set()),
  extensions: () => [],
  ...overrides,
});
