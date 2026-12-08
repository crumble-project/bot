import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer as startIdentityServer } from "../app/server";
import { agentResponse } from "../contract/api-responses";
import {
  rescueConnectionTokenResponse,
  rescueContinueInWorkspaceResponse,
  rescueCreateTaskResponse,
  rescueDelegateResponse,
  rescueEpochConflictResponse,
  rescueLiveTaskResponse,
  rescueSandboxLostResponse,
  rescueTakeControlResponse,
  rescueTasksResponse,
} from "../contract/rescue";
import {
  createRescueControlHub,
  RescueEpochConflict,
  RescueSandboxLost,
} from "./control-hub";
import type { BrokerReq, RescueControlEvent } from "./control-hub";

const startServer = (options: Parameters<typeof startIdentityServer>[0]) =>
  startIdentityServer({ ...options, identity: "local" });

setDefaultTimeout(30_000);

type Running = Awaited<ReturnType<typeof startServer>>;

const dirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }

  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);

  return dir;
};

async function signUp(running: Running, suffix: string = crypto.randomUUID()) {
  const response = await fetch(
    new URL("/api/auth/sign-up/email", running.server.url),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: `Test ${suffix}`,
        email: `${suffix}@example.test`,
        password: "correct horse battery staple",
      }),
    },
  );

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    token?: string;
    user?: { id: string };
  };

  return {
    userId: body.user!.id,
    headers: { authorization: `Bearer ${body.token}` },
  };
}

const sampleTaskInput = (gliaTaskId: string) => ({
  gliaTaskId,
  title: "Live control task",
  repo: "crumble-project/bot",
  branch: "feat/control-tunnel",
  baseRev: "abc12345",
  cwd: "/workspace/repo",
  worktree: "/workspace/wt",
  sandboxId: "sbx-control-1",
});

const wsUrlOf = (base: URL, path: string) => {
  const url = new URL(path, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.toString();
};

type BunWebSocketInit = {
  headers?: Record<string, string>;
};

const createBunWebSocket = (url: string, init: BunWebSocketInit): WebSocket =>
  Reflect.construct(WebSocket, [url, init]) as WebSocket;

const openWebSocket = (
  url: string,
  headers: Record<string, string>,
): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = createBunWebSocket(url, { headers });
    let settled = false;

    ws.addEventListener("open", () => {
      if (!settled) {
        settled = true;
        resolve(ws);
      }
    });

    ws.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        reject(new Error("WebSocket failed to open"));
      }
    });

    ws.addEventListener("close", () => {
      if (!settled) {
        settled = true;
        reject(new Error("WebSocket closed before open"));
      }
    });
  });

const waitUntil = async (
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3000,
) => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }

    await Bun.sleep(15);
  }

  throw new Error("Timed out waiting for condition");
};

test("RescueControlHub forwards watch events, fenced RPCs, and rejects mid-RPC drops with sandbox_lost and zero retries", async () => {
  const hub = createRescueControlHub();
  const sent: Array<BrokerReq> = [];
  let closed = false;

  const session = hub.register(
    "glia-unit-1",
    {
      send: (data) => {
        sent.push(JSON.parse(data) as BrokerReq);
      },
      close: () => {
        closed = true;
      },
    },
    "conn-1",
  );

  expect(hub.isConnected("glia-unit-1")).toBe(true);
  expect(hub.isConnected("other-task")).toBe(false);

  const events: Array<RescueControlEvent> = [];
  const watchPromise = hub.attachWatch("glia-unit-1", (event) => {
    events.push(event);
  });

  expect(sent).toHaveLength(1);
  expect(sent[0]).toEqual({
    id: 1,
    method: "attach",
    role: "watch",
  });

  hub.handleMessage(
    session,
    JSON.stringify({
      id: "1",
      driver: "user",
      epoch: 0,
      result: { status: "running", lines: ["hello"] },
    }),
  );

  const watch = await watchPromise;

  expect(watch.driver).toBe("user");
  expect(watch.epoch).toBe(0);
  expect(watch.state).toEqual({ status: "running", lines: ["hello"] });

  hub.handleMessage(
    session,
    JSON.stringify({
      type: "axon_event",
      frame: { kind: "delta", text: "chunk" },
    }),
  );
  hub.handleMessage(
    session,
    JSON.stringify({
      type: "control_changed",
      driver: "bot",
      epoch: 1,
    }),
  );

  expect(events).toEqual([
    { type: "axon_event", frame: { kind: "delta", text: "chunk" } },
    { type: "control_changed", driver: "bot", epoch: 1 },
  ]);

  const rpcPromise = hub.sendRpc("glia-unit-1", 1, "prompt", {
    text: "fix tests",
  });

  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual({
    id: 2,
    method: "prompt",
    epoch: 1,
    params: { text: "fix tests" },
  });

  hub.handleMessage(
    session,
    JSON.stringify({
      id: "2",
      result: { accepted: true },
    }),
  );

  expect(await rpcPromise).toEqual({ accepted: true });

  const conflictPromise = hub.takeControl("glia-unit-1", "user", 0);

  expect(sent).toHaveLength(3);
  hub.handleMessage(
    session,
    JSON.stringify({
      id: "3",
      error: {
        code: "epoch_conflict",
        message: "stale epoch",
        driver: "bot",
        epoch: 1,
      },
    }),
  );

  await expect(conflictPromise).rejects.toBeInstanceOf(RescueEpochConflict);

  const inFlight = hub.sendRpc("glia-unit-1", 1, "abort");
  const sendCountBeforeDrop = sent.length;

  hub.handleClose(session);

  await expect(inFlight).rejects.toBeInstanceOf(RescueSandboxLost);
  await expect(inFlight).rejects.toThrow("sandbox_lost");
  expect(sent.length).toBe(sendCountBeforeDrop);
  expect(hub.isConnected("glia-unit-1")).toBe(false);
  expect(events[events.length - 1]).toEqual({ type: "sandbox_lost" });
  expect(closed).toBe(false);
});

test.serial(
  "unauthorized, wrong-token, wrong-task, and revoked-connection WebSocket upgrades are rejected with 401",
  async () => {
    const dataDir = tempDir("crumble-rescue-ws-auth-");
    const running = await startServer({ dataDir, port: 0 });
    cleanups.push(() => running.close());

    const url = (path: string) => new URL(path, running.server.url);
    const owner = await signUp(running, "ws-auth");

    const conn = rescueConnectionTokenResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection/token"), {
          method: "POST",
          headers: owner.headers,
        })
      ).json(),
    );

    const taskA = rescueCreateTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${conn.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-auth-a")),
        })
      ).json(),
    );

    const taskB = rescueCreateTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${conn.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-auth-b")),
        })
      ).json(),
    );

    const wsUpgradeHeaders = (token?: string): Record<string, string> => ({
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    });

    for (const badToken of [
      undefined,
      `nobody.${"x".repeat(43)}`,
      `${owner.userId}.${"x".repeat(43)}`,
      conn.token,
      taskA.uploadToken,
      taskB.controlToken,
    ]) {
      const res = await fetch(url("/v1/rescue/tasks/glia-auth-a/control"), {
        headers: wsUpgradeHeaders(badToken),
      });

      expect(res.status).toBe(401);
      await expect(
        openWebSocket(
          wsUrlOf(running.server.url, "/v1/rescue/tasks/glia-auth-a/control"),
          badToken ? { authorization: `Bearer ${badToken}` } : {},
        ),
      ).rejects.toThrow();
    }

    const revokeRes = await fetch(url("/v1/rescue-connection"), {
      method: "DELETE",
      headers: owner.headers,
    });

    expect(revokeRes.status).toBe(204);

    const afterRevoke = await fetch(
      url("/v1/rescue/tasks/glia-auth-a/control"),
      {
        headers: wsUpgradeHeaders(taskA.controlToken),
      },
    );

    expect(afterRevoke.status).toBe(401);
    await expect(
      openWebSocket(
        wsUrlOf(running.server.url, "/v1/rescue/tasks/glia-auth-a/control"),
        { authorization: `Bearer ${taskA.controlToken}` },
      ),
    ).rejects.toThrow();
  },
);

test.serial(
  "live Glia broker tunnel serves /live, forwards delegate & take-control with epoch_conflict 409, and fails with 503 sandbox_lost on drop without retry",
  async () => {
    const dataDir = tempDir("crumble-rescue-ws-live-");
    const running = await startServer({ dataDir, port: 0 });
    cleanups.push(() => running.close());

    const url = (path: string) => new URL(path, running.server.url);
    const owner = await signUp(running, "ws-live");

    const bot = agentResponse.parse(
      await (
        await fetch(url("/v1/agents"), {
          method: "POST",
          headers: { ...owner.headers, "content-type": "application/json" },
          body: JSON.stringify({ name: "Live Rescue Bot" }),
        })
      ).json(),
    );

    const conn = rescueConnectionTokenResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection/token"), {
          method: "POST",
          headers: owner.headers,
        })
      ).json(),
    );

    const created = rescueCreateTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${conn.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-live-1")),
        })
      ).json(),
    );

    const offlineLive = rescueLiveTaskResponse.parse(
      await (
        await fetch(url(`/v1/rescue-tasks/${created.id}/live`), {
          headers: owner.headers,
        })
      ).json(),
    );

    expect(offlineLive).toEqual({
      connected: false,
      driver: "user",
      controlEpoch: 0,
    });

    let brokerDriver: "user" | "bot" = "user";
    let brokerEpoch = 0;
    let dropNextRequest = false;
    const receivedReqs: Array<BrokerReq> = [];

    const ws = await openWebSocket(
      wsUrlOf(running.server.url, "/v1/rescue/tasks/glia-live-1/control"),
      { authorization: `Bearer ${created.controlToken}` },
    );

    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    });

    ws.addEventListener("message", (event) => {
      const req = JSON.parse(String(event.data)) as BrokerReq;
      receivedReqs.push(req);

      if (dropNextRequest) {
        ws.close();

        return;
      }

      if (req.method === "attach") {
        ws.send(
          JSON.stringify({
            id: req.id,
            driver: brokerDriver,
            epoch: brokerEpoch,
            result: {
              status: "streaming",
              recentLines: ["Compiling project...", "Tests running"],
            },
          }),
        );

        return;
      }

      if (req.method === "take_control") {
        if (req.expected_epoch !== brokerEpoch) {
          ws.send(
            JSON.stringify({
              id: req.id,
              error: {
                code: "epoch_conflict",
                message: "Expected epoch does not match",
                driver: brokerDriver,
                epoch: brokerEpoch,
              },
            }),
          );

          return;
        }

        brokerDriver = req.driver ?? "user";
        brokerEpoch += 1;
        ws.send(
          JSON.stringify({
            id: req.id,
            driver: brokerDriver,
            epoch: brokerEpoch,
          }),
        );
      }
    });

    await waitUntil(async () => {
      const res = await fetch(url(`/v1/rescue-tasks/${created.id}/live`), {
        headers: owner.headers,
      });
      const body = rescueLiveTaskResponse.parse(await res.json());

      return body.connected;
    });

    const liveRes = await fetch(url(`/v1/rescue-tasks/${created.id}/live`), {
      headers: owner.headers,
    });

    expect(liveRes.status).toBe(200);
    expect(rescueLiveTaskResponse.parse(await liveRes.json())).toEqual({
      connected: true,
      driver: "user",
      controlEpoch: 0,
      state: {
        status: "streaming",
        recentLines: ["Compiling project...", "Tests running"],
      },
    });

    const delegateRes = await fetch(
      url(`/v1/rescue-tasks/${created.id}/delegate`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, expectedEpoch: 0 }),
      },
    );

    expect(delegateRes.status).toBe(200);
    expect(rescueDelegateResponse.parse(await delegateRes.json())).toEqual({
      id: created.id,
      driver: "bot",
      botId: bot.id,
      controlEpoch: 1,
    });

    const tasksAfterDelegate = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: owner.headers })
      ).json(),
    );

    expect(tasksAfterDelegate.tasks[0]).toMatchObject({
      id: created.id,
      driver: "bot",
      botId: bot.id,
      controlEpoch: 1,
    });

    const staleTakeRes = await fetch(
      url(`/v1/rescue-tasks/${created.id}/take-control`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ expectedEpoch: 0 }),
      },
    );

    expect(staleTakeRes.status).toBe(409);
    expect(
      rescueEpochConflictResponse.parse(await staleTakeRes.json()),
    ).toEqual({
      error: "epoch_conflict",
      driver: "bot",
      controlEpoch: 1,
    });

    const takeRes = await fetch(
      url(`/v1/rescue-tasks/${created.id}/take-control`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ expectedEpoch: 1 }),
      },
    );

    expect(takeRes.status).toBe(200);
    expect(rescueTakeControlResponse.parse(await takeRes.json())).toEqual({
      id: created.id,
      driver: "user",
      controlEpoch: 2,
    });

    const tasksAfterTake = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: owner.headers })
      ).json(),
    );

    expect(tasksAfterTake.tasks[0]).toMatchObject({
      id: created.id,
      driver: "user",
      botId: null,
      controlEpoch: 2,
    });

    const reqCountBeforeDrop = receivedReqs.length;
    dropNextRequest = true;

    const droppedDelegateRes = await fetch(
      url(`/v1/rescue-tasks/${created.id}/delegate`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, expectedEpoch: 2 }),
      },
    );

    expect(droppedDelegateRes.status).toBe(503);
    expect(
      rescueSandboxLostResponse.parse(await droppedDelegateRes.json()),
    ).toEqual({
      error: "sandbox_lost",
    });
    expect(receivedReqs.length).toBe(reqCountBeforeDrop + 1);

    const tasksAfterDrop = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: owner.headers })
      ).json(),
    );

    expect(tasksAfterDrop.tasks[0]).toMatchObject({
      id: created.id,
      driver: "user",
      botId: null,
      controlEpoch: 2,
    });
  },
);

test.serial(
  "continue-in-workspace defers while a command is running and moves execution at a safe boundary without changing driver or controlEpoch",
  async () => {
    const dataDir = tempDir("crumble-rescue-continue-ws-");
    const running = await startServer({ dataDir, port: 0 });
    cleanups.push(() => running.close());

    const url = (path: string) => new URL(path, running.server.url);
    const owner = await signUp(running, "continue-ws");

    const bot = agentResponse.parse(
      await (
        await fetch(url("/v1/agents"), {
          method: "POST",
          headers: { ...owner.headers, "content-type": "application/json" },
          body: JSON.stringify({ name: "Workspace Bot" }),
        })
      ).json(),
    );

    const conn = rescueConnectionTokenResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection/token"), {
          method: "POST",
          headers: owner.headers,
        })
      ).json(),
    );

    const liveTask = rescueCreateTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${conn.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-continue-live")),
        })
      ).json(),
    );

    const offlineTask = rescueCreateTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${conn.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-continue-offline")),
        })
      ).json(),
    );

    let brokerDriver: "user" | "bot" = "user";
    let brokerEpoch = 0;
    let commandRunning = true;

    const ws = await openWebSocket(
      wsUrlOf(
        running.server.url,
        "/v1/rescue/tasks/glia-continue-live/control",
      ),
      { authorization: `Bearer ${liveTask.controlToken}` },
    );

    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    });

    ws.addEventListener("message", (event) => {
      const req = JSON.parse(String(event.data)) as BrokerReq;

      if (req.method === "attach") {
        ws.send(
          JSON.stringify({
            id: req.id,
            driver: brokerDriver,
            epoch: brokerEpoch,
            result: {
              running: commandRunning,
            },
          }),
        );

        return;
      }

      if (req.method === "take_control") {
        brokerDriver = req.driver ?? "user";
        brokerEpoch += 1;
        ws.send(
          JSON.stringify({
            id: req.id,
            driver: brokerDriver,
            epoch: brokerEpoch,
          }),
        );
      }
    });

    await waitUntil(async () => {
      const res = await fetch(url(`/v1/rescue-tasks/${liveTask.id}/live`), {
        headers: owner.headers,
      });
      const body = rescueLiveTaskResponse.parse(await res.json());

      return body.connected;
    });

    const delegateRes = await fetch(
      url(`/v1/rescue-tasks/${liveTask.id}/delegate`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id, expectedEpoch: 0 }),
      },
    );

    expect(delegateRes.status).toBe(200);

    const inFlightRes = await fetch(
      url(`/v1/rescue-tasks/${liveTask.id}/continue-in-workspace`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id }),
      },
    );

    expect(inFlightRes.status).toBe(200);
    expect(
      rescueContinueInWorkspaceResponse.parse(await inFlightRes.json()),
    ).toEqual({
      id: liveTask.id,
      gliaTaskId: "glia-continue-live",
      execution: "glia",
      pendingExecution: "bot_workspace",
      botId: bot.id,
      driver: "bot",
      controlEpoch: 1,
    });

    const tasksWhileRunning = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: owner.headers })
      ).json(),
    );
    const liveWhileRunning = tasksWhileRunning.tasks.find(
      (task) => task.id === liveTask.id,
    );

    expect(liveWhileRunning).toMatchObject({
      id: liveTask.id,
      execution: "glia",
      driver: "bot",
      controlEpoch: 1,
    });

    commandRunning = false;

    const idleRes = await fetch(
      url(`/v1/rescue-tasks/${liveTask.id}/continue-in-workspace`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id }),
      },
    );

    expect(idleRes.status).toBe(200);
    expect(
      rescueContinueInWorkspaceResponse.parse(await idleRes.json()),
    ).toEqual({
      id: liveTask.id,
      gliaTaskId: "glia-continue-live",
      execution: "bot_workspace",
      pendingExecution: null,
      botId: bot.id,
      driver: "bot",
      controlEpoch: 1,
    });

    const tasksAfterIdle = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: owner.headers })
      ).json(),
    );
    const liveAfterIdle = tasksAfterIdle.tasks.find(
      (task) => task.id === liveTask.id,
    );

    expect(liveAfterIdle).toMatchObject({
      id: liveTask.id,
      execution: "bot",
      botId: bot.id,
      driver: "bot",
      controlEpoch: 1,
    });

    const offlineRes = await fetch(
      url(`/v1/rescue-tasks/${offlineTask.id}/continue-in-workspace`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id }),
      },
    );

    expect(offlineRes.status).toBe(200);
    expect(
      rescueContinueInWorkspaceResponse.parse(await offlineRes.json()),
    ).toEqual({
      id: offlineTask.id,
      gliaTaskId: "glia-continue-offline",
      execution: "bot_workspace",
      pendingExecution: null,
      botId: bot.id,
      driver: "user",
      controlEpoch: 0,
    });

    const unknownBotRes = await fetch(
      url(`/v1/rescue-tasks/${offlineTask.id}/continue-in-workspace`),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: "nonexistent-bot" }),
      },
    );

    expect(unknownBotRes.status).toBe(400);

    const unknownTaskRes = await fetch(
      url("/v1/rescue-tasks/nonexistent-task/continue-in-workspace"),
      {
        method: "POST",
        headers: { ...owner.headers, "content-type": "application/json" },
        body: JSON.stringify({ botId: bot.id }),
      },
    );

    expect(unknownTaskRes.status).toBe(404);
  },
);
