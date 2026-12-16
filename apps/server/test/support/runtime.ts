import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import { Predicate } from "effect";
import { AgentRuntime } from "../../src/bots/runtime";
import type { RuntimeCallbacks } from "../../src/bots/runtime";
import { SOMA_TOKEN_ENV, SOMA_URL_ENV } from "../../src/providers/soma/client";
import { runtimeCallbacks } from "./runtime-callbacks";
import { startScriptedSomaServer } from "./scripted-soma";

const open = new Set<AgentRuntime>();
const tempDirs: Array<string> = [];

// Bun evaluates this module once per process, so this hook is registered only
// in the first test file that imports it. A file that deletes a runtime's data
// directory itself must call closeAgentRuntimes() first.
afterEach(closeAgentRuntimes);

export async function closeAgentRuntimes() {
  for (const runtime of open) {
    await runtime.close().catch(() => {});
  }
  open.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function agentRuntime(
  callbacks: Partial<RuntimeCallbacks> = {},
  options: { dataDir?: string } = {},
): AgentRuntime {
  let dataDir = options.dataDir;
  if (!dataDir) {
    dataDir = mkdtempSync(join(tmpdir(), "crumble-runtime-"));
    tempDirs.push(dataDir);
  }
  const runtime = new AgentRuntime(dataDir, runtimeCallbacks(callbacks));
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
  const keys = options.env === false ? [] : [SOMA_URL_ENV, SOMA_TOKEN_ENV];
  const previous = keys.map((key) => process.env[key]);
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
  if (Array.isArray(content)) {
    return content
      .flatMap((block: unknown) =>
        Predicate.hasProperty(block, "type") &&
        block.type === "text" &&
        Predicate.hasProperty(block, "text") &&
        Predicate.isString(block.text)
          ? [block.text]
          : [],
      )
      .join("\n");
  }
  return "";
}
