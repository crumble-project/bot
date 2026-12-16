import type { JsonValue } from "@earendil-works/chord";

export const toolOutput = (value: JsonValue) => ({
  output: [{ type: "text" as const, text: JSON.stringify(value) }],
});
