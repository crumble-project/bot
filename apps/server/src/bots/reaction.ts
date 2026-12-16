import { Type } from "@earendil-works/pi-ai";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { defineBotTool } from "../bot-ports/bot-tools";
import type { BotToolGroup } from "../bot-ports/bot-tools";
import { REACTION_TOOL_NAME } from "../contract/tools";
import { EMOJI } from "../transcript/tool-results";

export function reactionExtension(): BotToolGroup {
  const react = defineBotTool({
    name: REACTION_TOOL_NAME,
    description:
      "React to the message you are answering with one emoji instead of replying in text. Use it when the message needs no answer, such as thanks, an acknowledgement, or a fact to note; finish any other tool calls, such as saving memory, first. Your turn ends with the reaction, so do not write a reply.",
    parameters: Type.Object({
      emoji: Type.String({
        minLength: 1,
        maxLength: 16,
        description: "Exactly one emoji, e.g. 👍",
      }),
    }),
    execute: async ({ emoji }) => {
      if (!EMOJI.test(emoji)) {
        throw new Error("Use exactly one emoji.");
      }

      return {
        output: [
          {
            type: "text" as const,
            text: "Reacted. End your turn now, without writing a reply.",
          },
        ],
        details: { emoji },
      };
    },
  });

  return { name: "reaction", tools: [react] };
}

export const reactionTools = Layer.effectDiscard(
  Effect.flatMap(BotExtensions, (extensions) =>
    extensions.register(ExtensionPosition.reaction, () => [
      reactionExtension(),
    ]),
  ),
);
