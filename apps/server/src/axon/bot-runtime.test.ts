import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Effect } from "effect";
import { AbortTracker } from "./abort-tracker";
import {
  AxonConversationSession,
  GUEST_WORKSPACE_BUILTINS,
  HOST_CORE_BUILTINS,
} from "./conversation-session";
import {
  buildGuestBridgeCommand,
  createWorkspaceToolHooks,
  syncWorkspaceShellEnv,
} from "./guest-bridge";
import { AxonRpcProtocolError } from "./rpc-client";
import type { RpcCoreEventNotification } from "./rpc-client";

import { canRunRealAxonTests, resolveRealAxonBin } from "./test-axon-bin";

const canRunAxon = canRunRealAxonTests();

let binaryDir = "";
let axonBin = "";
const tempDirs: Array<string> = [];
const openSessions: Array<AxonConversationSession> = [];
const openServers: Array<{ stop: (closeActiveConnections?: boolean) => void }> =
  [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function toolResultText(
  event: Extract<RpcCoreEventNotification, { kind: "tool_end" }>,
): string {
  const blocks = event.data.message?.blocks ?? [];
  return blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

async function openTrackedSession(
  options: Parameters<typeof AxonConversationSession.open>[0],
): Promise<AxonConversationSession> {
  const session = await AxonConversationSession.open(options);
  openSessions.push(session);
  return session;
}

function startScriptedSomaServer(options: {
  token: string;
  onStream?: (info: {
    turn: number;
    system: string;
    messages: Array<{
      role?: string;
      blocks?: Array<{ type?: string; text?: string }>;
    }>;
  }) => void;
  replies: Array<{
    blocks: Array<
      | { type: "text" | "thinking"; text: string }
      | {
          type: "tool_call";
          callId: string;
          name: string;
          args: Record<string, unknown>;
        }
    >;
  }>;
}): {
  url: string;
  seenAuthHeaders: Array<string | null>;
} {
  let turn = 0;
  const seenAuthHeaders: Array<string | null> = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      seenAuthHeaders.push(request.headers.get("authorization"));

      if (request.headers.get("authorization") !== `Bearer ${options.token}`) {
        return new Response(
          JSON.stringify({
            provider: false,
            kind: "auth",
            status: 401,
            retryAfterMs: 0,
            message: "Unauthorized",
          }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "Soma-Protocol": "2",
            },
          },
        );
      }

      if (url.pathname === "/v1/upstreams") {
        return new Response(JSON.stringify({ upstreams: ["local"] }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Soma-Protocol": "2",
          },
        });
      }

      if (url.pathname === "/v1/info") {
        return new Response(
          JSON.stringify({
            holdsConversation: false,
            models: [
              {
                id: "m",
                contextWindow: 128_000,
                thinking: ["off", "low"],
                input: ["text"],
                inputPrice: 0,
                outputPrice: 0,
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Soma-Protocol": "2",
            },
          },
        );
      }

      if (url.pathname === "/v1/stream") {
        turn += 1;
        const body = (await request.json()) as {
          request?: {
            system?: string;
            messages?: Array<{
              role?: string;
              blocks?: Array<{ type?: string; text?: string }>;
            }>;
          };
        };

        options.onStream?.({
          turn,
          system: body.request?.system ?? "",
          messages: body.request?.messages ?? [],
        });

        const reply = options.replies[turn - 1];
        if (!reply) {
          return new Response("Unexpected extra turn", { status: 500 });
        }

        const hasToolCall = reply.blocks.some(
          (block) => block.type === "tool_call",
        );

        const lines = [
          JSON.stringify({ stream: `s-${turn}` }),
          ...reply.blocks.map((block) =>
            JSON.stringify({
              delta: {
                kind: block.type,
                text: block.type === "tool_call" ? block.name : block.text,
              },
            }),
          ),
          JSON.stringify({
            done: true,
            message: {
              role: "assistant",
              blocks: reply.blocks,
              stopReason: hasToolCall ? "tool_calls" : "stop",
              usage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                reasoning: 0,
                cost: 0,
              },
            },
          }),
        ];

        return new Response(`${lines.join("\n")}\n`, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson",
            "Soma-Protocol": "2",
          },
        });
      }

      return new Response("Not found", { status: 404 });
    },
  });

  openServers.push(server);
  return { url: server.url.origin, seenAuthHeaders };
}

beforeAll(() => {
  if (!canRunAxon) {
    return;
  }
  const resolved = resolveRealAxonBin("axon-stageb-bin-");
  axonBin = resolved.axonBin;
  binaryDir = resolved.tempDir ?? "";
});

afterEach(async () => {
  while (openSessions.length > 0) {
    const session = openSessions.pop();
    if (session) {
      await session.close().catch(() => {});
    }
  }
  while (openServers.length > 0) {
    const server = openServers.pop();
    server?.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  if (binaryDir) {
    rmSync(binaryDir, { recursive: true, force: true });
  }
});

describe.skipIf(!canRunAxon)(
  "Stage B: AxonConversationSession + guest-bridge",
  () => {
    test("coding bot turn executes read, write, edit, bash, and nested codemode with BASH_ENV, keepAwake holds, sync on mutating tools only, and zero SOMA_TOKEN", async () => {
      const hostDir = makeTempDir("stageb-coding-host-");
      const guestDir = makeTempDir("stageb-coding-guest-");
      const storageDir = path.join(
        makeTempDir("stageb-coding-store-"),
        "conv-1",
      );
      const forbiddenHome = path.join(
        makeTempDir("stageb-coding-home-"),
        "axon",
      );
      writeFileSync(forbiddenHome, "poison", { mode: 0o600 });

      const shellEnvPath = path.join(hostDir, "crumble-shell.env");
      const syncRes = await syncWorkspaceShellEnv(
        (targetPath, content, mode) => {
          writeFileSync(targetPath, content, { mode });
        },
        {
          ACME_TOKEN: "crumble-placeholder-acme-1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "user.name",
          GIT_CONFIG_VALUE_0: "Ada Lovelace",
          SOMA_TOKEN: "must-strip-cred-soma-token",
          USER_KEY: "must-strip-user-key",
          SSH_PRIVATE_KEY:
            "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----",
        },
        {
          HTTPS_PROXY: "http://127.0.0.1:3128",
          NO_PROXY: "localhost,127.0.0.1",
          SOMA_URL: "http://must-strip-proxy-soma.invalid",
        },
        { filePath: shellEnvPath },
      );

      expect(syncRes.path).toBe(shellEnvPath);
      expect(syncRes.stripped.toSorted()).toEqual([
        "SOMA_TOKEN",
        "SOMA_URL",
        "SSH_PRIVATE_KEY",
        "USER_KEY",
      ]);
      expect(statSync(shellEnvPath).mode & 0o777).toBe(0o600);
      const writtenEnvFile = readFileSync(shellEnvPath, "utf8");
      expect(writtenEnvFile).not.toContain("SOMA_TOKEN");
      expect(writtenEnvFile).not.toContain("SOMA_URL");
      expect(writtenEnvFile).not.toContain("USER_KEY");
      expect(writtenEnvFile).not.toContain("SSH_PRIVATE_KEY");

      const isolatedSomaToken = "crumble-isolated-soma-token-stageb";
      const capturedSystems: Array<string> = [];
      const soma = startScriptedSomaServer({
        token: isolatedSomaToken,
        onStream: ({ system }) => {
          capturedSystems.push(system);
        },
        replies: [
          {
            blocks: [
              {
                type: "tool_call",
                callId: "c-write",
                name: "write",
                args: { path: "note.txt", content: "alpha\n" },
              },
            ],
          },
          {
            blocks: [
              {
                type: "tool_call",
                callId: "c-read",
                name: "read",
                args: { path: "note.txt" },
              },
            ],
          },
          {
            blocks: [
              {
                type: "tool_call",
                callId: "c-edit",
                name: "edit",
                args: {
                  path: "note.txt",
                  edits: [{ oldText: "alpha", newText: "beta" }],
                },
              },
            ],
          },
          {
            blocks: [
              {
                type: "tool_call",
                callId: "c-bash",
                name: "bash",
                args: {
                  command:
                    'cat note.txt && printf "ACME=%s\\nPROXY=%s\\nGIT=%s\\nSOMA=%s\\nUSER=%s\\n" "$ACME_TOKEN" "$HTTPS_PROXY" "$GIT_CONFIG_VALUE_0" "${SOMA_TOKEN:-UNSET}" "${USER_KEY:-UNSET}"',
                },
              },
            ],
          },
          {
            blocks: [
              {
                type: "tool_call",
                callId: "c-codemode",
                name: "codemode",
                args: {
                  code: [
                    'tools.write({"path": "nested.txt", "content": "from-codemode"})',
                    'r_read = tools.read({"path": "nested.txt"})',
                    'r_bash = tools.bash({"command": "env"})',
                    "print(r_read)",
                    "print(r_bash)",
                  ].join("\n"),
                },
              },
            ],
          },
          {
            blocks: [{ type: "text", text: "All coding steps completed." }],
          },
        ],
      });

      let activeHolds = 0;
      let totalAcquires = 0;
      let totalReleases = 0;
      let syncCount = 0;
      const timeline: Array<string> = [];

      const workspaces = {
        keepAwake: (agentId: string) => {
          expect(agentId).toBe("agent-coding-1");
          activeHolds += 1;
          totalAcquires += 1;
          timeline.push(`hold_acquire:${activeHolds}`);
          let released = false;
          return () => {
            if (released) {
              return;
            }
            released = true;
            activeHolds -= 1;
            totalReleases += 1;
            timeline.push(`hold_release:${activeHolds}`);
          };
        },
        sync: (agentId: string) =>
          Effect.sync(() => {
            expect(agentId).toBe("agent-coding-1");
            syncCount += 1;
            timeline.push(`sync:${syncCount}`);
          }),
      };

      const toolOutputs = new Map<string, string>();
      const session = await openTrackedSession({
        axonBin,
        conversationId: "conv-coding-1",
        agentId: "agent-coding-1",
        storageDir,
        cwd: hostDir,
        env: {
          AXON_HOME: forbiddenHome,
          SOMA_TOKEN: "parent-process-soma-leak",
          SOMA_URL: "http://parent-soma.invalid",
          USER_KEY: "parent-user-key-leak",
        },
        backend: {
          kind: "soma",
          soma: { endpoint: soma.url, token: isolatedSomaToken },
          models: ["local/m"],
          defaultModel: "local/m",
          defaultThinking: "off",
        },
        host: {
          system: "You are a Crumble coding bot.",
          sections: [
            { name: "memory", text: "Remember to test changes." },
            { name: "workspace", text: "Working directory is /workspace." },
          ],
        },
        guest: {
          shellEnvPath,
          cwd: guestDir,
        },
        workspaces,
        onEvent: (notification) => {
          if (notification.type === "event") {
            if (notification.kind === "tool_start") {
              timeline.push(
                `tool_start:${notification.data.call?.name ?? "unknown"}:holds=${activeHolds}`,
              );
            } else if (notification.kind === "tool_end") {
              const name = notification.data.call?.name ?? "unknown";
              timeline.push(`tool_end:${name}:holds=${activeHolds}`);
              toolOutputs.set(
                notification.data.call?.call_id ?? name,
                toolResultText(notification),
              );
            }
          }
        },
      });

      expect(existsSync(storageDir)).toBe(true);
      expect(session.hasGuest).toBe(true);
      expect([...session.builtins]).toEqual([
        ...HOST_CORE_BUILTINS,
        ...GUEST_WORKSPACE_BUILTINS,
      ]);

      const promptRes = await session.prompt({
        text: "Run all workspace tools",
        key: "coding-prompt-1",
      });
      if (!("operation_id" in promptRes)) {
        throw new Error("Expected operation_id");
      }

      const finished = await session.waitForOperationFinished(
        promptRes.operation_id,
      );
      expect(finished.outcome).toBe("completed");
      await session.waitForPendingSyncs();

      expect(readFileSync(path.join(guestDir, "note.txt"), "utf8")).toBe(
        "beta\n",
      );
      expect(readFileSync(path.join(guestDir, "nested.txt"), "utf8")).toBe(
        "from-codemode",
      );
      expect(existsSync(path.join(hostDir, "note.txt"))).toBe(false);
      expect(existsSync(path.join(hostDir, "nested.txt"))).toBe(false);

      const bashOut = toolOutputs.get("c-bash") ?? "";
      expect(bashOut).toContain("beta");
      expect(bashOut).toContain("ACME=crumble-placeholder-acme-1");
      expect(bashOut).toContain("PROXY=http://127.0.0.1:3128");
      expect(bashOut).toContain("GIT=Ada Lovelace");
      expect(bashOut).toContain("SOMA=UNSET");
      expect(bashOut).toContain("USER=UNSET");

      const codemodeOut = toolOutputs.get("c-codemode") ?? "";
      expect(codemodeOut).toContain("from-codemode");
      expect(codemodeOut).toContain("ACME_TOKEN=crumble-placeholder-acme-1");
      expect(codemodeOut).toContain("HTTPS_PROXY=http://127.0.0.1:3128");
      expect(codemodeOut).not.toContain("SOMA_TOKEN");
      expect(codemodeOut).not.toContain("SOMA_URL");
      expect(codemodeOut).not.toContain("USER_KEY");
      expect(codemodeOut).not.toContain("SSH_PRIVATE_KEY");
      expect(codemodeOut).not.toContain(isolatedSomaToken);
      expect(codemodeOut).not.toContain("parent-process-soma-leak");

      expect(activeHolds).toBe(0);
      expect(session.activeToolHolds()).toBe(0);
      expect(totalAcquires).toBe(totalReleases);
      expect(totalAcquires).toBe(8);
      expect(syncCount).toBe(5);

      const readEndIdx = timeline.findIndex((entry) =>
        entry.startsWith("tool_end:read:"),
      );
      const editStartIdx = timeline.findIndex((entry) =>
        entry.startsWith("tool_start:edit:"),
      );
      expect(readEndIdx).toBeGreaterThan(-1);
      expect(editStartIdx).toBeGreaterThan(readEndIdx);
      expect(
        timeline
          .slice(readEndIdx, editStartIdx)
          .some((entry) => entry.startsWith("sync:")),
      ).toBe(false);

      expect(capturedSystems[0]).toContain("You are a Crumble coding bot.");
      expect(capturedSystems[0]).toContain("Remember to test changes.");
      expect(capturedSystems[0]).toContain("Working directory is /workspace.");

      for (const authHeader of soma.seenAuthHeaders) {
        expect(authHeader).toBe(`Bearer ${isolatedSomaToken}`);
      }

      const exitInfo = await session.shutdown();
      expect(exitInfo.exitCode).toBe(0);
    }, 30_000);

    test("non-coding bot uses client tools with zero guest built-ins, refuses read/bash without guest, and supports MCP filtering, sections, steer, followUp, and appendEntry", async () => {
      const hostDir = makeTempDir("stageb-noncoding-host-");
      const storageDir = path.join(
        makeTempDir("stageb-noncoding-store-"),
        "conv-2",
      );

      const seenMcpAuths: Array<string | null> = [];
      const mcpServer = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
          const url = new URL(request.url);
          if (url.pathname !== "/mcp") {
            return new Response("Not found", { status: 404 });
          }
          seenMcpAuths.push(request.headers.get("authorization"));
          if (
            request.headers.get("authorization") !== "Bearer mcp-good-secret"
          ) {
            return new Response("Unauthorized", { status: 401 });
          }
          if (request.method === "DELETE") {
            return new Response(null, { status: 200 });
          }
          if (request.method !== "POST") {
            return new Response(null, { status: 405 });
          }
          const rpc = (await request.json()) as {
            id?: unknown;
            method?: string;
          };
          if (!rpc.method || rpc.id === undefined) {
            return new Response(null, { status: 202 });
          }
          if (rpc.method === "initialize") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  protocolVersion: "2025-11-25",
                  capabilities: { tools: {} },
                  serverInfo: { name: "crm", version: "1.0.0" },
                },
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  "MCP-Session-Id": "mcp-1",
                },
              },
            );
          }
          if (rpc.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { tools: [] },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {},
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      openServers.push(mcpServer);

      const trustedUrl = `${mcpServer.url.origin}/mcp`;
      const untrustedUrl = "http://127.0.0.1:9/untrusted";
      const untrustedSecret = "never-send-untrusted-mcp-token";
      const outgoingFrames: Array<string> = [];

      const seenSystems: Array<string> = [];
      const seenUserTexts: Array<Array<string>> = [];
      const seenToolTexts: Array<string> = [];

      const soma = startScriptedSomaServer({
        token: "noncoding-soma-token",
        onStream: ({ system, messages }) => {
          seenSystems.push(system);
          const users: Array<string> = [];
          for (const msg of messages) {
            if (msg.role === "user") {
              for (const block of msg.blocks ?? []) {
                if (block.type === "text" && block.text) {
                  users.push(block.text);
                }
              }
            } else if (msg.role === "tool") {
              for (const block of msg.blocks ?? []) {
                if (block.type === "text" && block.text) {
                  seenToolTexts.push(block.text);
                }
              }
            }
          }
          seenUserTexts.push(users);
        },
        replies: [
          {
            blocks: [
              {
                type: "tool_call",
                callId: "client-mem-1",
                name: "memory_lookup",
                args: { query: "tea" },
              },
            ],
          },
          { blocks: [{ type: "text", text: "First turn done." }] },
          { blocks: [{ type: "text", text: "Follow-up turn done." }] },
          { blocks: [{ type: "text", text: "Second turn done." }] },
        ],
      });

      let releaseMemoryLookup: (() => void) | undefined;
      const session = await openTrackedSession({
        axonBin,
        conversationId: "conv-noncoding-1",
        agentId: "agent-noncoding-1",
        storageDir,
        cwd: hostDir,
        backend: {
          kind: "soma",
          soma: { endpoint: soma.url, token: "noncoding-soma-token" },
          models: ["local/m"],
          defaultModel: "local/m",
          defaultThinking: "off",
        },
        host: {
          system: "You are a chat bot.",
          sections: [{ name: "memory", text: "MEM-INITIAL" }],
        },
        clientTools: [
          {
            name: "memory_lookup",
            description: "Search bot memory.",
            parameters: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
            read_only: true,
            execute: async (args) => {
              await new Promise<void>((resolve) => {
                releaseMemoryLookup = resolve;
              });
              return {
                content: [
                  {
                    type: "text",
                    text: `Lookup result for ${JSON.stringify(args)}`,
                  },
                ],
              };
            },
          },
        ],
        trustedMcpUrls: [trustedUrl],
        mcpServers: [
          { name: "bad", url: untrustedUrl, token: untrustedSecret },
          { name: "crm", url: trustedUrl, token: "mcp-good-secret" },
        ],
        onOutgoingFrame: (frame) => {
          outgoingFrames.push(JSON.stringify(frame));
        },
      });

      expect(session.hasGuest).toBe(false);
      expect([...session.builtins]).toEqual([...HOST_CORE_BUILTINS]);
      expect(session.builtins).not.toContain("read");
      expect(session.builtins).not.toContain("write");
      expect(session.builtins).not.toContain("edit");
      expect(session.builtins).not.toContain("bash");

      expect(session.mcpSyncResult?.applied).toEqual([
        { name: "crm", url: trustedUrl, token: "mcp-good-secret" },
      ]);
      expect(session.mcpSyncResult?.rejected.length).toBe(1);
      const wireLog = outgoingFrames.join("\n");
      expect(wireLog).not.toContain(untrustedUrl);
      expect(wireLog).not.toContain(untrustedSecret);

      for (const forbiddenTool of ["read", "bash"] as const) {
        let caught: unknown;
        try {
          await session.setTools({ builtins: [forbiddenTool], tools: [] });
        } catch (error: unknown) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(AxonRpcProtocolError);
        if (caught instanceof AxonRpcProtocolError) {
          expect(caught.code).toBe("invalid_params");
        }
      }

      const clientCallP = session.waitForNotification("client_tool_call");
      const op1 = await session.prompt({ text: "What tea do I like?" });
      if (!("operation_id" in op1)) {
        throw new Error("Expected operation_id");
      }
      await clientCallP;

      const liveState = await session.state();
      expect(liveState.running).toBe(true);
      expect(liveState.operation_id).toBe(op1.operation_id);

      await session.steer({
        operation_id: op1.operation_id,
        text: "Keep it short.",
      });
      await session.followUp({
        operation_id: op1.operation_id,
        text: "Also note caffeine.",
      });
      const appended = await session.appendEntry({
        kind: "bot_note",
        data: { from: "sam" },
        text: "Sam noted herbal tea.",
        key: "sam-note-1",
      });
      expect("operation_id" in appended).toBe(true);

      releaseMemoryLookup?.();
      const fin1 = await session.waitForOperationFinished(op1.operation_id);
      expect(fin1.outcome).toBe("completed");
      expect(seenToolTexts[0]).toContain("Lookup result");

      await session.setSections([{ name: "memory", text: "MEM-UPDATED" }]);
      const op2 = await session.prompt({ text: "Summarize" });
      if (!("operation_id" in op2)) {
        throw new Error("Expected operation_id");
      }
      const fin2 = await session.waitForOperationFinished(op2.operation_id);
      expect(fin2.outcome).toBe("completed");

      expect(seenSystems[0]).toContain("MEM-INITIAL");
      expect(seenSystems.at(-1)).toContain("MEM-UPDATED");
      expect(seenUserTexts.flat()).toContain("Keep it short.");
      expect(seenUserTexts.flat()).toContain("Also note caffeine.");
      expect(seenUserTexts.flat()).toContain("Sam noted herbal tea.");

      const page = await session.historyPage();
      expect(page.entries.length).toBeGreaterThanOrEqual(4);

      const exitInfo = await session.shutdown();
      expect(exitInfo.exitCode).toBe(0);
    }, 30_000);

    test("abort + --resume (interrupted: true) does not auto-continue, while SIGKILL crash + --resume allows continue", async () => {
      const workDir = makeTempDir("stageb-resume-work-");
      const metaDir = makeTempDir("stageb-resume-meta-");
      const storageAbort = path.join(
        makeTempDir("stageb-resume-s1-"),
        "conv-abort",
      );
      const storageCrash = path.join(
        makeTempDir("stageb-resume-s2-"),
        "conv-crash",
      );

      const tracker = new AbortTracker(metaDir);
      const convAbortId = "conv-abort-1";

      let releaseAbortWait: (() => void) | undefined;
      const sessionAbort1 = await openTrackedSession({
        axonBin,
        conversationId: convAbortId,
        agentId: "agent-abort-1",
        storageDir: storageAbort,
        cwd: workDir,
        abortTracker: tracker,
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "abort-wait-1",
                  name: "pause_tool",
                  args: {},
                },
              ],
            },
            {
              blocks: [
                { type: "text", text: "should never be auto-continued" },
              ],
            },
          ],
        },
        host: { system: "Abort resume test." },
        clientTools: [
          {
            name: "pause_tool",
            description: "Wait until aborted.",
            parameters: { type: "object", properties: {} },
            read_only: true,
            execute: async (_args, { signal }) => {
              await new Promise<void>((resolve) => {
                releaseAbortWait = resolve;
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              return { content: [{ type: "text", text: "aborted" }] };
            },
          },
        ],
      });

      const committedAbortP = sessionAbort1.waitForEvent("committed");
      const callAbortP = sessionAbort1.waitForNotification("client_tool_call");
      const opAbort = await sessionAbort1.prompt({ text: "Run then abort" });
      if (!("operation_id" in opAbort)) {
        throw new Error("Expected operation_id");
      }
      await committedAbortP;
      await callAbortP;

      await sessionAbort1.abort(opAbort.operation_id);
      const finAbort = await sessionAbort1.waitForOperationFinished(
        opAbort.operation_id,
      );
      expect(finAbort.outcome).toBe("aborted");
      releaseAbortWait?.();
      await sessionAbort1.shutdown();

      const trackerReloaded = new AbortTracker(metaDir);
      const sessionAbort2 = await openTrackedSession({
        axonBin,
        conversationId: convAbortId,
        agentId: "agent-abort-1",
        storageDir: storageAbort,
        cwd: workDir,
        resume: sessionAbort1.sessionId,
        abortTracker: trackerReloaded,
        autoContinue: true,
        backend: {
          kind: "scripted",
          replies: [
            { blocks: [{ type: "text", text: "explicit fresh turn" }] },
          ],
        },
        host: { system: "Abort resume test." },
      });

      expect(sessionAbort2.initialState.interrupted).toBe(true);
      expect(sessionAbort2.autoContinueOperation).toBeNull();
      expect(await sessionAbort2.shouldAutoContinue()).toBe(false);
      expect(await sessionAbort2.continue()).toBeNull();

      const opFresh = await sessionAbort2.prompt({ text: "Fresh user prompt" });
      if (!("operation_id" in opFresh)) {
        throw new Error("Expected operation_id");
      }
      const finFresh = await sessionAbort2.waitForOperationFinished(
        opFresh.operation_id,
      );
      expect(finFresh.outcome).toBe("completed");
      await sessionAbort2.shutdown();

      const convCrashId = "conv-crash-1";
      const sessionCrash1 = await openTrackedSession({
        axonBin,
        conversationId: convCrashId,
        agentId: "agent-crash-1",
        storageDir: storageCrash,
        cwd: workDir,
        abortTracker: trackerReloaded,
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "crash-wait-1",
                  name: "pause_tool",
                  args: {},
                },
              ],
            },
          ],
        },
        host: { system: "Crash resume test." },
        clientTools: [
          {
            name: "pause_tool",
            description: "Wait until SIGKILL.",
            parameters: { type: "object", properties: {} },
            read_only: true,
            execute: async (_args, { signal }) => {
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              return { content: [{ type: "text", text: "never" }] };
            },
          },
        ],
      });

      const committedCrashP = sessionCrash1.waitForEvent("committed");
      const callCrashP = sessionCrash1.waitForNotification("client_tool_call");
      await sessionCrash1.prompt({
        text: "Run until SIGKILL",
        key: "crash-prompt-1",
      });
      await committedCrashP;
      await callCrashP;

      process.kill(sessionCrash1.pid, "SIGKILL");
      await sessionCrash1.waitForExit();

      const trackerAfterCrash = new AbortTracker(metaDir);
      const sessionCrash2 = await openTrackedSession({
        axonBin,
        conversationId: convCrashId,
        agentId: "agent-crash-1",
        storageDir: storageCrash,
        cwd: workDir,
        resume: sessionCrash1.sessionId,
        abortTracker: trackerAfterCrash,
        backend: {
          kind: "scripted",
          replies: [
            { blocks: [{ type: "text", text: "recovered from crash" }] },
          ],
        },
        host: { system: "Crash resume test." },
      });

      expect(sessionCrash2.initialState.interrupted).toBe(true);
      expect(await sessionCrash2.shouldAutoContinue()).toBe(true);

      const contOp = await sessionCrash2.continue();
      expect(contOp).not.toBeNull();
      if (!contOp) {
        throw new Error("Expected continuation operation");
      }
      const finCont = await sessionCrash2.waitForOperationFinished(
        contOp.operation_id,
      );
      expect(finCont.outcome).toBe("completed");

      const history = await sessionCrash2.historyPage();
      expect(
        history.entries.some(
          (entry) =>
            entry.message?.role === "assistant" &&
            entry.message.blocks.some(
              (block) =>
                block.type === "text" && block.text === "recovered from crash",
            ),
        ),
      ).toBe(true);

      await sessionCrash2.shutdown();
    }, 30_000);

    test("legacy .sqlite read-only archive access leaves source .sqlite SHA-256 unchanged and guest-bridge hooks clean up on disconnect", async () => {
      const workDir = makeTempDir("stageb-archive-work-");
      const agentsDir = makeTempDir("stageb-archive-agents-");
      const storageDir = path.join(
        makeTempDir("stageb-archive-store-"),
        "conv",
      );
      const agentId = "legacy-bot-42";
      const legacyDbPath = path.join(agentsDir, `${agentId}.sqlite`);

      const storage = await openNodeSqliteStorage(legacyDbPath);
      const rootConvId = await storage.mintId<ConversationId>();
      const e1 = await storage.mintId<EntryId>();
      const e2 = await storage.mintId<EntryId>();
      const forkConvId = await storage.mintId<ConversationId>();
      const e3 = await storage.mintId<EntryId>();

      await storage.commit(
        [
          { type: "conversation", value: { id: rootConvId } },
          {
            type: "entry",
            value: {
              id: e1,
              conversationId: rootConvId,
              kind: "crumble.message",
              data: { text: "Pre-cutover user message" },
            },
          },
          {
            type: "entry",
            value: {
              id: e2,
              conversationId: rootConvId,
              kind: "pi.assistant",
              model: [
                {
                  role: "assistant",
                  content: [
                    { type: "text", text: "Pre-cutover assistant reply" },
                  ],
                  api: "soma",
                  provider: "soma",
                  model: "m",
                  usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: {
                      input: 0,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      total: 0,
                    },
                  },
                  stopReason: "stop",
                  timestamp: 2,
                },
              ],
            },
          },
          {
            type: "conversation",
            value: {
              id: forkConvId,
              parent: { conversationId: rootConvId, at: e1 },
            },
          },
          {
            type: "entry",
            value: {
              id: e3,
              conversationId: forkConvId,
              kind: "crumble.message",
              data: { text: "Pre-cutover fork entry" },
            },
          },
        ],
        {} as never,
      );
      await storage.close({} as never);

      expect(readdirSync(agentsDir).toSorted()).toEqual([`${agentId}.sqlite`]);
      const initialSha = sha256File(legacyDbPath);

      const session = await openTrackedSession({
        axonBin,
        conversationId: "axon-conv-1",
        agentId,
        storageDir,
        agentsDir,
        cwd: workDir,
        backend: {
          kind: "scripted",
          replies: [{ blocks: [{ type: "text", text: "new axon turn" }] }],
        },
        host: { system: "Archive check." },
      });

      expect(session.hasLegacyArchive()).toBe(true);
      expect(session.legacyArchivePath).toBe(path.resolve(legacyDbPath));

      chmodSync(agentsDir, 0o555);
      try {
        const conversations = session.listLegacyConversations();
        expect(conversations.length).toBe(2);

        const rootHistory = session.readLegacyHistory({ order: "ascending" });
        expect(rootHistory.entries.map((entry) => entry.id)).toEqual([
          Number(e1),
          Number(e2),
        ]);
        expect(rootHistory.entries[0]?.data).toEqual({
          text: "Pre-cutover user message",
        });

        const forkHistory = session.readLegacyHistory({
          legacyConversationId: Number(forkConvId),
          order: "ascending",
          includeForkAncestors: true,
        });
        expect(forkHistory.entries.map((entry) => entry.id)).toEqual([
          Number(e1),
          Number(e3),
        ]);
      } finally {
        chmodSync(agentsDir, 0o700);
      }

      expect(readdirSync(agentsDir).toSorted()).toEqual([`${agentId}.sqlite`]);
      expect(sha256File(legacyDbPath)).toBe(initialSha);

      const axonHistory = await session.historyPage();
      expect(axonHistory.entries).toEqual([]);
      await session.shutdown();

      let holds = 0;
      let syncs = 0;
      const hooks = createWorkspaceToolHooks(
        {
          keepAwake: () => {
            holds += 1;
            let released = false;
            return () => {
              if (!released) {
                released = true;
                holds -= 1;
              }
            };
          },
          sync: () =>
            Effect.sync(() => {
              syncs += 1;
            }),
        },
        agentId,
      );

      hooks.onToolStart({
        call: { type: "tool_call", call_id: "h1", name: "bash", args: {} },
        parent_call_id: "",
      });
      hooks.onToolStart({
        call: { type: "tool_call", call_id: "h2", name: "read", args: {} },
        parent_call_id: "",
      });
      expect(holds).toBe(2);

      hooks.onToolEnd({
        call: { type: "tool_call", call_id: "h2", name: "read", args: {} },
        parent_call_id: "",
        message: null,
        elapsed_ms: 1,
        read: true,
      });
      await hooks.waitForPendingSyncs();
      expect(holds).toBe(1);
      expect(syncs).toBe(0);

      hooks.onOperationFinished();
      expect(holds).toBe(0);

      expect(
        buildGuestBridgeCommand({
          axonBin: "/usr/local/bin/axon",
        }),
      ).toEqual([
        "/usr/bin/env",
        "BASH_ENV=/run/crumble-shell.env",
        "/usr/local/bin/axon",
        "guest",
      ]);

      expect(
        buildGuestBridgeCommand({
          relaySocketPath: "/tmp/relay.sock",
          daemonArgs: ["guest"],
        }),
      ).toEqual([
        "/usr/bin/env",
        "BASH_ENV=/run/crumble-shell.env",
        process.execPath,
        expect.stringContaining("workspace-bridge.ts"),
        "/tmp/relay.sock",
        "guest",
      ]);

      expect(() => buildGuestBridgeCommand({ bridgeCommand: [] })).toThrow();

      let abortGuestHolds = 0;
      const abortGuestDir = makeTempDir("stageb-abort-guest-");
      const abortStorage = path.join(
        makeTempDir("stageb-abort-guest-store-"),
        "conv",
      );
      const abortGuestSession = await openTrackedSession({
        axonBin,
        conversationId: "conv-guest-abort",
        agentId: "agent-guest-abort",
        storageDir: abortStorage,
        cwd: workDir,
        backend: {
          kind: "scripted",
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "slow-bash-1",
                  name: "bash",
                  args: { command: "echo started; exec sleep 30" },
                },
              ],
            },
          ],
        },
        host: { system: "Guest abort hold test." },
        guest: { cwd: abortGuestDir },
        workspaces: {
          keepAwake: () => {
            abortGuestHolds += 1;
            let released = false;
            return () => {
              if (!released) {
                released = true;
                abortGuestHolds -= 1;
              }
            };
          },
          sync: () => Effect.void,
        },
      });

      const toolStartP = abortGuestSession.waitForEvent("tool_start");
      const slowOp = await abortGuestSession.prompt({ text: "Run slow bash" });
      if (!("operation_id" in slowOp)) {
        throw new Error("Expected operation_id");
      }
      await toolStartP;
      expect(abortGuestHolds).toBe(1);

      await abortGuestSession.abort(slowOp.operation_id);
      const slowFin = await abortGuestSession.waitForOperationFinished(
        slowOp.operation_id,
      );
      expect(slowFin.outcome).toBe("aborted");
      expect(abortGuestHolds).toBe(0);
      expect(abortGuestSession.activeToolHolds()).toBe(0);
      await abortGuestSession.shutdown();
    }, 30_000);
  },
);
