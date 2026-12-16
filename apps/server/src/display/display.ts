import { Type } from "@earendil-works/pi-ai";
import type { Static } from "@earendil-works/pi-ai";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { defineBotTool } from "../bot-ports/bot-tools";
import type { BotToolGroup } from "../bot-ports/bot-tools";
import { DISPLAY_TOOL_NAME } from "../contract/tools";

const label = Type.String({ minLength: 1, maxLength: 120 });
const title = Type.Optional(Type.String({ minLength: 1, maxLength: 200 }));

const stats = Type.Object({
  kind: Type.Literal("stats"),
  title,
  items: Type.Array(
    Type.Object({
      label,
      value: Type.String({ minLength: 1, maxLength: 40 }),
      change: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
      trend: Type.Optional(
        Type.Union([
          Type.Literal("up"),
          Type.Literal("down"),
          Type.Literal("flat"),
        ]),
      ),
      caption: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    }),
    { minItems: 1, maxItems: 6 },
  ),
});

const table = Type.Object({
  kind: Type.Literal("table"),
  title,
  columns: Type.Array(label, { minItems: 1, maxItems: 12 }),
  rows: Type.Array(
    Type.Array(Type.Union([Type.String({ maxLength: 500 }), Type.Number()]), {
      maxItems: 12,
    }),
    { minItems: 1, maxItems: 100 },
  ),
});

const component = Type.Union([stats, table]);

type Component = Static<typeof component>;

function countMismatch(value: Component): string | undefined {
  if (value.kind !== "table") {
    return undefined;
  }
  const width = value.columns.length;
  const row = value.rows.findIndex((cells) => cells.length !== width);

  if (row !== -1) {
    return `Row ${row} has ${value.rows[row]?.length ?? 0} cells; every row needs ${width}, one per column.`;
  }

  return undefined;
}

const SHOW_DESCRIPTION = `Show the owner a visual inline in your reply. Use it when a visual reads faster than prose, not for one or two plain facts. Your turn ends once it is shown, so call it last and write any text before the call. Do not restate the shown data in that text; add only interpretation the visual lacks, or nothing.
- "stats": one to six headline numbers. Give values formatted for display (e.g. "€1.2M", "+4.3%").
- "table": rows to compare.`;

function showTool() {
  return defineBotTool({
    name: DISPLAY_TOOL_NAME,
    description: SHOW_DESCRIPTION,
    parameters: Type.Object({ component }),
    execute: async ({ component }, _api, context) => {
      const error = countMismatch(component);

      if (error) {
        throw new Error(error);
      }
      context.abortSignal?.throwIfAborted();

      return {
        output: [
          {
            type: "text" as const,
            text: "Shown to the owner. End your turn now, without writing more.",
          },
        ],
        details: component,
      };
    },
  });
}

export function displayExtension(): BotToolGroup {
  return { name: "display", tools: [showTool()] };
}

export const displayTools = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* BotExtensions).register(ExtensionPosition.display, () => [
      displayExtension(),
    ]);
  }),
);
