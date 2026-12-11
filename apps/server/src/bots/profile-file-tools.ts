import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Schema } from "effect";
import { z } from "zod";
import { agentInput } from "../contract/agents";
import type { Agent, AgentInput } from "../contract/agents";
import {
  ProfileConflict,
  parseProfileText,
  profileRevision,
  profileFiles,
} from "../bot-store/profile-folder";
import type { ProfileFile } from "../bot-store/profile-folder";
import { avatarDefinitionSchema } from "../shared/avatar-definition";
import type { ChangeBy } from "../shared/domain";
import { formatEntryId } from "../shared/entry-ids";

type AgentUpdate = Partial<
  Pick<
    AgentInput,
    "name" | "description" | "instructions" | "avatar" | "memory"
  >
>;

export type ProfileFiles = {
  currentAgent: (snapshot: Agent) => Agent | null;
  readProfileFile: (id: string, path: ProfileFile) => string;
  writeProfile: (
    id: string,
    patch: AgentUpdate,
    expected: string,
    by: ChangeBy,
  ) => Promise<Agent | null>;
};

const pathSchema = z.enum(profileFiles);
const path = Type.Union(profileFiles.map((file) => Type.Literal(file)));
const readArgs = z.strictObject({ path: pathSchema });
const writeArgs = readArgs.extend({ content: z.string() });
const editArgs = readArgs.extend({
  oldText: z.string().min(1),
  newText: z.string(),
});
const soul = agentInput.pick({
  name: true,
  description: true,
  instructions: true,
});

function patchFor(path: ProfileFile, content: string): AgentUpdate {
  switch (path) {
    case "SOUL.md":
      return soul.parse(parseProfileText(content, ""));
    case "MEMORY.md":
      return { memory: agentInput.shape.memory.unwrap().parse(content) };
    case "avatar.json": {
      const avatar = avatarDefinitionSchema.strict().parse(JSON.parse(content));
      return { avatar: { ...avatar, material: avatar.material } };
    }
  }
}

const output = (text: string) => ({
  output: [{ type: "text" as const, text }],
});

export function profileFileTools(
  agent: Agent,
  store: ProfileFiles,
  turnAgent: (id: ConversationId) => Agent = () => agent,
) {
  const revisions = new WeakMap<Agent, string>();
  function admitted(id: ConversationId) {
    const turn = turnAgent(id);
    const live = store.currentAgent(agent);
    if (turn.id !== agent.id || live?.id !== agent.id) {
      throw new Error("Profile files are unavailable for this bot");
    }
    return turn;
  }
  async function save(
    turn: Agent,
    path: ProfileFile,
    content: string,
    conversationId: ConversationId,
  ) {
    const revision =
      revisions.get(turn) ?? turn.profileRevision ?? profileRevision(turn);
    try {
      const saved = await store.writeProfile(
        agent.id,
        patchFor(path, content),
        revision,
        {
          actor: "bot",
          source: { conversationId: formatEntryId(agent.id, conversationId) },
        },
      );
      if (!saved) {
        throw new Error("Bot no longer exists");
      }
      revisions.set(turn, saved.profileRevision ?? profileRevision(saved));
    } catch (error) {
      if (Schema.is(ProfileConflict)(error)) {
        throw new Error(
          "File not saved: profile changed during the turn. Reconcile your draft in a new turn.",
          { cause: error },
        );
      }
      throw error;
    }
    return output(`Saved ${path}`);
  }
  return [
    defineTool({
      name: "read_file",
      description: "Read a text file from your own bot profile.",
      callers: ["model"],
      replay: "safe",
      parameters: Type.Object({ path }, { additionalProperties: false }),
      execute: async (args, api) => {
        admitted(api.conversationId);
        return output(
          store.readProfileFile(agent.id, readArgs.parse(args).path),
        );
      },
    }),
    defineTool({
      name: "write_file",
      description: "Replace a whole text file in your own bot profile.",
      callers: ["model"],
      replay: "unsafe",
      parameters: Type.Object(
        { path, content: Type.String() },
        { additionalProperties: false },
      ),
      execute: async (args, api) => {
        const turn = admitted(api.conversationId);
        const { path, content } = writeArgs.parse(args);
        return save(turn, path, content, api.conversationId);
      },
    }),
    defineTool({
      name: "edit_file",
      description:
        "Replace one unique, exact occurrence of oldText with newText in your own bot profile.",
      callers: ["model"],
      replay: "unsafe",
      parameters: Type.Object(
        {
          path,
          oldText: Type.String({ minLength: 1 }),
          newText: Type.String(),
        },
        { additionalProperties: false },
      ),
      execute: async (args, api) => {
        const turn = admitted(api.conversationId);
        const { path: file, oldText, newText } = editArgs.parse(args);
        const content = store.readProfileFile(agent.id, file);
        const index = content.indexOf(oldText);
        if (index < 0 || index !== content.lastIndexOf(oldText)) {
          throw new Error("oldText must match exactly once");
        }
        return save(
          turn,
          file,
          content.slice(0, index) +
            newText +
            content.slice(index + oldText.length),
          api.conversationId,
        );
      },
    }),
  ];
}
