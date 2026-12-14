import { z } from "zod";
import {
  initSync,
  examplesJson,
  validateAvatarJson,
} from "@orbiq-one/bot-mascot";
import type { AvatarState } from "@orbiq-one/bot-mascot/mount";
import { mascotWasm } from "./mascot-wasm" with { type: "macro" };

initSync({ module: Uint8Array.fromBase64(mascotWasm()) });

export {
  WasmAvatar,
  WasmAvatarRenderer,
  dyeRampRgba,
  pointerGaze,
  renderAvatarSvg,
} from "@orbiq-one/bot-mascot";

export const DEFAULT_COLOR = "#ff6a1a";
export const DEFAULT_EYE_COLOR = "#151515";
export const materialIds = ["flat", "fluffy", "glass"] as const;
export const STATES: ReadonlyArray<AvatarState> = [
  "idle",
  "thinking",
  "working",
  "waiting",
  "blocked",
  "done",
];
export const mascotDefinition = z.strictObject({
  version: z.literal(1),
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(40),
  body: z.strictObject({ path: z.string().trim().min(1).max(6000) }),
  eyes: z.strictObject({
    x: z.number(),
    y: z.number(),
    spacing: z.number(),
    scale: z.number(),
  }),
});
export const examples = z
  .array(mascotDefinition)
  .parse(JSON.parse(examplesJson()));
const validationResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: mascotDefinition }),
  z.object({ ok: z.literal(false), errors: z.array(z.string()) }),
]);
export function validateAvatar(input: unknown) {
  return validationResult.parse(
    JSON.parse(validateAvatarJson(JSON.stringify(input))),
  );
}
