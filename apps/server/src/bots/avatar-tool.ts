import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Schema } from "effect";
import { z } from "zod";
import { ProfileConflict, profileRevision } from "../bot-store/profile-folder";
import { avatarDefinitionSchema } from "../shared/avatar-definition";
import type { Agent } from "../contract/agents";

const avatarPatch = avatarDefinitionSchema.partial().strict();
const argumentsSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read") }),
  z.strictObject({ action: z.literal("update"), avatar: avatarPatch }),
]);

export type AvatarStore = {
  writeAvatar: (
    agentId: string,
    avatar: Agent["avatar"],
    expectedProfileRevision: string,
  ) => Promise<Agent | null>;
};

export function avatarExtension(
  agent: Agent,
  store: AvatarStore,
  current: (agent: Agent) => Agent | null,
  turnAgent: (conversationId: ConversationId) => Agent = () => agent,
) {
  const saved = new WeakMap<Agent, Agent>();
  const tool = defineTool({
    name: "avatar",
    description:
      "Read or update only your own avatar. Update any of definition (Open Bot Avatar v1 geometry), color, eyeColor, or material (see the schema for supported finishes). Omitted fields stay unchanged. Colors must be #rgb or #rrggbb. Profile conflicts require reconciliation in a new turn; reading does not authorize overwriting concurrent edits.",
    parameters: Type.Object(
      {
        action: Type.Union([Type.Literal("read"), Type.Literal("update")]),
        avatar: Type.Optional(
          Type.Unsafe<z.infer<typeof avatarPatch>>(z.toJSONSchema(avatarPatch)),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    callers: ["model"],
    execute: async (input, api) => {
      const args = argumentsSchema.parse(input);
      const snapshot = turnAgent(api.conversationId);
      const live = current(snapshot);
      if (!live?.enabled || live.id !== snapshot.id) {
        throw new Error("Avatar access is disabled for this bot");
      }
      if (args.action === "read") {
        return {
          output: [
            { type: "text", text: JSON.stringify({ avatar: live.avatar }) },
          ],
        };
      }
      const base = saved.get(snapshot) ?? snapshot;
      const avatar = avatarDefinitionSchema.parse({
        ...base.avatar,
        ...args.avatar,
      });
      let updated: Agent | null;
      try {
        updated = await store.writeAvatar(
          snapshot.id,
          avatar,
          base.profileRevision ?? profileRevision(base),
        );
      } catch (error) {
        if (Schema.is(ProfileConflict)(error)) {
          throw new Error(
            "Avatar was not saved because this bot's profile changed during the turn. Reconcile your draft with the current profile in a new turn.",
            { cause: error },
          );
        }
        throw error;
      }
      if (!updated) {
        throw new Error("Bot no longer exists; avatar was not saved");
      }
      saved.set(snapshot, updated);
      return {
        output: [
          { type: "text", text: JSON.stringify({ avatar: updated.avatar }) },
        ],
      };
    },
  });
  return {
    tool,
    extension: defineExtension({ name: "avatar", tools: [tool] }),
  };
}
