import { Database } from "bun:sqlite";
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
import { AbortTracker } from "./abort-tracker";
import {
  filterTrustedMcpServers,
  isTrustedMcpUrl,
  normalizeMcpUrl,
} from "./mcp-guard";
import {
  AxonRpcClient,
  AxonRpcProtocolError,
  type RpcCoreEventNotification,
} from "./rpc-client";
import {
  buildGuestShellEnv,
  formatGuestShellEnv,
  writeGuestShellEnv,
} from "./shell-env";
import { listConversations, readEntries } from "./sqlite-archive";
import { prepareConversationStorage } from "./storage";

const AXON_REPO_DIR = "/Users/leonhardbreuer/Developer/axon";

let binaryDir = "";
let axonBin = "";
const tempDirs: Array<string> = [];
const openClients: Array<AxonRpcClient> = [];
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ESRCH"
    ) {
      return false;
    }
    throw error;
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function readPids(pidFile: string): Array<number> {
  if (!existsSync(pidFile)) {
    return [];
  }
  const content = readFileSync(pidFile, "utf8");
  if (!content.endsWith("\n")) {
    return [];
  }
  return content
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((line) => Number(line))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

async function waitForPidCount(
  pidFile: string,
  count: number,
  timeoutMs = 10_000,
): Promise<Array<number>> {
  let pids: Array<number> = [];
  await waitForCondition(
    () => {
      pids = readPids(pidFile);
      return pids.length >= count;
    },
    timeoutMs,
    `${count} pids in ${pidFile}`,
  );
  return pids;
}

async function waitForProcessExit(
  pid: number,
  timeoutMs = 10_000,
): Promise<void> {
  await waitForCondition(
    () => !isPidAlive(pid),
    timeoutMs,
    `process ${pid} to exit`,
  );
}

function writeExecutableScript(filePath: string, content: string): string {
  writeFileSync(filePath, content, { mode: 0o700 });
  chmodSync(filePath, 0o700);
  return filePath;
}

function spawnClient(
  opts: Parameters<typeof AxonRpcClient.spawn>[0],
): AxonRpcClient {
  const client = AxonRpcClient.spawn(opts);
  openClients.push(client);
  return client;
}

function toolResultText(
  event: Extract<RpcCoreEventNotification, { kind: "tool_end" }>,
): string {
  const blocks = event.data.message?.blocks ?? [];
  return blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

beforeAll(() => {
  binaryDir = mkdtempSync(path.join(tmpdir(), "axon-bin-"));
  axonBin = path.join(binaryDir, "axon");
  const build = Bun.spawnSync(["go", "build", "-o", axonBin, "./cmd/axon"], {
    cwd: AXON_REPO_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) {
    throw new Error(`Failed to build axon binary: ${build.stderr.toString()}`);
  }
});

afterEach(async () => {
  while (openClients.length > 0) {
    const client = openClients.pop();
    if (client) {
      await client.close().catch(() => {});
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

describe("axon runtime stage A", () => {
  test("Acceptance Test 7: isolated Soma config stays on host and guest env sees zero SOMA_TOKEN or user key", async () => {
    const workDir = makeTempDir("axon-t7-work-");
    const storageDir = path.join(makeTempDir("axon-t7-store-"), "conv-7");
    const forbiddenHome = path.join(makeTempDir("axon-t7-home-"), "forbidden");
    writeFileSync(forbiddenHome, "poison", { mode: 0o600 });
    await prepareConversationStorage(storageDir);

    const isolatedToken = "crumble-isolated-soma-token-test7";
    const leakedParentToken = "parent-process-soma-leak-should-strip";
    const seenAuthHeaders: Array<string | null> = [];
    const capturedModelToolOutputs: Array<string> = [];
    let streamCalls = 0;

    const somaServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        seenAuthHeaders.push(request.headers.get("authorization"));

        if (
          request.headers.get("authorization") !== `Bearer ${isolatedToken}`
        ) {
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
          streamCalls += 1;
          const body = (await request.json()) as {
            request?: {
              messages?: Array<{
                role?: string;
                blocks?: Array<{ type?: string; text?: string }>;
              }>;
            };
          };

          if (streamCalls === 1) {
            const lines = [
              JSON.stringify({ stream: "s-1" }),
              JSON.stringify({
                delta: { kind: "tool_call", text: "bash" },
              }),
              JSON.stringify({
                done: true,
                message: {
                  role: "assistant",
                  blocks: [
                    {
                      type: "tool_call",
                      callId: "call-env-1",
                      name: "bash",
                      args: { command: "env" },
                    },
                  ],
                  stopReason: "tool_calls",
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

          for (const msg of body.request?.messages ?? []) {
            if (msg.role === "tool") {
              for (const block of msg.blocks ?? []) {
                if (block.type === "text" && block.text) {
                  capturedModelToolOutputs.push(block.text);
                }
              }
            }
          }

          const lines = [
            JSON.stringify({ stream: "s-2" }),
            JSON.stringify({
              delta: { kind: "text", text: "env checked" },
            }),
            JSON.stringify({
              done: true,
              message: {
                role: "assistant",
                blocks: [{ type: "text", text: "env checked" }],
                stopReason: "stop",
                usage: {
                  input: 12,
                  output: 4,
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
    openServers.push(somaServer);

    const toolEndOutputs: Array<string> = [];
    const client = spawnClient({
      axonBin,
      cwd: workDir,
      env: {
        AXON_HOME: forbiddenHome,
        SOMA_TOKEN: leakedParentToken,
        SOMA_URL: "http://leaked.invalid",
        SOMA_HOST: "leaked.invalid",
        SSH_PRIVATE_KEY:
          "-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key\n-----END OPENSSH PRIVATE KEY-----",
      },
      onEvent: (notification) => {
        if (notification.type === "event" && notification.kind === "tool_end") {
          toolEndOutputs.push(toolResultText(notification));
        }
      },
    });

    const hello = await client.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        soma: {
          endpoint: somaServer.url.origin,
          token: isolatedToken,
        },
        models: ["local/m"],
        default_model: "local/m",
        default_thinking: "off",
        host: { system: "You are a Crumble test bot." },
        guest: { command: [axonBin, "guest"] },
      },
    });

    expect(hello.state.model).toBe("local/m");

    await client.setTools({
      builtins: ["bash"],
      tools: [],
    });

    const promptRes = await client.prompt({ text: "Run env in guest" });
    expect("operation_id" in promptRes).toBe(true);
    if ("operation_id" in promptRes) {
      const finished = await client.waitForOperationFinished(
        promptRes.operation_id,
      );
      expect(finished.outcome).toBe("completed");
    }

    await client.close();

    expect(seenAuthHeaders.length).toBeGreaterThanOrEqual(4);
    for (const authHeader of seenAuthHeaders) {
      expect(authHeader).toBe(`Bearer ${isolatedToken}`);
    }

    const envOutput = toolEndOutputs.join("\n");
    expect(envOutput.length).toBeGreaterThan(0);
    expect(capturedModelToolOutputs.join("\n")).toBe(envOutput);
    expect(envOutput).not.toContain("SOMA_TOKEN");
    expect(envOutput).not.toContain("SOMA_URL");
    expect(envOutput).not.toContain("SOMA_HOST");
    expect(envOutput).not.toContain(isolatedToken);
    expect(envOutput).not.toContain(leakedParentToken);
    expect(envOutput).not.toContain("SSH_PRIVATE_KEY");
    expect(envOutput).not.toContain("BEGIN OPENSSH PRIVATE KEY");
  }, 30_000);

  test("Acceptance Test 10: bridge cleanup leaves zero lingering processes across disconnect, abort, silent bridge, SIGTERM, and close", async () => {
    const hostDir = makeTempDir("axon-t10-host-");
    const guestDir = makeTempDir("axon-t10-guest-");
    const bridgePidsFile = path.join(guestDir, "bridge.pids");

    const bridgeScript = writeExecutableScript(
      path.join(hostDir, "bridge.sh"),
      `#!/bin/sh
echo $$ >> "${bridgePidsFile}"
cd "${guestDir}"
exec "${axonBin}" guest
`,
    );

    const store1 = path.join(makeTempDir("axon-t10-store1-"), "s1");
    await prepareConversationStorage(store1);
    const client1 = spawnClient({
      axonBin,
      cwd: hostDir,
    });

    await client1.hello({
      version: 1,
      config: {
        storage_dir: store1,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "disc-1",
                  name: "bash",
                  args: {
                    command: "echo direct > ran.txt; kill -9 $PPID; sleep 5",
                  },
                },
              ],
            },
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "rec-1",
                  name: "bash",
                  args: { command: "echo recovered > recovered.txt" },
                },
              ],
            },
            { blocks: [{ type: "text", text: "recovered after disconnect" }] },
          ],
        },
        host: { system: "Bridge disconnect test." },
        guest: { command: [bridgeScript] },
      },
    });
    await client1.setTools({ builtins: ["bash"], tools: [] });

    const discEvents: Array<string> = [];
    client1.onNotification((notification) => {
      if (notification.type === "event" && notification.kind === "tool_end") {
        discEvents.push(toolResultText(notification));
      }
    });

    const opDisc = await client1.prompt({ text: "disconnect then recover" });
    if (!("operation_id" in opDisc)) {
      throw new Error("Expected operation_id");
    }
    const finDisc = await client1.waitForOperationFinished(opDisc.operation_id);
    expect(finDisc.outcome).toBe("completed");
    expect(discEvents[0]).toContain("Workspace disconnected during the call");
    expect(readFileSync(path.join(guestDir, "recovered.txt"), "utf8")).toBe(
      "recovered\n",
    );

    const bridgePids1 = await waitForPidCount(bridgePidsFile, 2);
    expect(bridgePids1.length).toBe(2);
    await waitForProcessExit(bridgePids1[0]!);

    await client1.close();
    for (const pid of bridgePids1) {
      await waitForProcessExit(pid);
    }

    const store2 = path.join(makeTempDir("axon-t10-store2-"), "s2");
    await prepareConversationStorage(store2);
    const abortBridgePids = path.join(guestDir, "abort-bridge.pids");
    const abortBridgeScript = writeExecutableScript(
      path.join(hostDir, "abort-bridge.sh"),
      `#!/bin/sh
echo $$ >> "${abortBridgePids}"
cd "${guestDir}"
exec "${axonBin}" guest
`,
    );

    const client2 = spawnClient({ axonBin, cwd: hostDir });
    await client2.hello({
      version: 1,
      config: {
        storage_dir: store2,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "abort-cmd-1",
                  name: "bash",
                  args: { command: "echo $$ > abort_cmd.pid; exec sleep 30" },
                },
              ],
            },
          ],
        },
        host: { system: "Bridge abort test." },
        guest: { command: [abortBridgeScript] },
      },
    });
    await client2.setTools({ builtins: ["bash"], tools: [] });

    const opAbort = await client2.prompt({ text: "run slow command" });
    if (!("operation_id" in opAbort)) {
      throw new Error("Expected operation_id");
    }
    const cmdPids = await waitForPidCount(
      path.join(guestDir, "abort_cmd.pid"),
      1,
    );
    const cmdPid = cmdPids[0]!;
    expect(isPidAlive(cmdPid)).toBe(true);

    await client2.abort(opAbort.operation_id);
    const finAbort = await client2.waitForOperationFinished(
      opAbort.operation_id,
    );
    expect(finAbort.outcome).toBe("aborted");
    await waitForProcessExit(cmdPid);

    await client2.close();
    for (const pid of readPids(abortBridgePids)) {
      await waitForProcessExit(pid);
    }

    const store3 = path.join(makeTempDir("axon-t10-store3-"), "s3");
    await prepareConversationStorage(store3);
    const silentPidsFile = path.join(guestDir, "silent.pids");
    const silentBridgeScript = writeExecutableScript(
      path.join(hostDir, "silent-bridge.sh"),
      `#!/bin/sh
echo $$ >> "${silentPidsFile}"
exec sleep 30
`,
    );

    const client3 = spawnClient({ axonBin, cwd: hostDir });
    await client3.hello({
      version: 1,
      config: {
        storage_dir: store3,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "silent-1",
                  name: "bash",
                  args: { command: "true" },
                },
              ],
            },
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "silent-2",
                  name: "bash",
                  args: { command: "true" },
                },
              ],
            },
          ],
        },
        host: { system: "Silent bridge test." },
        guest: { command: [silentBridgeScript] },
      },
    });
    await client3.setTools({ builtins: ["bash"], tools: [] });

    const opSilent1 = await client3.prompt({ text: "first silent" });
    if (!("operation_id" in opSilent1)) {
      throw new Error("Expected operation_id");
    }
    const silent1Pids = await waitForPidCount(silentPidsFile, 1);
    await client3.abort(opSilent1.operation_id);
    const finSilent1 = await client3.waitForOperationFinished(
      opSilent1.operation_id,
    );
    expect(finSilent1.outcome).toBe("aborted");
    await waitForProcessExit(silent1Pids[0]!);

    const opSilent2 = await client3.prompt({ text: "second silent" });
    expect("operation_id" in opSilent2).toBe(true);
    const silent2Pids = await waitForPidCount(silentPidsFile, 2);
    expect(silent2Pids[1]).not.toBe(silent1Pids[0]);
    await client3.close();
    await waitForProcessExit(silent2Pids[1]!);

    const store4 = path.join(makeTempDir("axon-t10-store4-"), "s4");
    await prepareConversationStorage(store4);
    const termBridgePids = path.join(guestDir, "term-bridge.pids");
    const termBridgeScript = writeExecutableScript(
      path.join(hostDir, "term-bridge.sh"),
      `#!/bin/sh
echo $$ >> "${termBridgePids}"
cd "${guestDir}"
exec "${axonBin}" guest
`,
    );

    const client4 = spawnClient({ axonBin, cwd: hostDir });
    await client4.hello({
      version: 1,
      config: {
        storage_dir: store4,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "term-1",
                  name: "bash",
                  args: { command: "echo $$ > term_cmd.pid; exec sleep 30" },
                },
              ],
            },
          ],
        },
        host: { system: "SIGTERM test." },
        guest: { command: [termBridgeScript] },
      },
    });
    await client4.setTools({ builtins: ["bash"], tools: [] });

    await client4.prompt({ text: "run until sigterm" });
    const termCmdPids = await waitForPidCount(
      path.join(guestDir, "term_cmd.pid"),
      1,
    );
    const termBridgeList = await waitForPidCount(termBridgePids, 1);
    const rpcPid4 = client4.pid;

    process.kill(rpcPid4, "SIGTERM");
    const exitInfo4 = await client4.waitForExit();
    expect(
      exitInfo4.exitCode === 128 + 15 || exitInfo4.signalCode === "SIGTERM",
    ).toBe(true);

    await waitForProcessExit(rpcPid4);
    await waitForProcessExit(termBridgeList[0]!);
    await waitForProcessExit(termCmdPids[0]!);

    const store5 = path.join(makeTempDir("axon-t10-store5-"), "s5");
    await prepareConversationStorage(store5);
    const client5 = spawnClient({ axonBin, cwd: hostDir });
    await client5.hello({
      version: 1,
      config: {
        storage_dir: store5,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "after-term",
                  name: "bash",
                  args: { command: "echo fresh-ok" },
                },
              ],
            },
            { blocks: [{ type: "text", text: "done" }] },
          ],
        },
        host: { system: "Fresh bridge after SIGTERM." },
        guest: { command: [termBridgeScript] },
      },
    });
    await client5.setTools({ builtins: ["bash"], tools: [] });
    const op5 = await client5.prompt({ text: "fresh call" });
    if (!("operation_id" in op5)) {
      throw new Error("Expected operation_id");
    }
    const fin5 = await client5.waitForOperationFinished(op5.operation_id);
    expect(fin5.outcome).toBe("completed");
    const afterTermBridges = await waitForPidCount(termBridgePids, 2);
    expect(afterTermBridges.length).toBe(2);
    await client5.close();
    await waitForProcessExit(afterTermBridges[1]!);
  }, 30_000);

  test("Acceptance Test 11: keepAwake holds span tool_start to tool_end and sync triggers on write, edit, bash only (not read)", async () => {
    const hostDir = makeTempDir("axon-t11-host-");
    const guestDir = makeTempDir("axon-t11-guest-");
    const storageDir = path.join(makeTempDir("axon-t11-store-"), "conv-11");
    await prepareConversationStorage(storageDir);

    const bridgeScript = writeExecutableScript(
      path.join(hostDir, "bridge.sh"),
      `#!/bin/sh
cd "${guestDir}"
exec "${axonBin}" guest
`,
    );

    let activeHolds = 0;
    let peakHolds = 0;
    let totalAcquires = 0;
    let totalReleases = 0;
    let syncCount = 0;
    const timeline: Array<string> = [];

    const client = spawnClient({
      axonBin,
      cwd: hostDir,
      workspace: {
        keepAwake: () => {
          activeHolds += 1;
          totalAcquires += 1;
          peakHolds = Math.max(peakHolds, activeHolds);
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
        sync: async () => {
          syncCount += 1;
          timeline.push(`sync:${syncCount}`);
        },
      },
      onEvent: (notification) => {
        if (notification.type === "event") {
          if (notification.kind === "tool_start") {
            timeline.push(
              `tool_start:${notification.data.call?.name ?? "unknown"}:holds=${activeHolds}`,
            );
          } else if (notification.kind === "tool_end") {
            timeline.push(
              `tool_end:${notification.data.call?.name ?? "unknown"}:holds=${activeHolds}`,
            );
          }
        }
      },
    });

    await client.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "c-write",
                  name: "write",
                  args: { path: "note.txt", content: "alpha\n" },
                },
              ],
            },
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "c-read",
                  name: "read",
                  args: { path: "note.txt" },
                },
              ],
            },
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "c-edit",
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
                  call_id: "c-bash",
                  name: "bash",
                  args: { command: "cat note.txt" },
                },
              ],
            },
            { blocks: [{ type: "text", text: "finished all four tools" }] },
          ],
        },
        host: { system: "Hold and sync test." },
        guest: { command: [bridgeScript] },
      },
    });

    await client.setTools({
      builtins: ["read", "write", "edit", "bash"],
      tools: [],
    });

    const op = await client.prompt({ text: "Exercise guest tools" });
    if (!("operation_id" in op)) {
      throw new Error("Expected operation_id");
    }
    const fin = await client.waitForOperationFinished(op.operation_id);
    expect(fin.outcome).toBe("completed");
    await client.waitForPendingSyncs();

    expect(totalAcquires).toBe(4);
    expect(totalReleases).toBe(4);
    expect(activeHolds).toBe(0);
    expect(peakHolds).toBeGreaterThanOrEqual(1);
    expect(syncCount).toBe(3);

    const readEndIdx = timeline.findIndex((entry) =>
      entry.startsWith("tool_end:read:"),
    );
    const editStartIdx = timeline.findIndex((entry) =>
      entry.startsWith("tool_start:edit:"),
    );
    expect(readEndIdx).toBeGreaterThan(-1);
    expect(editStartIdx).toBeGreaterThan(readEndIdx);
    const betweenReadAndEdit = timeline.slice(readEndIdx, editStartIdx);
    expect(betweenReadAndEdit.some((entry) => entry.startsWith("sync:"))).toBe(
      false,
    );

    await client.close();
    expect(activeHolds).toBe(0);
  }, 30_000);

  test("Acceptance Test 12: BASH_ENV delivers proxyEnv, credentials, and git config without SOMA_TOKEN and updates live without restart", async () => {
    const hostDir = makeTempDir("axon-t12-host-");
    const guestDir = makeTempDir("axon-t12-guest-");
    const storageDir = path.join(makeTempDir("axon-t12-store-"), "conv-12");
    await prepareConversationStorage(storageDir);

    const shellEnvFile = path.join(hostDir, "crumble-shell.env");
    const bridgePidsFile = path.join(guestDir, "env-bridge.pids");

    const mergedInitial = buildGuestShellEnv({
      proxyEnv: {
        HTTPS_PROXY: "http://127.0.0.1:3128",
        https_proxy: "http://127.0.0.1:3128",
        NO_PROXY: "localhost,127.0.0.1",
      },
      credentialsEnv: {
        ACME_TOKEN: "crumble-credential-acme-v1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Ada Lovelace",
        SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      },
      extraEnv: {
        SOMA_TOKEN: "must-never-reach-guest",
        SOMA_URL: "https://soma.must.not.leak",
        SOMA_HOST: "soma.must.not.leak",
        SSH_PRIVATE_KEY:
          "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----",
        CUSTOM_VALUE_WITH_PEM:
          "-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----",
      },
    });

    expect(mergedInitial.stripped.toSorted()).toEqual([
      "CUSTOM_VALUE_WITH_PEM",
      "SOMA_HOST",
      "SOMA_TOKEN",
      "SOMA_URL",
      "SSH_PRIVATE_KEY",
    ]);

    const writeRes1 = await writeGuestShellEnv(shellEnvFile, mergedInitial.env);
    expect(statSync(writeRes1.path).mode & 0o777).toBe(0o600);
    const fileContent1 = readFileSync(shellEnvFile, "utf8");
    expect(fileContent1).not.toContain("SOMA_TOKEN");
    expect(fileContent1).not.toContain("SOMA_URL");
    expect(fileContent1).not.toContain("SOMA_HOST");
    expect(fileContent1).not.toContain("PRIVATE KEY");

    expect(() =>
      formatGuestShellEnv({ "BAD;NAME": "1" }, { rejectForbidden: false }),
    ).toThrow();

    const bridgeScript = writeExecutableScript(
      path.join(hostDir, "env-bridge.sh"),
      `#!/bin/sh
echo $$ >> "${bridgePidsFile}"
cd "${guestDir}"
export BASH_ENV="${shellEnvFile}"
exec "${axonBin}" guest
`,
    );

    const toolOutputs: Array<string> = [];
    const client = spawnClient({
      axonBin,
      cwd: hostDir,
      env: {
        SOMA_TOKEN: "host-process-soma-token",
        SOMA_URL: "http://host-soma.invalid",
        SOMA_HOST: "host-soma.invalid",
      },
      onEvent: (notification) => {
        if (notification.type === "event" && notification.kind === "tool_end") {
          toolOutputs.push(toolResultText(notification));
        }
      },
    });

    await client.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "env-check-1",
                  name: "bash",
                  args: {
                    command:
                      'printf "HTTPS_PROXY=%s\\nACME_TOKEN=%s\\nGIT_CONFIG_COUNT=%s\\nGIT_CONFIG_KEY_0=%s\\nGIT_CONFIG_VALUE_0=%s\\nSOMA_TOKEN=%s\\nSOMA_URL=%s\\nSOMA_HOST=%s\\n" "$HTTPS_PROXY" "$ACME_TOKEN" "$GIT_CONFIG_COUNT" "$GIT_CONFIG_KEY_0" "$GIT_CONFIG_VALUE_0" "${SOMA_TOKEN:-UNSET}" "${SOMA_URL:-UNSET}" "${SOMA_HOST:-UNSET}"',
                  },
                },
              ],
            },
            { blocks: [{ type: "text", text: "first checked" }] },
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "env-check-2",
                  name: "bash",
                  args: {
                    command:
                      'printf "ACME_TOKEN=%s\\nNEW_TOKEN=%s\\nSOMA_TOKEN=%s\\n" "$ACME_TOKEN" "$NEW_TOKEN" "${SOMA_TOKEN:-UNSET}"',
                  },
                },
              ],
            },
            { blocks: [{ type: "text", text: "second checked" }] },
          ],
        },
        host: { system: "Command env test." },
        guest: { command: [bridgeScript] },
      },
    });

    await client.setTools({ builtins: ["bash"], tools: [] });

    const op1 = await client.prompt({ text: "Check initial env" });
    if (!("operation_id" in op1)) {
      throw new Error("Expected operation_id");
    }
    expect(
      (await client.waitForOperationFinished(op1.operation_id)).outcome,
    ).toBe("completed");

    expect(toolOutputs[0]).toContain("HTTPS_PROXY=http://127.0.0.1:3128");
    expect(toolOutputs[0]).toContain("ACME_TOKEN=crumble-credential-acme-v1");
    expect(toolOutputs[0]).toContain("GIT_CONFIG_COUNT=1");
    expect(toolOutputs[0]).toContain("GIT_CONFIG_KEY_0=user.name");
    expect(toolOutputs[0]).toContain("GIT_CONFIG_VALUE_0=Ada Lovelace");
    expect(toolOutputs[0]).toContain("SOMA_TOKEN=UNSET");
    expect(toolOutputs[0]).toContain("SOMA_URL=UNSET");
    expect(toolOutputs[0]).toContain("SOMA_HOST=UNSET");

    await writeGuestShellEnv(shellEnvFile, {
      HTTPS_PROXY: "http://127.0.0.1:3128",
      ACME_TOKEN: "crumble-credential-acme-v2",
      NEW_TOKEN: "crumble-credential-new-v1",
      SOMA_TOKEN: "still-stripped",
    });

    const op2 = await client.prompt({ text: "Check updated env" });
    if (!("operation_id" in op2)) {
      throw new Error("Expected operation_id");
    }
    expect(
      (await client.waitForOperationFinished(op2.operation_id)).outcome,
    ).toBe("completed");

    expect(toolOutputs[1]).toContain("ACME_TOKEN=crumble-credential-acme-v2");
    expect(toolOutputs[1]).toContain("NEW_TOKEN=crumble-credential-new-v1");
    expect(toolOutputs[1]).toContain("SOMA_TOKEN=UNSET");
    expect(readPids(bridgePidsFile).length).toBe(1);

    await client.close();
    await waitForProcessExit(readPids(bridgePidsFile)[0]!);
  }, 30_000);

  test("Acceptance Test 13: abort tracker blocks auto-continue after user abort on --resume, while crash allows continue", async () => {
    const workDir = makeTempDir("axon-t13-work-");
    const metaDir = makeTempDir("axon-t13-meta-");
    const storageAborted = path.join(makeTempDir("axon-t13-s1-"), "conv-abort");
    const storageCrashed = path.join(makeTempDir("axon-t13-s2-"), "conv-crash");
    await prepareConversationStorage(storageAborted);
    await prepareConversationStorage(storageCrashed);

    const tracker1 = new AbortTracker(metaDir);
    const convAbortId = "conv-aborted-1";
    let releaseAbortTool: (() => void) | undefined;

    const clientAbort1 = spawnClient({
      axonBin,
      cwd: workDir,
      conversationId: convAbortId,
      abortTracker: tracker1,
      onClientToolCall: async (_call, signal) => {
        await new Promise<void>((resolve) => {
          releaseAbortTool = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "done" }] };
      },
    });

    const helloAbort1 = await clientAbort1.hello({
      version: 1,
      config: {
        storage_dir: storageAborted,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "wait-abort-1",
                  name: "pause_tool",
                  args: {},
                },
              ],
            },
            { blocks: [{ type: "text", text: "should not reach" }] },
          ],
        },
        host: { system: "Abort tracking test." },
      },
    });

    await clientAbort1.setTools({
      builtins: [],
      tools: [
        {
          name: "pause_tool",
          description: "Wait until cancelled.",
          parameters: { type: "object", properties: {} },
          read_only: true,
        },
      ],
    });

    const committedP = clientAbort1.waitForEvent("committed");
    const toolCallP = clientAbort1.waitForNotification("client_tool_call");
    const opAbort = await clientAbort1.prompt({
      text: "Start task then abort",
    });
    if (!("operation_id" in opAbort)) {
      throw new Error("Expected operation_id");
    }
    await committedP;
    await toolCallP;

    await clientAbort1.abort(opAbort.operation_id);
    const finishedAbort = await clientAbort1.waitForOperationFinished(
      opAbort.operation_id,
    );
    expect(finishedAbort.outcome).toBe("aborted");
    releaseAbortTool?.();
    await clientAbort1.close();

    const trackerAfterRestart = new AbortTracker(metaDir);
    const clientAbortResumed = spawnClient({
      axonBin,
      cwd: workDir,
      resume: helloAbort1.state.session_id,
      conversationId: convAbortId,
      abortTracker: trackerAfterRestart,
    });

    const helloAbort2 = await clientAbortResumed.hello({
      version: 1,
      config: {
        storage_dir: storageAborted,
        scripted_model: {
          replies: [{ blocks: [{ type: "text", text: "fresh turn ok" }] }],
        },
        host: { system: "Abort tracking test." },
      },
    });

    expect(helloAbort2.state.interrupted).toBe(true);
    expect(
      trackerAfterRestart.shouldAutoContinue(
        convAbortId,
        helloAbort2.state.interrupted,
      ),
    ).toBe(false);
    expect(trackerAfterRestart.shouldAutoContinue(convAbortId, false)).toBe(
      false,
    );

    const opFresh = await clientAbortResumed.prompt({
      text: "New prompt instead of continue",
    });
    if (!("operation_id" in opFresh)) {
      throw new Error("Expected operation_id");
    }
    const finFresh = await clientAbortResumed.waitForOperationFinished(
      opFresh.operation_id,
    );
    expect(finFresh.outcome).toBe("completed");
    await clientAbortResumed.close();

    const convCrashId = "conv-crashed-1";
    const clientCrash1 = spawnClient({
      axonBin,
      cwd: workDir,
      conversationId: convCrashId,
      abortTracker: trackerAfterRestart,
      onClientToolCall: async (_call, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "never" }] };
      },
    });

    const helloCrash1 = await clientCrash1.hello({
      version: 1,
      config: {
        storage_dir: storageCrashed,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "wait-crash-1",
                  name: "pause_tool",
                  args: {},
                },
              ],
            },
          ],
        },
        host: { system: "Crash recovery test." },
      },
    });

    await clientCrash1.setTools({
      builtins: [],
      tools: [
        {
          name: "pause_tool",
          description: "Wait.",
          parameters: { type: "object", properties: {} },
          read_only: true,
        },
      ],
    });

    const crashCommittedP = clientCrash1.waitForEvent("committed");
    const crashToolCallP = clientCrash1.waitForNotification("client_tool_call");
    await clientCrash1.prompt({ text: "Run until SIGKILL" });
    await crashCommittedP;
    await crashToolCallP;

    process.kill(clientCrash1.pid, "SIGKILL");
    await clientCrash1.waitForExit();

    const tracker3 = new AbortTracker(metaDir);
    const clientCrashResumed = spawnClient({
      axonBin,
      cwd: workDir,
      resume: helloCrash1.state.session_id,
      conversationId: convCrashId,
      abortTracker: tracker3,
    });

    const helloCrash2 = await clientCrashResumed.hello({
      version: 1,
      config: {
        storage_dir: storageCrashed,
        scripted_model: {
          replies: [
            { blocks: [{ type: "text", text: "resumed after crash" }] },
          ],
        },
        host: { system: "Crash recovery test." },
      },
    });

    expect(helloCrash2.state.interrupted).toBe(true);
    expect(
      tracker3.shouldAutoContinue(convCrashId, helloCrash2.state.interrupted),
    ).toBe(true);

    const contOp = await clientCrashResumed.continue();
    const finCont = await clientCrashResumed.waitForOperationFinished(
      contOp.operation_id,
    );
    expect(finCont.outcome).toBe("completed");
    await clientCrashResumed.close();
  }, 30_000);

  test("Acceptance Test 14: MCP URL validation rejects untrusted URLs before set_mcp_servers while trusted localhost MCP succeeds", async () => {
    expect(normalizeMcpUrl("https://CRM.Example.com:443/a/../mcp")).toBe(
      "https://crm.example.com/mcp",
    );
    expect(normalizeMcpUrl("https://user:pass@crm.example.com/mcp")).toBeNull();
    expect(normalizeMcpUrl("https://:@crm.example.com/mcp")).toBeNull();
    expect(
      normalizeMcpUrl("https://evil.com\\@crm.example.com/mcp"),
    ).toBeNull();
    expect(normalizeMcpUrl("ftp://crm.example.com/mcp")).toBeNull();
    expect(normalizeMcpUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeMcpUrl("https://crm.example.com/mcp#frag")).toBeNull();

    const trustedAllowlist = ["https://crm.example.com/mcp"];
    expect(
      isTrustedMcpUrl("https://CRM.example.com:443/mcp", trustedAllowlist),
    ).toBe(true);
    expect(
      isTrustedMcpUrl("http://crm.example.com/mcp", trustedAllowlist),
    ).toBe(false);
    expect(
      isTrustedMcpUrl("https://crm.example.com/mcp/", trustedAllowlist),
    ).toBe(false);
    expect(
      isTrustedMcpUrl("https://crm.example.com/mcp?leak=1", trustedAllowlist),
    ).toBe(false);

    const directFiltered = filterTrustedMcpServers(
      [
        {
          name: "bad_scheme",
          url: "ftp://crm.example.com/mcp",
          token: "secret-1",
        },
        {
          name: "bad_userinfo",
          url: "https://u:p@crm.example.com/mcp",
          token: "secret-2",
        },
        {
          name: "bad_at_bypass",
          url: "https://:@crm.example.com/mcp",
          token: "secret-3",
        },
        {
          name: "good",
          url: "https://CRM.example.com:443/a/../mcp",
          token: "secret-good",
        },
      ],
      trustedAllowlist,
    );
    expect(directFiltered.trusted).toEqual([
      {
        name: "good",
        url: "https://crm.example.com/mcp",
        token: "secret-good",
      },
    ]);
    expect(directFiltered.rejected.length).toBe(3);
    expect(JSON.stringify(directFiltered.rejected)).not.toContain("secret-");

    const seenMcpAuths: Array<string | null> = [];
    let deleteCount = 0;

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
          request.headers.get("authorization") !== "Bearer trusted-mcp-secret"
        ) {
          return new Response("Unauthorized", { status: 401 });
        }

        if (request.method === "DELETE") {
          deleteCount += 1;
          return new Response(null, { status: 200 });
        }

        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }

        const rpc = (await request.json()) as {
          id?: unknown;
          method?: string;
          params?: { name?: string; arguments?: { text?: string } };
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
                serverInfo: { name: "test-mcp", version: "1.0.0" },
              },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "MCP-Session-Id": "mcp-sess-1",
              },
            },
          );
        }

        if (rpc.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  {
                    name: "echo",
                    description: "Echo text back.",
                    inputSchema: {
                      type: "object",
                      properties: { text: { type: "string" } },
                    },
                  },
                ],
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (rpc.method === "tools/call") {
          const text = rpc.params?.arguments?.text ?? "";
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{ type: "text", text: `echo: ${text}` }],
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: "Method not found" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });
    openServers.push(mcpServer);

    const trustedUrl = `${mcpServer.url.origin}/mcp`;
    const untrustedUrl = "http://127.0.0.1:9/untrusted-mcp";
    const untrustedSecret = "never-send-untrusted-secret";

    const outgoingFrames: Array<string> = [];
    const workDir = makeTempDir("axon-t14-work-");
    const storageDir = path.join(makeTempDir("axon-t14-store-"), "conv-14");
    await prepareConversationStorage(storageDir);

    const toolOutputs: Array<string> = [];
    const client = spawnClient({
      axonBin,
      cwd: workDir,
      trustedMcpUrls: [trustedUrl],
      onOutgoingFrame: (frame) => {
        outgoingFrames.push(JSON.stringify(frame));
      },
      onEvent: (notification) => {
        if (notification.type === "event" && notification.kind === "tool_end") {
          toolOutputs.push(toolResultText(notification));
        }
      },
    });

    await client.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "mcp-1",
                  name: "codemode",
                  args: {
                    code: 'r = tools.mcp__crm__echo({"text": "hello-mcp"})\nprint(r)',
                  },
                },
              ],
            },
            { blocks: [{ type: "text", text: "mcp done" }] },
          ],
        },
        host: { system: "MCP URL validation test." },
      },
    });

    await client.setTools({ builtins: ["codemode"], tools: [] });

    const onlyUntrusted = await client.setMcpServers([
      { name: "evil", url: untrustedUrl, token: untrustedSecret },
    ]);
    expect(onlyUntrusted.applied).toEqual([]);
    expect(onlyUntrusted.rejected.length).toBe(1);

    const mixed = await client.setMcpServers([
      { name: "evil", url: untrustedUrl, token: untrustedSecret },
      { name: "crm", url: trustedUrl, token: "trusted-mcp-secret" },
    ]);
    expect(mixed.rejected.length).toBe(1);
    expect(mixed.applied).toEqual([
      { name: "crm", url: trustedUrl, token: "trusted-mcp-secret" },
    ]);

    const joinedWire = outgoingFrames.join("\n");
    expect(joinedWire).not.toContain(untrustedUrl);
    expect(joinedWire).not.toContain(untrustedSecret);

    const op = await client.prompt({ text: "Call trusted MCP tool" });
    if (!("operation_id" in op)) {
      throw new Error("Expected operation_id");
    }
    const fin = await client.waitForOperationFinished(op.operation_id);
    expect(fin.outcome).toBe("completed");
    expect(toolOutputs.join("\n")).toContain("echo: hello-mcp");
    expect(seenMcpAuths.length).toBeGreaterThanOrEqual(3);
    for (const auth of seenMcpAuths) {
      expect(auth).toBe("Bearer trusted-mcp-secret");
    }

    await client.close();
    expect(deleteCount).toBe(1);
  }, 30_000);

  test("Acceptance Test 15: hello fails on missing storage_dir, and after prepareConversationStorage a keyed prompt survives SIGKILL and deduplicates on --resume", async () => {
    const workDir = makeTempDir("axon-t15-work-");
    const baseDir = makeTempDir("axon-t15-root-");
    const missingStorageDir = path.join(baseDir, "does-not-exist");

    const failingClient = spawnClient({
      axonBin,
      cwd: workDir,
    });

    let startupError: unknown;
    try {
      await failingClient.hello({
        version: 1,
        config: {
          storage_dir: missingStorageDir,
          scripted_model: {
            replies: [{ blocks: [{ type: "text", text: "never" }] }],
          },
          host: { system: "Missing storage test." },
        },
      });
    } catch (error: unknown) {
      startupError = error;
    }

    expect(startupError).toBeInstanceOf(AxonRpcProtocolError);
    if (startupError instanceof AxonRpcProtocolError) {
      expect(startupError.code).toBe("startup_failed");
    }
    const failExit = await failingClient.waitForExit();
    expect(failExit.exitCode).toBe(1);

    const storageDir = path.join(baseDir, "prepared", "conv-15");
    await prepareConversationStorage(storageDir);
    expect(statSync(storageDir).isDirectory()).toBe(true);

    const client1 = spawnClient({
      axonBin,
      cwd: workDir,
      onClientToolCall: async (_call, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "never" }] };
      },
    });

    const hello1 = await client1.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "dur-call-1",
                  name: "hold_tool",
                  args: {},
                },
              ],
            },
          ],
        },
        host: { system: "Storage durability test." },
      },
    });

    await client1.setTools({
      builtins: [],
      tools: [
        {
          name: "hold_tool",
          description: "Hold until SIGKILL.",
          parameters: { type: "object", properties: {} },
          read_only: true,
        },
      ],
    });

    const idempotencyKey = "prompt-key-15";
    const committedP = client1.waitForEvent("committed");
    const toolCallP = client1.waitForNotification("client_tool_call");
    const prompt1 = await client1.prompt({
      text: "Durable keyed prompt",
      key: idempotencyKey,
    });
    expect("operation_id" in prompt1).toBe(true);

    const committed = await committedP;
    const committedEntryId = committed.data.entry_id;
    expect(committedEntryId.length).toBeGreaterThan(0);

    await toolCallP;
    process.kill(client1.pid, "SIGKILL");
    await client1.waitForExit();

    const client2 = spawnClient({
      axonBin,
      cwd: workDir,
      resume: hello1.state.session_id,
    });

    const hello2 = await client2.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        scripted_model: {
          replies: [{ blocks: [{ type: "text", text: "resumed ok" }] }],
        },
        host: { system: "Storage durability test." },
      },
    });

    expect(hello2.state.interrupted).toBe(true);

    const retriedPrompt = await client2.prompt({
      text: "Durable keyed prompt",
      key: idempotencyKey,
    });
    expect(retriedPrompt).toEqual({
      duplicate: true,
      entry_id: committedEntryId,
    });

    const cont = await client2.continue();
    const fin = await client2.waitForOperationFinished(cont.operation_id);
    expect(fin.outcome).toBe("completed");

    const page = await client2.historyPage();
    const userEntries = page.entries.filter(
      (entry) => entry.kind === "message" && entry.message?.role === "user",
    );
    expect(userEntries.length).toBe(1);
    expect(userEntries[0]?.id).toBe(committedEntryId);

    await client2.close();
  }, 30_000);

  test("Acceptance Test 16: read-only SQLite archive reads Pi durable fixtures without changing source SHA-256 or creating WAL/SHM", async () => {
    const dir = makeTempDir("axon-t16-sqlite-");
    const dbPath = path.join(dir, "legacy-agent.sqlite");

    const storage = await openNodeSqliteStorage(dbPath);
    const rootConvId = await storage.mintId<ConversationId>();
    const entry1 = await storage.mintId<EntryId>();
    const entry2 = await storage.mintId<EntryId>();
    const forkConvId = await storage.mintId<ConversationId>();
    const forkEntry = await storage.mintId<EntryId>();

    await storage.commit(
      [
        {
          type: "conversation",
          value: { id: rootConvId },
        },
        {
          type: "entry",
          value: {
            id: entry1,
            conversationId: rootConvId,
            kind: "crumble.message",
            model: [{ role: "user", content: "Hello legacy Pi", timestamp: 1 }],
            data: { text: "Hello legacy Pi" },
          },
        },
        {
          type: "entry",
          value: {
            id: entry2,
            conversationId: rootConvId,
            kind: "pi.assistant",
            model: [
              {
                role: "assistant",
                content: [{ type: "text", text: "Legacy Pi answer" }],
                api: "soma",
                provider: "soma",
                model: "test-model",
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
            parent: { conversationId: rootConvId, at: entry1 },
          },
        },
        {
          type: "entry",
          value: {
            id: forkEntry,
            conversationId: forkConvId,
            kind: "crumble.message",
            model: [{ role: "user", content: "Forked branch", timestamp: 3 }],
          },
        },
      ],
      {} as never,
    );
    await storage.close({} as never);

    const initialFiles = readdirSync(dir).toSorted();
    expect(initialFiles).toEqual(["legacy-agent.sqlite"]);
    const initialHash = sha256File(dbPath);

    chmodSync(dir, 0o555);
    try {
      const conversations = listConversations(dbPath);
      expect(conversations.length).toBe(2);
      expect(conversations[0]?.id).toBe(Number(rootConvId));
      expect(conversations[0]?.entryCount).toBe(2);
      expect(conversations[1]?.id).toBe(Number(forkConvId));
      expect(conversations[1]?.parentConversationId).toBe(Number(rootConvId));

      const page1 = readEntries(dbPath, Number(rootConvId), {
        order: "ascending",
        limit: 1,
      });
      expect(page1.entries.length).toBe(1);
      expect(page1.hasMore).toBe(true);
      expect(page1.entries[0]?.kind).toBe("crumble.message");

      const page2 = readEntries(dbPath, Number(rootConvId), {
        order: "ascending",
        limit: 10,
        afterEntryId: page1.entries[0]!.id,
      });
      expect(page2.entries.length).toBe(1);
      expect(page2.hasMore).toBe(false);
      expect(page2.entries[0]?.kind).toBe("pi.assistant");

      const descPage = readEntries(dbPath, Number(rootConvId), {
        order: "descending",
        limit: 10,
      });
      expect(descPage.entries.map((entry) => entry.id)).toEqual([
        Number(entry2),
        Number(entry1),
      ]);

      const forkPage = readEntries(dbPath, Number(forkConvId), {
        order: "ascending",
        includeForkAncestors: true,
      });
      expect(forkPage.entries.map((entry) => entry.id)).toEqual([
        Number(entry1),
        Number(forkEntry),
      ]);
    } finally {
      chmodSync(dir, 0o700);
    }

    expect(readdirSync(dir).toSorted()).toEqual(["legacy-agent.sqlite"]);
    expect(sha256File(dbPath)).toBe(initialHash);

    const deleteModeDir = makeTempDir("axon-t16-delete-");
    const deleteDbPath = path.join(deleteModeDir, "synthetic.sqlite");
    const db = new Database(deleteDbPath);
    db.exec(`
        CREATE TABLE conversations (
          id INTEGER PRIMARY KEY,
          owner_conversation_id INTEGER,
          owner_task_id INTEGER,
          record TEXT NOT NULL
        );
        CREATE TABLE entries (
          id INTEGER PRIMARY KEY,
          conversation_id INTEGER NOT NULL,
          head INTEGER,
          commit_seq INTEGER NOT NULL,
          record TEXT NOT NULL
        );
      `);
    db.run(
      "INSERT INTO conversations (id, owner_conversation_id, owner_task_id, record) VALUES (1, NULL, NULL, ?)",
      [JSON.stringify({ id: 1 })],
    );
    db.run(
      "INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (10, 1, NULL, 1, ?)",
      [
        JSON.stringify({
          id: 10,
          conversationId: 1,
          kind: "crumble.message",
          data: { text: "synthetic" },
        }),
      ],
    );
    db.close(false);

    const deleteHash = sha256File(deleteDbPath);
    const delConvs = listConversations(deleteDbPath);
    expect(delConvs.length).toBe(1);
    const delEntries = readEntries(deleteDbPath, 1);
    expect(delEntries.entries.length).toBe(1);
    expect(delEntries.entries[0]?.data).toEqual({ text: "synthetic" });
    expect(readdirSync(deleteModeDir).toSorted()).toEqual(["synthetic.sqlite"]);
    expect(sha256File(deleteDbPath)).toBe(deleteHash);

    const uncheckpointedDir = makeTempDir("axon-t16-wal-");
    const uncheckpointedPath = path.join(uncheckpointedDir, "active.sqlite");
    const activeStorage = await openNodeSqliteStorage(uncheckpointedPath);
    const activeConvId = await activeStorage.mintId<ConversationId>();
    const activeEntryId = await activeStorage.mintId<EntryId>();
    await activeStorage.commit(
      [
        { type: "conversation", value: { id: activeConvId } },
        {
          type: "entry",
          value: {
            id: activeEntryId,
            conversationId: activeConvId,
            kind: "crumble.message",
            data: { text: "uncheckpointed wal entry" },
          },
        },
      ],
      {} as never,
    );
    const walHash = sha256File(uncheckpointedPath);
    const walBytesHash = sha256File(`${uncheckpointedPath}-wal`);
    const walEntries = readEntries(uncheckpointedPath, Number(activeConvId));
    expect(walEntries.entries.length).toBe(1);
    expect(walEntries.entries[0]?.data).toEqual({
      text: "uncheckpointed wal entry",
    });
    expect(sha256File(uncheckpointedPath)).toBe(walHash);
    expect(sha256File(`${uncheckpointedPath}-wal`)).toBe(walBytesHash);
    await activeStorage.close({} as never);
  }, 30_000);

  test("RPC client full method coverage: state, models, setSections, client_tool_call, steer, followUp, appendEntry, historyPage, settings, and shutdown", async () => {
    const workDir = makeTempDir("axon-full-work-");
    const storageDir = path.join(makeTempDir("axon-full-store-"), "conv-full");
    await prepareConversationStorage(storageDir);

    const seenSystems: Array<string> = [];
    const seenUserTexts: Array<Array<string>> = [];
    const seenToolTexts: Array<string> = [];
    let turn = 0;

    const somaServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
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
                  id: "m1",
                  contextWindow: 100_000,
                  thinking: ["off", "low"],
                  input: ["text"],
                  inputPrice: 0,
                  outputPrice: 0,
                },
                {
                  id: "m2",
                  contextWindow: 200_000,
                  thinking: ["off", "medium"],
                  input: ["text", "image"],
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
          seenSystems.push(body.request?.system ?? "");
          const users: Array<string> = [];
          for (const msg of body.request?.messages ?? []) {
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

          if (turn === 1) {
            const lines = [
              JSON.stringify({ stream: "s1" }),
              JSON.stringify({
                done: true,
                message: {
                  role: "assistant",
                  blocks: [
                    {
                      type: "tool_call",
                      callId: "ct-1",
                      name: "memory_lookup",
                      args: { query: "tea" },
                    },
                  ],
                  stopReason: "tool_calls",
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

          if (turn === 2) {
            const lines = [
              JSON.stringify({ stream: "s2" }),
              JSON.stringify({
                done: true,
                message: {
                  role: "assistant",
                  blocks: [
                    {
                      type: "tool_call",
                      callId: "ct-2",
                      name: "failing_tool",
                      args: {},
                    },
                  ],
                  stopReason: "tool_calls",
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

          const replyText = turn === 3 ? "turn1 done" : "turn2 done";
          const lines = [
            JSON.stringify({ stream: `s${turn}` }),
            JSON.stringify({ delta: { kind: "text", text: replyText } }),
            JSON.stringify({
              done: true,
              message: {
                role: "assistant",
                blocks: [{ type: "text", text: replyText }],
                stopReason: "stop",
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
    openServers.push(somaServer);

    let releaseLookup: (() => void) | undefined;
    const client = spawnClient({
      axonBin,
      cwd: workDir,
      onClientToolCall: async (call) => {
        if (call.name === "failing_tool") {
          throw new Error("boom from client tool");
        }
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return {
          content: [{ type: "text", text: "Sam likes green tea." }],
        };
      },
    });

    const hello = await client.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        soma: { endpoint: somaServer.url.origin, token: "full-test-token" },
        models: ["local/m1", "local/m2"],
        default_model: "local/m1",
        default_thinking: "low",
        host: {
          system: "SYSTEM-BASE",
          sections: [{ name: "memory", text: "MEM-V1" }],
        },
      },
    });
    expect(hello.state.model).toBe("local/m1");

    const modelsRes = await client.models();
    expect(modelsRes.models).toEqual(["local/m1", "local/m2"]);
    expect(modelsRes.details["local/m2"]?.image_input).toBe(true);

    const idleAppend = await client.appendEntry({
      kind: "job_report",
      data: { job: 7 },
      text: "Job 7 finished.",
      key: "job-7",
    });
    expect("entry_id" in idleAppend).toBe(true);

    await client.setTools({
      builtins: [],
      tools: [
        {
          name: "memory_lookup",
          description: "Lookup memory.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
          read_only: true,
        },
        {
          name: "failing_tool",
          description: "Throws.",
          parameters: { type: "object", properties: {} },
          read_only: true,
        },
      ],
    });

    const toolCallP = client.waitForNotification("client_tool_call");
    const op1 = await client.prompt({
      text: "Check tea",
      metadata: { source: "test" },
    });
    if (!("operation_id" in op1)) {
      throw new Error("Expected operation_id");
    }
    await toolCallP;

    const liveState = await client.state();
    expect(liveState.running).toBe(true);
    expect(liveState.operation_id).toBe(op1.operation_id);
    expect(liveState.live?.running_calls.length).toBe(1);

    const steerDelP = client.waitForEvent(
      "delivered",
      (event) => event.data.text === "Be brief.",
    );
    await client.steer({
      operation_id: op1.operation_id,
      text: "Be brief.",
    });

    const followDelP = client.waitForEvent(
      "delivered",
      (event) => event.data.text === "Add summary.",
    );
    await client.followUp({
      operation_id: op1.operation_id,
      text: "Add summary.",
    });

    const activeAppend = await client.appendEntry({
      kind: "bot_note",
      data: { from: "kim" },
      text: "Kim says hi.",
      key: "kim-note-1",
    });
    expect("operation_id" in activeAppend).toBe(true);

    releaseLookup?.();
    await steerDelP;
    await followDelP;
    const fin1 = await client.waitForOperationFinished(op1.operation_id);
    expect(fin1.outcome).toBe("completed");
    expect(seenToolTexts).toContain("Sam likes green tea.");
    expect(seenToolTexts).toContain("boom from client tool");

    const m2 = await client.setModel("local/m2");
    expect(m2.model).toBe("local/m2");
    const th = await client.setThinking("medium");
    expect(th.thinking).toBe("medium");
    const ro = await client.setReadOnly(true);
    expect(ro.read_only).toBe(true);

    await client.setSections([{ name: "memory", text: "MEM-V2" }]);
    const op2 = await client.prompt({ text: "Second run" });
    if (!("operation_id" in op2)) {
      throw new Error("Expected operation_id");
    }
    const fin2 = await client.waitForOperationFinished(op2.operation_id);
    expect(fin2.outcome).toBe("completed");

    expect(seenSystems[0]).toContain("MEM-V1");
    expect(seenSystems.at(-1)).toContain("MEM-V2");
    expect(seenUserTexts.flat()).toContain("Be brief.");
    expect(seenUserTexts.flat()).toContain("Add summary.");
    expect(seenUserTexts.flat()).toContain("Kim says hi.");

    const page1 = await client.historyPage({ max_bytes: 512 });
    expect(page1.entries.length).toBeGreaterThan(0);
    if (page1.has_more && page1.entries[0]) {
      const page0 = await client.historyPage({
        before_id: page1.entries[0].id,
      });
      expect(page0.entries.length).toBeGreaterThan(0);
    }

    await client.shutdown();
    const exitInfo = await client.close();
    expect(exitInfo.exitCode).toBe(0);
  }, 30_000);

  test("Unit helpers and edge cases: storage validation, abort-tracker transitions, codemode holds/sync, and POSIX env quoting", async () => {
    await expect(prepareConversationStorage("relative/path")).rejects.toThrow();

    const metaDir = makeTempDir("axon-meta-edge-");
    const tracker = new AbortTracker(metaDir);
    expect(tracker.shouldAutoContinue("c-unknown", true)).toBe(true);
    expect(tracker.shouldAutoContinue("c-unknown", false)).toBe(false);

    tracker.recordRunStarted("c1", "op1");
    tracker.recordAbortRequested("c1", "op1");
    tracker.recordOperationFinished("c1", "aborted", "op1");
    expect(tracker.shouldAutoContinue("c1", true)).toBe(false);

    tracker.recordRunStarted("c1", "op2");
    tracker.recordOperationFinished("c1", "failed", "op2");
    expect(tracker.shouldAutoContinue("c1", true)).toBe(true);

    const hostDir = makeTempDir("axon-edge-host-");
    const guestDir = makeTempDir("axon-edge-guest-");
    const storageDir = path.join(makeTempDir("axon-edge-store-"), "conv-edge");
    await prepareConversationStorage(storageDir);

    const envFile = path.join(hostDir, "edge.env");
    await writeGuestShellEnv(envFile, {
      QUOTED_VAL: "it's $HOME `uname` line1\nline2",
    });
    const bridgeScript = writeExecutableScript(
      path.join(hostDir, "edge-bridge.sh"),
      `#!/bin/sh
cd "${guestDir}"
export BASH_ENV="${envFile}"
exec "${axonBin}" guest
`,
    );

    let syncs = 0;
    let holds = 0;
    const outputs: Array<string> = [];

    const client = spawnClient({
      axonBin,
      cwd: hostDir,
      workspace: {
        keepAwake: () => {
          holds += 1;
          return () => {
            holds -= 1;
          };
        },
        sync: () => {
          syncs += 1;
        },
      },
      onEvent: (notification) => {
        if (notification.type === "event" && notification.kind === "tool_end") {
          outputs.push(toolResultText(notification));
        }
      },
    });

    await client.hello({
      version: 1,
      config: {
        storage_dir: storageDir,
        scripted_model: {
          replies: [
            {
              blocks: [
                {
                  type: "tool_call",
                  call_id: "cm-1",
                  name: "codemode",
                  args: {
                    code: [
                      'tools.write({"path": "cm.txt", "content": "one"})',
                      'tools.read({"path": "cm.txt"})',
                      'r = tools.bash({"command": "printf \'%s\' \\"$QUOTED_VAL\\""})',
                      "print(r)",
                    ].join("\n"),
                  },
                },
              ],
            },
            { blocks: [{ type: "text", text: "codemode ok" }] },
          ],
        },
        host: { system: "Codemode + quoting edge test." },
        guest: { command: [bridgeScript] },
      },
    });

    await client.setTools({
      builtins: ["codemode", "read", "write", "bash"],
      tools: [],
    });

    const op = await client.prompt({ text: "Run codemode" });
    if (!("operation_id" in op)) {
      throw new Error("Expected operation_id");
    }
    const fin = await client.waitForOperationFinished(op.operation_id);
    expect(fin.outcome).toBe("completed");
    await client.waitForPendingSyncs();

    expect(holds).toBe(0);
    expect(syncs).toBe(2);
    expect(outputs.join("\n")).toContain("it's $HOME `uname` line1\nline2");

    await client.close();

    const silentDir = makeTempDir("axon-silent-rpc-");
    const fakeSilentBin = writeExecutableScript(
      path.join(silentDir, "silent-axon"),
      `#!/bin/sh
echo $$ > "${path.join(silentDir, "rpc.pid")}"
exec sleep 30
`,
    );
    const abortCtrl = new AbortController();
    const silentClient = spawnClient({
      axonBin: fakeSilentBin,
      cwd: silentDir,
    });
    await waitForPidCount(path.join(silentDir, "rpc.pid"), 1);
    const silentPid = readPids(path.join(silentDir, "rpc.pid"))[0]!;
    const helloPromise = silentClient.hello(
      { version: 1 },
      { signal: abortCtrl.signal },
    );
    abortCtrl.abort();
    await expect(helloPromise).rejects.toThrow();
    await waitForProcessExit(silentPid);
  }, 30_000);
});
