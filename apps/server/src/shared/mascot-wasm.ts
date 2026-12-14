import { readFileSync } from "node:fs";

export function mascotWasm() {
  const bindings = import.meta.resolve("@orbiq-one/bot-mascot");
  return readFileSync(new URL("bot_mascot_wasm_bg.wasm", bindings), "base64");
}
