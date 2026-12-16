import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { afterEach, describe, expect, test } from "bun:test";
import {
  AxonRpcError,
  startAxon,
  type AxonLaunch,
  type AxonNotification,
  type JsonObject,
} from "./rpc";

const bin =
  process.env["CRUMBLE_AXON_TEST_BIN"] ??
  resolve(import.meta.dir, "../../../../.local/axon");
const available = existsSync(bin);

if (!available) {
  test.skip(`axon rpc tests need the axon binary at ${bin} (set CRUMBLE_AXON_TEST_BIN)`, () => {});
}

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const text = (value: string) => ({ blocks: [{ type: "text", text: value }] });
const call = (id: string, name: string, args: JsonObject) => ({
  blocks: [{ type: "tool_call", call_id: id, name, args }],
});

const field = (
  value: JsonValue | undefined,
  key: string,
): JsonValue | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value[key]
    : undefined;

const operationId = (reply: JsonValue) => String(field(reply, "operation_id"));

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "axon-rpc-"));
  roots.push(root);
  const dirs = {
    home: join(root, "home"),
    axonHome: join(root, "axon-home"),
    store: join(root, "store"),
    cwd: join(root, "cwd"),
  };
  for (const dir of Object.values(dirs)) {
    mkdirSync(dir);
  }
  const launch = (
    replies: Array<JsonValue>,
    extra: Partial<AxonLaunch> = {},
  ): AxonLaunch => ({
    bin,
    storageDir: dirs.store,
    cwd: dirs.cwd,
    env: { PATH: "/usr/bin:/bin", HOME: dirs.home, AXON_HOME: dirs.axonHome },
    config: { scripted_model: { replies }, host: { system: "You are Ada." } },
    ...extra,
  });
  return { launch };
};

describe.skipIf(!available)("axon rpc", () => {
  test("a keyed prompt commits and finishes", async () => {
    const { launch } = setup();
    const axon = await startAxon(launch([text("Hello.")]));
    try {
      const events: Array<AxonNotification> = [];
      axon.onNotification((notification) => events.push(notification));
      expect(axon.sessionId).toBeString();
      expect(axon.state["running"]).toBe(false);

      const operation = operationId(
        await axon.request("prompt", { text: "Hi", key: "msg-1" }),
      );
      const finish = await axon.finished(operation);

      expect(finish.outcome).toBe("completed");
      expect(
        events.some(
          (event) => event.type === "event" && event["kind"] === "committed",
        ),
      ).toBe(true);
      expect(await axon.finished(operation)).toBe(finish);
    } finally {
      await axon.shutdown();
    }
    expect(await axon.exited).toBe(0);
    await axon.shutdown();
  });

  test("a client tool call round trips through client_tool_result", async () => {
    const { launch } = setup();
    const axon = await startAxon(
      launch([
        call("c1", "memory_search", { q: "Sam" }),
        text("Sam is a friend."),
      ]),
    );
    try {
      axon.onNotification((notification) => {
        if (notification.type === "client_tool_call") {
          void axon.request("client_tool_result", {
            operation_id: notification["operation_id"] ?? null,
            id: notification["id"] ?? null,
            content: [{ type: "text", text: "Sam: met at the cafe." }],
          });
        }
      });
      await axon.request("set_tools", {
        builtins: [],
        tools: [
          {
            name: "memory_search",
            description: "Search memory.",
            parameters: {
              type: "object",
              properties: { q: { type: "string" } },
            },
            read_only: true,
          },
        ],
      });
      const operation = operationId(
        await axon.request("prompt", { text: "Who is Sam?" }),
      );
      expect((await axon.finished(operation)).outcome).toBe("completed");

      const entries = field(await axon.request("history_page", {}), "entries");
      const roles = Array.isArray(entries)
        ? entries.map((entry) => field(field(entry, "message"), "role"))
        : [];
      expect(roles).toEqual(["user", "assistant", "tool", "assistant"]);
    } finally {
      await axon.shutdown();
    }
  });

  test("a resumed session keeps its ID and deduplicates the prompt key", async () => {
    const { launch } = setup();
    const first = await startAxon(launch([text("One.")]));
    await first.finished(
      operationId(await first.request("prompt", { text: "Hi", key: "msg-1" })),
    );
    await first.shutdown();

    const second = await startAxon(
      launch([text("Unused.")], { resume: first.sessionId }),
    );
    try {
      expect(second.sessionId).toBe(first.sessionId);
      const retry = await second.request("prompt", {
        text: "Hi",
        key: "msg-1",
      });
      expect(field(retry, "duplicate")).toBe(true);
    } finally {
      await second.shutdown();
    }
  });

  test("an unknown resume ID fails startup", async () => {
    const { launch } = setup();
    const error: unknown = await startAxon(
      launch([text("Unused.")], { resume: "missing-session" }),
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AxonRpcError);
    expect((error as AxonRpcError).code).toBe("startup_failed");
  });

  test("request errors carry the Axon error code, and requests fail after exit", async () => {
    const { launch } = setup();
    const axon = await startAxon(launch([text("Unused.")]));
    try {
      const error: unknown = await axon
        .request("abort", { operation_id: "op-none" })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(AxonRpcError);
      expect((error as AxonRpcError).code).toBe("stale_operation");
    } finally {
      await axon.shutdown();
    }
    await expect(axon.request("state", {})).rejects.toBeInstanceOf(
      AxonRpcError,
    );
    await expect(axon.finished("op-later")).rejects.toBeInstanceOf(
      AxonRpcError,
    );
  });

  test("the child environment is only the launch environment", async () => {
    const { launch } = setup();
    process.env["CRUMBLE_AXON_TEST_LEAK"] = "leaked";
    const base = launch([
      call("b1", "bash", { command: "env" }),
      text("Done."),
    ]);
    const axon = await startAxon({
      ...base,
      env: { ...base.env, CRUMBLE_AXON_TEST_MARKER: "passed" },
      config: { ...base.config, guest: { command: [bin, "guest"] } },
    });
    try {
      let output = "";
      axon.onNotification((notification) => {
        if (
          notification.type === "event" &&
          notification["kind"] === "tool_end"
        ) {
          output += JSON.stringify(notification["data"]);
        }
      });
      await axon.request("set_tools", { builtins: ["bash"], tools: [] });
      await axon.finished(
        operationId(await axon.request("prompt", { text: "go" })),
      );

      expect(output).toContain("CRUMBLE_AXON_TEST_MARKER=passed");
      expect(output).not.toContain("CRUMBLE_AXON_TEST_LEAK");
    } finally {
      delete process.env["CRUMBLE_AXON_TEST_LEAK"];
      await axon.shutdown();
    }
  });
});
