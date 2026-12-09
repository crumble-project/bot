import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { HttpError } from "@/lib/api";
import {
  continueRescueTaskInWorkspace,
  delegateRescueTask,
  getRescueConnection,
  getRescueTaskLive,
  issueRescueConnectionToken,
  listRescueTasks,
  rescueConnectRequest,
  rescueConnectTarget,
  revokeOneRescueConnection,
  revokeRescueConnection,
  takeControlRescueTask,
} from "./api";

const SAMPLE_TASK = {
  id: "task-1",
  connectionId: "conn-1",
  gliaTaskId: "glia-task-1",
  title: "Fix build pipeline",
  repo: "github.com/acme/repo",
  branch: "main",
  baseRev: "abcdef1234567890",
  cwd: "/workspace",
  sessionId: "sess-1",
  worktree: null,
  sandboxId: "sbx-1",
  taskState: "active" as const,
  saveState: "saved" as const,
  execution: "glia" as const,
  driver: "user" as const,
  botId: null,
  botConversationId: null,
  controlEpoch: 2,
  savedAt: "2026-12-07T20:00:00.000Z",
  restoredAt: null,
  createdAt: "2026-12-07T19:00:00.000Z",
  updatedAt: "2026-12-07T20:00:00.000Z",
  artifacts: [{ name: "bundle.tar", sha256: "a".repeat(64), size: 1024 }],
};

describe("rescue api helpers", () => {
  let fetchSpy:
    | ReturnType<typeof spyOn<typeof globalThis, "fetch">>
    | undefined;

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });

  test("getRescueConnection fetches GET /v1/rescue-connection", async () => {
    const payload = {
      connected: true,
      connectionId: "conn-1",
      issuedAt: "2026-12-07T19:00:00.000Z",
      connections: [
        {
          id: "conn-1",
          label: "laptop",
          issuedAt: "2026-12-07T19:00:00.000Z",
        },
      ],
    };

    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(payload),
    );

    const result = await getRescueConnection();

    expect(result).toEqual(payload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-connection");
    expect(init?.credentials).toBe("include");
  });

  test("issueRescueConnectionToken posts to /v1/rescue-connection/token", async () => {
    const payload = {
      token: "crumble_rescue_tok_123",
      connectionId: "conn-2",
      issuedAt: "2026-12-07T20:00:00.000Z",
    };

    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(payload),
    );

    const result = await issueRescueConnectionToken();

    expect(result).toEqual(payload);
    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-connection/token");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeUndefined();
  });

  test("issueRescueConnectionToken sends the label in the body, not the URL", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        token: "crumble_rescue_tok_456",
        connectionId: "conn-3",
        issuedAt: "2026-12-07T20:00:00.000Z",
      }),
    );

    await issueRescueConnectionToken("laptop");

    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-connection/token");
    expect(init?.body).toBe(JSON.stringify({ label: "laptop" }));
  });

  test("revokeOneRescueConnection sends DELETE /v1/rescue-connection/:id", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 204 }),
    );

    await revokeOneRescueConnection("conn/1");

    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-connection/conn%2F1");
    expect(init?.method).toBe("DELETE");
  });

  test("rescueConnectRequest accepts an integer port from 1024 to 65535 with a state", () => {
    expect(
      rescueConnectRequest("?connect=1024&state=abc&label=my-laptop"),
    ).toEqual({ port: 1024, state: "abc", label: "my-laptop" });
    expect(rescueConnectRequest("?connect=65535&state=abc")).toEqual({
      port: 65535,
      state: "abc",
      label: "",
    });
  });

  test("rescueConnectRequest refuses any other port and a missing or oversized state", () => {
    for (const search of [
      "",
      "?state=abc",
      "?connect=1023&state=abc",
      "?connect=65536&state=abc",
      "?connect=80&state=abc",
      "?connect=08080&state=abc",
      "?connect=8080.5&state=abc",
      "?connect=8e3&state=abc",
      "?connect=0x1F90&state=abc",
      "?connect=-8080&state=abc",
      "?connect=%208080&state=abc",
      "?connect=8080@evil.example&state=abc",
      "?connect=evil.example:8080&state=abc",
      "?connect=8080/path&state=abc",
      "?connect=8080",
      "?connect=8080&state=",
      `?connect=8080&state=${"s".repeat(257)}`,
    ]) {
      expect(rescueConnectRequest(search)).toBeNull();
    }
  });

  test("rescueConnectRequest limits the label length and keeps markup as text", () => {
    const request = rescueConnectRequest(
      `?connect=8080&state=abc&label=${encodeURIComponent(`<b>${"x".repeat(200)}`)}`,
    );

    expect(request?.label).toHaveLength(100);
    expect(request?.label.startsWith("<b>xxx")).toBe(true);
  });

  test("rescueConnectTarget is always the loopback address", () => {
    expect(rescueConnectTarget(4321)).toBe("http://127.0.0.1:4321/");
  });

  test("revokeRescueConnection sends DELETE /v1/rescue-connection", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 204 }),
    );

    await revokeRescueConnection();

    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-connection");
    expect(init?.method).toBe("DELETE");
  });

  test("listRescueTasks fetches GET /v1/rescue-tasks", async () => {
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ tasks: [SAMPLE_TASK] }),
    );

    const result = await listRescueTasks();

    expect(result.tasks).toEqual([SAMPLE_TASK]);
    const [path] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-tasks");
  });

  test("getRescueTaskLive fetches GET /v1/rescue-tasks/:id/live", async () => {
    const payload = {
      connected: true,
      driver: "user" as const,
      controlEpoch: 2,
      state: { running: true },
    };

    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(payload),
    );

    const result = await getRescueTaskLive("task/1");

    expect(result).toEqual(payload);
    const [path] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-tasks/task%2F1/live");
  });

  test("delegateRescueTask posts botId and expectedEpoch", async () => {
    const payload = {
      id: "task-1",
      driver: "bot" as const,
      botId: "bot-42",
      controlEpoch: 3,
    };

    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(payload),
    );

    const result = await delegateRescueTask("task-1", "bot-42", 2);

    expect(result).toEqual(payload);
    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-tasks/task-1/delegate");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(
      JSON.stringify({ botId: "bot-42", expectedEpoch: 2 }),
    );
  });

  test("takeControlRescueTask posts expectedEpoch", async () => {
    const payload = {
      id: "task-1",
      driver: "user" as const,
      controlEpoch: 4,
    };

    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(payload),
    );

    const result = await takeControlRescueTask("task-1", 3);

    expect(result).toEqual(payload);
    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-tasks/task-1/take-control");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ expectedEpoch: 3 }));
  });

  test("continueRescueTaskInWorkspace posts botId to continue-in-workspace", async () => {
    const payload = {
      id: "task-1",
      gliaTaskId: "glia-task-1",
      execution: "bot_workspace" as const,
      pendingExecution: null,
      botId: "bot-42",
      driver: "bot" as const,
      controlEpoch: 3,
    };

    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(payload),
    );

    const result = await continueRescueTaskInWorkspace("task-1", "bot-42");

    expect(result).toEqual(payload);
    const [path, init] = fetchSpy.mock.calls[0] ?? [];
    expect(path).toBe("/v1/rescue-tasks/task-1/continue-in-workspace");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ botId: "bot-42" }));
  });

  test("propagates HttpError on epoch conflict", async () => {
    const conflictResponse = () =>
      Response.json(
        { error: "epoch_conflict", driver: "bot", controlEpoch: 5 },
        { status: 409 },
      );

    fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(conflictResponse())
      .mockResolvedValueOnce(conflictResponse());

    await expect(takeControlRescueTask("task-1", 2)).rejects.toMatchObject({
      status: 409,
      message: "epoch_conflict",
    });
    await expect(takeControlRescueTask("task-1", 2)).rejects.toBeInstanceOf(
      HttpError,
    );
  });
});
