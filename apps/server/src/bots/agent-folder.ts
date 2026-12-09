import { Effect } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import { decodeFolder, folderRevision } from "../bot-store/portable-folder";
import { profileRevision } from "../bot-store/profile-folder";
import { agentInput } from "../contract/agents";
import { Conflict, InvalidInput, NotFound, errorText } from "../shared/errors";
import { SkillRepository } from "../skills/skill-repository";

const staleFolder = () =>
  new Conflict({
    message:
      "The bot folder changed. Download the latest folder before saving again.",
  });

const decoded = (files: Array<{ path: string; content: string }>) =>
  Effect.try({
    try: () => decodeFolder(files),
    catch: (cause) => new InvalidInput({ message: errorText(cause) }),
  });

export const importAgentFolder = Effect.fn("importAgentFolder")(function* (
  files: Array<{ path: string; content: string }>,
) {
  const folder = yield* decoded(files);
  const input = agentInput.parse({
    ...folder.profile,
    enabled: false,
    tools: [],
    mcpServers: [],
    delegates: [],
  });
  const agents = yield* AgentRepository;
  const skills = yield* SkillRepository;
  const id = crypto.randomUUID();
  return yield* Effect.gen(function* () {
    const agent = yield* agents.create(input, id);
    yield* skills.transaction(
      Effect.gen(function* () {
        for (const { id: _localId, ...skill } of folder.skills) {
          yield* skills.create({ ...skill, agentId: id }, crypto.randomUUID());
        }
      }),
    );
    return agent;
  }).pipe(
    Effect.onError(() =>
      agents
        .delete(id)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Failed to clean up imported bot", cause),
          ),
        ),
    ),
  );
}, Effect.uninterruptible);

export const updateAgentFolder = Effect.fn("updateAgentFolder")(function* (
  id: string,
  files: Array<{ path: string; content: string }>,
) {
  const folder = yield* decoded(files);
  const agents = yield* AgentRepository;
  const skills = yield* SkillRepository;
  return yield* skills.transaction(
    Effect.gen(function* () {
      const old = yield* agents.get(id);
      if (!old) {
        return yield* new NotFound({ message: "Bot not found" });
      }
      const currentSkills = yield* skills.list(id);
      if (
        !folder.revision ||
        folder.revision !== folderRevision(old, currentSkills)
      ) {
        return yield* staleFolder();
      }
      const localIds = new Set(currentSkills.map((skill) => skill.id));
      const keptIds = new Set<string>();
      for (const { id: localId, ...skill } of folder.skills) {
        if (localIds.has(localId)) {
          keptIds.add(localId);
          yield* skills.update(localId, skill);
        } else {
          yield* skills.create({ ...skill, agentId: id }, crypto.randomUUID());
        }
      }
      for (const skill of currentSkills) {
        if (!keptIds.has(skill.id)) {
          yield* skills.delete(skill.id);
        }
      }
      const updated = yield* agents
        .update(id, folder.profile, profileRevision(old))
        .pipe(
          Effect.catchTag("ProfileConflict", () => Effect.fail(staleFolder())),
        );
      if (!updated) {
        return yield* new NotFound({ message: "Bot not found" });
      }
      return updated;
    }),
  );
}, Effect.uninterruptible);
