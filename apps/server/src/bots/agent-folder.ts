import { Effect } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import { decodeFolder, folderRevision } from "../bot-store/portable-folder";
import { profileRevision } from "../bot-store/profile-folder";
import { agentInput } from "../contract/agents";
import { Conflict, InvalidInput, NotFound, errorText } from "../shared/errors";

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
    tools: [],
    mcpServers: [],
    delegates: [],
  });
  const agents = yield* AgentRepository;
  return yield* agents.create(input);
}, Effect.uninterruptible);

export const updateAgentFolder = Effect.fn("updateAgentFolder")(function* (
  id: string,
  files: Array<{ path: string; content: string }>,
) {
  const folder = yield* decoded(files);
  const agents = yield* AgentRepository;
  const old = yield* agents.get(id);
  if (!old) {
    return yield* new NotFound({ message: "Bot not found" });
  }
  if (!folder.revision || folder.revision !== folderRevision(old)) {
    return yield* staleFolder();
  }
  const updated = yield* agents
    .update(id, folder.profile, profileRevision(old))
    .pipe(Effect.catchTag("ProfileConflict", () => Effect.fail(staleFolder())));
  if (!updated) {
    return yield* new NotFound({ message: "Bot not found" });
  }
  return updated;
}, Effect.uninterruptible);
