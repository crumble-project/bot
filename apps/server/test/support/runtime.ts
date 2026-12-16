import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { afterEach, test } from "bun:test";
import { Predicate } from "effect";
import type { AxonOptions } from "../../src/axon/engine";
import { startAxon } from "../../src/axon/rpc";
import type { AxonLaunch, AxonProcess, JsonObject } from "../../src/axon/rpc";
import { AgentRuntime } from "../../src/bots/runtime";
import type { RuntimeCallbacks } from "../../src/bots/runtime";
import { SOMA_TOKEN_ENV, SOMA_URL_ENV } from "../../src/providers/soma/client";
import { LOCAL_AXON_BIN } from "./local-axon-guest";
import { runtimeCallbacks } from "./runtime-callbacks";
import { startScriptedSomaServer } from "./scripted-soma";

// Tests that run turns need the Axon binary; without it they are skipped.
export const axonTest = existsSync(LOCAL_AXON_BIN) ? test : test.skip;

export const say = (text: string) => ({
  blocks: [{ type: "text", text }],
});

export const callTool = (
  callId: string,
  name: string,
  args: Record<string, JsonValue> = {},
) => ({ blocks: [{ type: "tool_call", call_id: callId, name, args }] });

export type ScriptedTurn = ReadonlyArray<JsonValue>;

export type AxonRequest = { method: string; params: JsonObject };

// The scripted model of each Axon process, so of each turn, is the next of
// `turns` (then a plain "ok"). `launches` holds what each process was given,
// the host prompt included, and `requests` what Crumble asked of it.
export function scriptedAxon(
  turns: Array<ScriptedTurn> = [],
  options: {
    settings?: Map<string, JsonValue>;
    onStart?: (axon: AxonProcess) => void | Promise<void>;
  } = {},
) {
  const settings = options.settings ?? new Map<string, JsonValue>();
  const launches: Array<AxonLaunch> = [];
  const requests: Array<Array<AxonRequest>> = [];
  const axon: AxonOptions = {
    bin: LOCAL_AXON_BIN,
    settings: {
      get: async (key) => settings.get(key),
      set: async (key, value) => {
        settings.set(key, value);
      },
    },
    scriptedModel: () => ({ replies: [say("ok")] }),
    start: async (launch) => {
      const replies = turns.shift() ?? [say("ok")];
      const scripted: AxonLaunch = {
        ...launch,
        config: { ...launch.config, scripted_model: { replies: [...replies] } },
      };
      launches.push(scripted);
      const seen: Array<AxonRequest> = [];
      requests.push(seen);
      const process = await startAxon(scripted);
      await options.onStart?.(process);

      const recorded: AxonProcess = {
        get sessionId() {
          return process.sessionId;
        },
        get state() {
          return process.state;
        },
        get exited() {
          return process.exited;
        },
        request: (method, params) => {
          seen.push({ method, params });
          return process.request(method, params);
        },
        onNotification: (listener) => process.onNotification(listener),
        finished: (operationId) => process.finished(operationId),
        shutdown: () => process.shutdown(),
        kill: () => process.kill(),
      };

      return recorded;
    },
  };

  return {
    axon,
    turns,
    settings,
    launches,
    requests,
    // The host prompt of each process, as one string.
    prompts: () => launches.map((launch) => JSON.stringify(launch.config)),
    // The client tools offered to each process.
    offered: () =>
      requests.map((each) =>
        each
          .filter((request) => request.method === "set_tools")
          .flatMap((request) =>
            Array.isArray(request.params["tools"])
              ? request.params["tools"].flatMap((tool: unknown) =>
                  Predicate.hasProperty(tool, "name") &&
                  Predicate.isString(tool.name)
                    ? [tool.name]
                    : [],
                )
              : [],
          ),
      ),
  };
}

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
