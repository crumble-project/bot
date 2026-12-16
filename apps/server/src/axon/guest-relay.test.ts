import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AXON_GUEST_FIXTURE,
  LOCAL_AXON_BIN,
  localAxonGuest as axonGuest,
} from "../../test/support/local-axon-guest";
import { startGuestRelay } from "./guest-relay";
import type { GuestRelay, OpenGuest } from "./guest-relay";

type Reply = {
  id?: number;
  result?: { tools?: Array<string>; content?: Array<{ text: string }> };
  error?: unknown;
};

// The real `axon guest` when the binary is built, otherwise the protocol
// fixture, so the relay is tested in CI too.
const guestCommand = existsSync(LOCAL_AXON_BIN)
  ? [LOCAL_AXON_BIN, "guest"]
  : AXON_GUEST_FIXTURE;

const localAxonGuest = (
  directory: (agentId: string) => string,
  shellEnv: Record<string, string> = {},
) => axonGuest(directory, shellEnv, guestCommand);

let root: string;
let relay: GuestRelay | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "crumble-guest-relay-test-"));
});

afterEach(async () => {
  await relay?.close();
  relay = undefined;
  await rm(root, { recursive: true, force: true });
});

async function workspaceFor(agentId: string, files: Record<string, string>) {
  const dir = path.join(root, agentId);
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

function recording(open: OpenGuest) {
  const opened: Array<string> = [];
  const wrapped: OpenGuest = (agentId) => {
    opened.push(agentId);
    return open(agentId);
  };
  return { opened, open: wrapped };
}

function bridge(command: Array<string>) {
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";

  const next = async (): Promise<Reply | undefined> => {
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        return JSON.parse(line) as Reply;
      }
      const { value, done } = await reader.read();
      if (done) {
        return undefined;
      }
      buffered += decoder.decode(value, { stream: true });
    }
  };

  return {
    async request(id: number, method: string, params: unknown) {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await child.stdin.flush();
      return next();
    },
    next,
    async close() {
      await child.stdin.end();
      return child.exited;
    },
    exited: child.exited,
  };
}

const hello = { version: 1 };

const text = (reply: Reply | undefined) =>
  reply?.result?.content?.map((block) => block.text).join("") ?? "";

describe("guest relay", () => {
  test("carries a guest hello and tool calls through the bridge", async () => {
    const dir = await workspaceFor("agent-a", { "sample.txt": "Sample" });
    const guest = recording(localAxonGuest(() => dir));
    relay = await startGuestRelay(guest.open);

    const { command } = relay.grant("agent-a");
    const socketDir = path.dirname(command[2] ?? "");
    expect(statSync(socketDir).mode & 0o777).toBe(0o700);

    const axon = bridge(command);

    expect((await axon.request(1, "hello", hello))?.result?.tools).toEqual([
      "bash",
      "edit",
      "read",
      "write",
    ]);
    expect(
      text(
        await axon.request(2, "call", {
          tool: "read",
          arguments: { path: "sample.txt" },
        }),
      ),
    ).toContain("Sample");
    expect(
      text(
        await axon.request(3, "call", {
          tool: "bash",
          arguments: { command: "echo written > out.txt && cat out.txt" },
        }),
      ),
    ).toContain("written");
    expect(await Bun.file(path.join(dir, "out.txt")).text()).toBe("written\n");

    expect(await axon.close()).toBe(0);
    expect(guest.opened).toEqual(["agent-a"]);

    await relay.close();
    relay = undefined;
    expect(existsSync(socketDir)).toBe(false);
  });

  test("refuses a wrong or revoked token without opening a workspace", async () => {
    const dir = await workspaceFor("agent-a", {});
    const guest = recording(localAxonGuest(() => dir));
    relay = await startGuestRelay(guest.open);

    const valid = relay.grant("agent-a");
    const wrong = [...valid.command.slice(0, -1), "0".repeat(64)];
    const revoked = relay.grant("agent-a");
    revoked.revoke();

    for (const command of [wrong, revoked.command]) {
      const axon = bridge(command);
      expect(await axon.request(1, "hello", hello)).toBeUndefined();
      await axon.exited;
    }

    expect(guest.opened).toEqual([]);
  });

  test("revoking a grant cuts its open connection", async () => {
    const dir = await workspaceFor("agent-a", {});
    relay = await startGuestRelay(localAxonGuest(() => dir));

    const grant = relay.grant("agent-a");
    const axon = bridge(grant.command);
    expect((await axon.request(1, "hello", hello))?.result).toBeDefined();

    grant.revoke();

    expect(await axon.next()).toBeUndefined();
    await axon.exited;
  });

  test("keeps the server environment out of the guest", async () => {
    const canary = `canary-${crypto.randomUUID()}`;
    process.env["CRUMBLE_TEST_CANARY"] = canary;

    try {
      const dir = await workspaceFor("agent-a", {});
      relay = await startGuestRelay(
        localAxonGuest(() => dir, { WORKSPACE_TOKEN: "placeholder" }),
      );

      const axon = bridge(relay.grant("agent-a").command);
      await axon.request(1, "hello", hello);
      const env = text(
        await axon.request(2, "call", {
          tool: "bash",
          arguments: { command: "env" },
        }),
      );
      await axon.close();

      expect(env).toContain("WORKSPACE_TOKEN=placeholder");
      expect(env).not.toContain(canary);
      expect(env).not.toContain("CRUMBLE_TEST_CANARY");
    } finally {
      delete process.env["CRUMBLE_TEST_CANARY"];
    }
  });

  test("a grant reaches only its own agent's workspace", async () => {
    const dirs: Record<string, string> = {
      "agent-a": await workspaceFor("agent-a", { "owner.txt": "agent a" }),
      "agent-b": await workspaceFor("agent-b", { "owner.txt": "agent b" }),
    };
    const guest = recording(localAxonGuest((agentId) => dirs[agentId] ?? root));
    relay = await startGuestRelay(guest.open);
    relay.grant("agent-b");

    const axon = bridge(relay.grant("agent-a").command);
    await axon.request(1, "hello", hello);
    const owner = text(
      await axon.request(2, "call", {
        tool: "read",
        arguments: { path: "owner.txt" },
      }),
    );
    await axon.close();

    expect(owner).toContain("agent a");
    expect(owner).not.toContain("agent b");
    expect(guest.opened).toEqual(["agent-a"]);
  });
});
