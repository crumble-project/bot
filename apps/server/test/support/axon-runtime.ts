import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "bun:test";
import { AxonAgentRuntime } from "../../src/axon/axon-agent-runtime";
import type { RuntimeCallbacks } from "../../src/bots/runtime";
import { canRunRealAxonTests, resolveRealAxonBin } from "./axon-bin";
import { SOMA_TOKEN_ENV, SOMA_URL_ENV } from "../../src/providers/soma/client";
import { runtimeCallbacks } from "./runtime-callbacks";
import { startScriptedSomaServer } from "./scripted-soma";

export const canRunAxon = canRunRealAxonTests();
export const axonTest = test.skipIf(!canRunAxon);
export const describeAxon = describe.skipIf(!canRunAxon);

const open = new Set<AxonAgentRuntime>();
const tempDirs: Array<string> = [];

afterEach(async () => {
  for (const runtime of open) {
    await runtime.close().catch(() => {});
  }
  open.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export type AxonRuntimeOptions = {
  dataDir?: string;
};

export function axonRuntime(
  callbacks: Partial<RuntimeCallbacks> = {},
  options: AxonRuntimeOptions = {},
): AxonAgentRuntime {
  const runtime = new AxonAgentRuntime(
    options.dataDir ?? tempDir("crumble-axon-data-"),
    runtimeCallbacks(callbacks),
    {
      axonBin: resolveRealAxonBin().axonBin,
      cwd: tempDir("crumble-axon-cwd-"),
    },
  );
  open.add(runtime);
  return runtime;
}

const SCRIPTED_SOMA_TOKEN = "scripted-soma-token";

export function scriptedSomaServer(
  options: { env?: boolean; replyDelayMs?: number } = {},
) {
  const soma = startScriptedSomaServer({
    token: SCRIPTED_SOMA_TOKEN,
    ...(options.replyDelayMs !== undefined && {
      replyDelayMs: options.replyDelayMs,
    }),
    replies: Array.from({ length: 20 }, () => ({
      blocks: [{ type: "text" as const, text: "ok" }],
    })),
  });
  const keys =
    options.env === false
      ? ["CRUMBLE_AXON_BIN"]
      : ["CRUMBLE_AXON_BIN", SOMA_URL_ENV, SOMA_TOKEN_ENV];
  const previous = keys.map((key) => process.env[key]);
  process.env["CRUMBLE_AXON_BIN"] = resolveRealAxonBin().axonBin;
  if (options.env !== false) {
    process.env[SOMA_URL_ENV] = soma.url;
    process.env[SOMA_TOKEN_ENV] = SCRIPTED_SOMA_TOKEN;
  }

  return {
    url: soma.url,
    token: SCRIPTED_SOMA_TOKEN,
    model: { provider: "soma", model: "local/m" },
    [Symbol.dispose]: () => {
      keys.forEach((key, index) => {
        const value = previous[index];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      });
      soma[Symbol.dispose]();
    },
  };
}

export function contentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block: { type?: string; text?: string }) =>
      block.type === "text" && block.text !== undefined ? [block.text] : [],
    )
    .join("\n");
}
