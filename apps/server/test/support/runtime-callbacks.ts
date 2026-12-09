import { Effect } from "effect";
import { hostModels } from "../../src/providers/providers";
import type { RuntimeCallbacks } from "../../src/bots/runtime";
import type { BotSkills } from "../../src/skills/skills";
import { InvalidInput, NotFound } from "../../src/shared/errors";
import type { Library } from "../../src/files/library";
import { defineExtension } from "@earendil-works/pi-durable";
import { JOB_KINDS } from "../../src/shared/job-kinds";

const installedJobKinds = [
  defineExtension({ name: JOB_KINDS.coding.extension }),
  defineExtension({ name: JOB_KINDS.desktop.extension }),
];

const unsupported = () =>
  Effect.die(new Error("no skill library in this test"));

const noProfileStore = () => {
  throw new Error("no profile store in this test");
};

const noSkills: BotSkills["Service"] = {
  available: () => Effect.succeed([]),
  used: () => Effect.void,
  own: () => Effect.succeed([]),
  create: unsupported,
  update: unsupported,
  remove: unsupported,
  transaction: (effect) => effect,
};

const noLibrary: Library["Service"] = {
  upload: () => Effect.die(new Error("No file library in this test")),
  list: () => Effect.succeed([]),
  browse: () => Effect.succeed([]),
  describe: () => Effect.succeed(undefined),
  download: () => Effect.fail(new NotFound({ message: "File not found" })),
  remove: () => Effect.fail(new NotFound({ message: "File not found" })),
  entries: () => Effect.succeed(new Map()),
  text: () => Effect.succeed(null),
  validate: () => Effect.fail(new InvalidInput({ message: "File not found" })),
  removeLibrary: () => Effect.void,
};

export const runtimeCallbacks = (
  overrides: Partial<RuntimeCallbacks> = {},
): RuntimeCallbacks => ({
  models: hostModels(undefined, []),
  currentAgent: (agent) => agent,
  ownerTimezone: () => {},
  readProfileFile: noProfileStore,
  writeProfile: noProfileStore,
  skillLibrary: noSkills,
  library: noLibrary,
  validateFiles: (_agentId, ids) =>
    ids.length
      ? Effect.fail(new InvalidInput({ message: "File not found" }))
      : Effect.void,
  resolveFiles: (_agentId, ids) =>
    Effect.succeed(ids.map((id) => ({ file: { id, deleted: true as const } }))),
  existingFiles: () => Effect.succeed(new Set()),
  extensions: () => [],
  jobExtensions: () => installedJobKinds,
  ...overrides,
});
