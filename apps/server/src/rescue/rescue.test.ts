import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  rescueResponse,
  startServer as startIdentityServer,
} from "../app/server";
import { agentResponse } from "../contract/api-responses";
import { agentInput } from "../contract/agents";
import { parseRequestId } from "../shared/request-ids";
import {
  MAX_RESCUE_ARTIFACT_BYTES,
  rescueArtifactNameSchema,
  rescueArtifactSummaryResponse,
  rescueBotsResponse,
  rescueCompleteTaskResponse,
  rescueConnectionStatusResponse,
  rescueConnectionTokenResponse,
  rescueCreateTaskResponse,
  rescueDelegateResponse,
  rescueEpochConflictResponse,
  rescueRestoredResponse,
  rescueScopedConnectionResponse,
  rescueTakeControlResponse,
  rescueTaskResponse,
  rescueTasksResponse,
} from "../contract/rescue";
import { standaloneBots } from "../bots/bots-test-support";
import { testAPI } from "../../test/support/api";
import { Store } from "../../test/support/store";
import { takeNotices } from "../../test/support/notices";
import { RescueBlobStore } from "./blob-store";
import { RESCUE_TOKEN_HEADER } from "./rescue-api";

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

const sha256Hex = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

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
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  const body = (await response.json()) as {
    token?: string;
    user?: { id: string };
  };

  expect(body.token).toEqual(expect.any(String));
  expect(body.user?.id).toEqual(expect.any(String));

  return {
    userId: body.user!.id,
    headers: { authorization: `Bearer ${body.token}` },
    cookie,
  };
}

const sampleTaskInput = (gliaTaskId = `glia-${crypto.randomUUID()}`) => ({
  gliaTaskId,
  title: "Fix flaky migration",
  repo: "crumble-project/bot",
  branch: "fix/rescue",
  baseRev: "deadbeef1234",
  cwd: "/workspace/repo",
  worktree: "/workspace/wt",
  sandboxId: "sbx-1",
});

test("a closing server answers a rescue request with 503 and opens no account", async () => {
  const forwarded: string[] = [];

  const response = await rescueResponse(
    new Request("http://localhost/v1/rescue/connection", {
      headers: { authorization: `Bearer account.${"s".repeat(43)}` },
    }),
    {
      closed: true,
      hasUser: () => true,
      forward: async (userId) => {
        forwarded.push(userId);

        return new Response();
      },
    },
  );

  expect(response?.status).toBe(503);
  expect(response?.headers.get("cache-control")).toBe("no-store");
  expect(forwarded).toEqual([]);
});

test.serial(
  "connection issuance, verification, revocation, fail-closed 401, and Better Auth isolation",
  async () => {
    const dataDir = tempDir("crumble-rescue-conn-");
    const running = await startServer({ dataDir, port: 0 });
    cleanups.push(() => running.close());

    const url = (path: string) => new URL(path, running.server.url);
    const accountA = await signUp(running, "rescue-a");
    const accountB = await signUp(running, "rescue-b");
    const blobsDir = join(dataDir, "users", accountA.userId, "rescue", "blobs");

    const initialStatus = await fetch(url("/v1/rescue-connection"), {
      headers: accountA.headers,
    });

    expect(initialStatus.status).toBe(200);
    expect(
      rescueConnectionStatusResponse.parse(await initialStatus.json()),
    ).toEqual({
      connected: false,
      connectionId: null,
      issuedAt: null,
      connections: [],
    });

    const issuedRes = await fetch(url("/v1/rescue-connection/token"), {
      method: "POST",
      headers: accountA.headers,
    });

    expect(issuedRes.status).toBe(200);
    const first = rescueConnectionTokenResponse.parse(await issuedRes.json());

    expect(first.token).toMatch(
      new RegExp(`^${accountA.userId}\\.[A-Za-z0-9_-]{43}$`),
    );

    const statusText = await (
      await fetch(url("/v1/rescue-connection"), { headers: accountA.headers })
    ).text();

    expect(statusText).not.toContain(first.token.split(".")[1]!);
    expect(
      rescueConnectionStatusResponse.parse(JSON.parse(statusText)),
    ).toEqual({
      connected: true,
      connectionId: first.connectionId,
      issuedAt: first.issuedAt,
      connections: [
        { id: first.connectionId, label: "", issuedAt: first.issuedAt },
      ],
    });

    const db = new Database(
      join(dataDir, "users", accountA.userId, "store.sqlite"),
      { readonly: true },
    );

    const connRow = db
      .query(
        "SELECT id, token_hash, status, issued_at, revoked_at FROM rescue_connections WHERE id = ?",
      )
      .get(first.connectionId) as Record<string, unknown>;

    db.close();
    expect(connRow).toEqual({
      id: first.connectionId,
      token_hash: sha256Hex(first.token),
      status: "active",
      issued_at: first.issuedAt,
      revoked_at: null,
    });
    expect(JSON.stringify(connRow)).not.toContain(first.token.split(".")[1]!);

    const scopedConn = await fetch(url("/v1/rescue/connection"), {
      headers: { authorization: `Bearer ${first.token}` },
    });

    expect(scopedConn.status).toBe(200);
    expect(scopedConn.headers.get("cache-control")).toBe("no-store");
    expect(
      rescueScopedConnectionResponse.parse(await scopedConn.json()),
    ).toEqual({
      connectionId: first.connectionId,
      status: "active",
      issuedAt: first.issuedAt,
    });

    const otherIssued = rescueConnectionTokenResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection/token"), {
          method: "POST",
          headers: accountB.headers,
        })
      ).json(),
    );

    for (const path of [
      "/v1/agents",
      "/v1/providers",
      "/v1/rescue-connection",
      "/v1/rescue-tasks",
    ]) {
      expect(
        (
          await fetch(url(path), {
            headers: { authorization: `Bearer ${first.token}` },
          })
        ).status,
      ).toBe(401);
    }

    const rotatedRes = await fetch(url("/v1/rescue-connection/token"), {
      method: "POST",
      headers: accountA.headers,
    });

    expect(rotatedRes.status).toBe(200);
    const second = rescueConnectionTokenResponse.parse(await rotatedRes.json());

    expect(second.connectionId).not.toBe(first.connectionId);
    expect(
      (
        await fetch(url("/v1/rescue/connection"), {
          headers: { authorization: `Bearer ${first.token}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(url("/v1/rescue/connection"), {
          headers: { authorization: `Bearer ${second.token}` },
        })
      ).status,
    ).toBe(200);

    const createdRes = await fetch(url("/v1/rescue/tasks"), {
      method: "POST",
      headers: {
        authorization: `Bearer ${second.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(sampleTaskInput("task-before-revoke")),
    });

    expect(createdRes.status).toBe(201);
    const created = rescueCreateTaskResponse.parse(await createdRes.json());

    const payload = new TextEncoder().encode("saved-bundle-bytes");

    expect(
      (
        await fetch(
          url("/v1/rescue/tasks/task-before-revoke/artifacts/bundle"),
          {
            method: "PUT",
            headers: { authorization: `Bearer ${created.uploadToken}` },
            body: payload,
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(url("/v1/rescue/tasks/task-before-revoke/complete"), {
          method: "POST",
          headers: { authorization: `Bearer ${created.uploadToken}` },
        })
      ).status,
    ).toBe(200);

    const blobsBeforeRevoke = readdirSync(blobsDir).sort();

    const revokeRes = await fetch(url("/v1/rescue-connection"), {
      method: "DELETE",
      headers: {
        cookie: accountA.cookie,
        origin: running.server.url.origin,
      },
    });

    expect(revokeRes.status).toBe(204);
    expect(
      rescueConnectionStatusResponse.parse(
        await (
          await fetch(url("/v1/rescue-connection"), {
            headers: accountA.headers,
          })
        ).json(),
      ),
    ).toEqual({
      connected: false,
      connectionId: null,
      issuedAt: null,
      connections: [],
    });

    const dbAfterRevoke = new Database(
      join(dataDir, "users", accountA.userId, "store.sqlite"),
      { readonly: true },
    );

    const revokedRow = dbAfterRevoke
      .query("SELECT status, revoked_at FROM rescue_connections WHERE id = ?")
      .get(second.connectionId) as {
      status: string;
      revoked_at: string | null;
    };

    dbAfterRevoke.close();
    expect(revokedRow.status).toBe("revoked");
    expect(revokedRow.revoked_at).toEqual(expect.any(String));

    const tasksAfterRevoke = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: accountA.headers })
      ).json(),
    );

    expect(tasksAfterRevoke.tasks).toHaveLength(1);
    expect(tasksAfterRevoke.tasks[0]).toMatchObject({
      id: created.id,
      gliaTaskId: "task-before-revoke",
      saveState: "saved",
      artifacts: [
        {
          name: "bundle",
          sha256: sha256Hex(payload),
          size: payload.byteLength,
        },
      ],
    });

    const refusedHeaders = new Set<string>();

    for (const headers of [
      {},
      accountA.headers,
      { ...accountA.headers, [RESCUE_TOKEN_HEADER]: second.token },
      { [RESCUE_TOKEN_HEADER]: second.token },
      { authorization: `Bearer ${second.token}` },
      { authorization: `Bearer ${created.uploadToken}` },
      { authorization: `Bearer ${created.controlToken}` },
      { authorization: `Bearer nobody.${second.token.split(".")[1]}` },
      { authorization: `Bearer ${accountA.userId}.${"x".repeat(43)}` },
      {
        authorization: `Bearer ${accountA.userId}.${otherIssued.token.split(".")[1]}`,
      },
      {
        authorization: `Bearer ${accountA.userId}.${"x".repeat(43)}`,
        [RESCUE_TOKEN_HEADER]: second.token,
      },
    ]) {
      const refusedConn = await fetch(url("/v1/rescue/connection"), {
        headers,
      });

      expect(refusedConn.status).toBe(401);
      expect(refusedConn.headers.get("cache-control")).toBe("no-store");
      expect(await refusedConn.json()).toEqual({
        error: "Rescue token required",
      });
      refusedHeaders.add(
        JSON.stringify(
          [...refusedConn.headers].filter(([name]) => name !== "date"),
        ),
      );
    }

    expect(refusedHeaders.size).toBe(1);
    expect(readdirSync(join(dataDir, "users"))).not.toContain("nobody");

    const unauthBytes = new TextEncoder().encode("must-never-be-saved");

    for (const token of [
      second.token,
      created.uploadToken,
      created.controlToken,
    ]) {
      const putAttempt = await fetch(
        url("/v1/rescue/tasks/task-before-revoke/artifacts/rejected"),
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
          body: unauthBytes,
        },
      );

      expect(putAttempt.status).toBe(401);
      expect(putAttempt.headers.get("cache-control")).toBe("no-store");
    }

    expect(readdirSync(blobsDir).sort()).toEqual(blobsBeforeRevoke);
    expect(existsSync(join(blobsDir, sha256Hex(unauthBytes)))).toBe(false);
    expect(readdirSync(join(blobsDir, ".tmp"))).toEqual([]);
  },
);

test("unauthenticated or mismatched requests fail timingSafeEqual check before reading body streams", async () => {
  const dir = tempDir("crumble-rescue-unread-");
  const store = new Store(dir);
  cleanups.push(() => store.close());

  const runtime: any = {
    openChat: async () => "c1",
    prepareInput: async (_a: unknown, text: string) => ({
      modelContent: text,
      data: { text },
    }),
    submit: async () => "sub-1",
    wait: async () => ({ status: "done" }),
    snapshot: async () => ({
      conversationId: "c1",
      messages: [],
      live: null,
      status: "idle",
      updatedAt: Date.now(),
    }),
    abort: async () => {},
    deleteAgent: async () => {},
    history: async () => ({ messages: [] }),
    jobs: async () => [],
    close: async () => {},
  };

  const token = "t".repeat(40);
  const service = standaloneBots(store, runtime);
  const app = testAPI(service, token);

  const issued = rescueConnectionTokenResponse.parse(
    await (
      await app.request("/v1/rescue-connection/token", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      })
    ).json(),
  );

  const created = rescueCreateTaskResponse.parse(
    await (
      await app.request("/v1/rescue/tasks", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          [RESCUE_TOKEN_HEADER]: issued.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(sampleTaskInput("task-unread")),
      })
    ).json(),
  );

  let readCount = 0;

  const untriggeredBody = () =>
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          readCount++;
          controller.enqueue(new TextEncoder().encode("should-not-be-read"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );

  const invalidRes = await app.request("/v1/rescue/tasks", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      [RESCUE_TOKEN_HEADER]: `test-account.${"x".repeat(43)}`,
      "content-type": "application/json",
    },
    body: untriggeredBody(),
  });

  expect(invalidRes.status).toBe(401);
  expect(readCount).toBe(0);

  const wrongTaskUpload = await app.request(
    "/v1/rescue/tasks/other-task/artifacts/bundle",
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        [RESCUE_TOKEN_HEADER]: created.uploadToken,
      },
      body: untriggeredBody(),
    },
  );

  expect(wrongTaskUpload.status).toBe(401);
  expect(readCount).toBe(0);

  const uploadOnCreate = await app.request("/v1/rescue/tasks", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      [RESCUE_TOKEN_HEADER]: created.uploadToken,
      "content-type": "application/json",
    },
    body: untriggeredBody(),
  });

  expect(uploadOnCreate.status).toBe(401);
  expect(readCount).toBe(0);

  const tooBigHeader = await app.request(
    "/v1/rescue/tasks/task-unread/artifacts/bundle",
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        [RESCUE_TOKEN_HEADER]: created.uploadToken,
        "content-length": String(MAX_RESCUE_ARTIFACT_BYTES + 1),
      },
      body: "x",
    },
  );

  expect(tooBigHeader.status).toBe(413);

  const oversizedJson = await app.request("/v1/rescue/tasks", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      [RESCUE_TOKEN_HEADER]: issued.token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ...sampleTaskInput("task-oversized-json"),
      title: "x".repeat(1_200_000),
    }),
  });

  expect(oversizedJson.status).toBe(413);

  const overStream = await store.runtime.runPromise(
    RescueBlobStore.use((blobs) =>
      blobs.put(new Blob(["too-large-payload"]).stream(), { maxBytes: 4 }),
    ).pipe(Effect.flip),
  );

  expect(overStream).toMatchObject({ _tag: "RescueBlobTooLarge", limit: 4 });
  expect(readdirSync(join(dir, "rescue", "blobs", ".tmp"))).toEqual([]);
});

test.serial(
  "uploadToken is write-only, durable fsynced save of bundle + sessions.tar, SHA-256 verification, and restore keeps durable copy",
  async () => {
    const dataDir = tempDir("crumble-rescue-flow-");
    let running = await startServer({ dataDir, port: 0 });

    const closeRunning = async () => {
      await running.close();
    };

    cleanups.push(closeRunning);

    const url = (path: string) => new URL(path, running.server.url);
    const owner = await signUp(running, "rescue-flow");

    const bot = agentResponse.parse(
      await (
        await fetch(url("/v1/agents"), {
          method: "POST",
          headers: { ...owner.headers, "content-type": "application/json" },
          body: JSON.stringify({ name: "Rescue Bot" }),
        })
      ).json(),
    );

    const connection = rescueConnectionTokenResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection/token"), {
          method: "POST",
          headers: owner.headers,
        })
      ).json(),
    );

    const connHeaders = { authorization: `Bearer ${connection.token}` };

    const createdRes = await fetch(url("/v1/rescue/tasks"), {
      method: "POST",
      headers: { ...connHeaders, "content-type": "application/json" },
      body: JSON.stringify(sampleTaskInput("glia-task-1")),
    });

    expect(createdRes.status).toBe(201);
    const created = rescueCreateTaskResponse.parse(await createdRes.json());

    expect(created).toMatchObject({
      gliaTaskId: "glia-task-1",
      driver: "user",
      controlEpoch: 0,
      execution: "glia",
      saveState: "none",
    });
    expect(created.uploadToken).toMatch(
      new RegExp(`^${owner.userId}\\.[A-Za-z0-9_-]{43}$`),
    );
    expect(created.controlToken).toMatch(
      new RegExp(`^${owner.userId}\\.[A-Za-z0-9_-]{43}$`),
    );
    expect(created.uploadToken).not.toBe(created.controlToken);

    const duplicate = await fetch(url("/v1/rescue/tasks"), {
      method: "POST",
      headers: { ...connHeaders, "content-type": "application/json" },
      body: JSON.stringify(sampleTaskInput("glia-task-1")),
    });

    expect(duplicate.status).toBe(409);

    const uploadHeaders = { authorization: `Bearer ${created.uploadToken}` };
    const controlHeaders = { authorization: `Bearer ${created.controlToken}` };

    for (const headers of [uploadHeaders, controlHeaders]) {
      expect(
        (await fetch(url("/v1/rescue/connection"), { headers })).status,
      ).toBe(401);
      expect(
        (await fetch(url("/v1/rescue/tasks/glia-task-1"), { headers })).status,
      ).toBe(401);
      expect(
        (
          await fetch(url("/v1/rescue/tasks/glia-task-1/artifacts/bundle"), {
            headers,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(url("/v1/rescue/tasks/glia-task-1/restored"), {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(401);
      expect((await fetch(url("/v1/agents"), { headers })).status).toBe(401);
      expect((await fetch(url("/v1/providers"), { headers })).status).toBe(401);
    }

    expect(
      (
        await fetch(url("/v1/rescue/tasks/glia-task-1/artifacts/bundle"), {
          method: "PUT",
          headers: controlHeaders,
          body: "nope",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(url("/v1/rescue/tasks/glia-task-1/complete"), {
          method: "POST",
          headers: controlHeaders,
        })
      ).status,
    ).toBe(401);

    expect(rescueArtifactNameSchema.safeParse(".").success).toBe(false);
    expect(rescueArtifactNameSchema.safeParse("..").success).toBe(false);

    for (const badName of ["a%20b", "bad!name", "%252e", "x".repeat(129)]) {
      expect(
        (
          await fetch(
            url(`/v1/rescue/tasks/glia-task-1/artifacts/${badName}`),
            {
              method: "PUT",
              headers: uploadHeaders,
              body: "data",
            },
          )
        ).status,
      ).toBe(400);
    }

    const blobsDir = join(dataDir, "users", owner.userId, "rescue", "blobs");
    const badBytes = new TextEncoder().encode("corrupt-payload");

    const mismatchRes = await fetch(
      url("/v1/rescue/tasks/glia-task-1/artifacts/bundle"),
      {
        method: "PUT",
        headers: {
          ...uploadHeaders,
          "x-rescue-sha256": "0".repeat(64),
        },
        body: badBytes,
      },
    );

    expect(mismatchRes.status).toBe(400);
    expect(existsSync(join(blobsDir, sha256Hex(badBytes)))).toBe(false);
    expect(readdirSync(join(blobsDir, ".tmp"))).toEqual([]);

    let syncCount = 0;
    const origOpen = fs.open.bind(fs);

    const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      const targetPath = String(args[0]);

      if (targetPath.includes(join("rescue", "blobs"))) {
        const origSync = handle.sync.bind(handle);

        handle.sync = async () => {
          syncCount++;

          return origSync();
        };
      }

      return handle;
    });

    const bundleBytes = new Uint8Array(1_500_000);

    for (let i = 0; i < bundleBytes.length; i++) {
      bundleBytes[i] = (i * 31) & 0xff;
    }

    const sessionsBytes = new TextEncoder().encode("tar-archive-contents");
    const bundleHash = sha256Hex(bundleBytes);
    const sessionsHash = sha256Hex(sessionsBytes);

    try {
      const putBundle = await fetch(
        url("/v1/rescue/tasks/glia-task-1/artifacts/bundle"),
        {
          method: "PUT",
          headers: {
            ...uploadHeaders,
            "x-rescue-sha256": bundleHash.toUpperCase(),
          },
          body: bundleBytes,
        },
      );

      expect(putBundle.status).toBe(200);
      expect(
        rescueArtifactSummaryResponse.parse(await putBundle.json()),
      ).toEqual({
        name: "bundle",
        sha256: bundleHash,
        size: bundleBytes.byteLength,
      });

      const putSessionsInitial = await fetch(
        url("/v1/rescue/tasks/glia-task-1/artifacts/sessions.tar"),
        {
          method: "PUT",
          headers: uploadHeaders,
          body: "initial-sessions",
        },
      );

      expect(putSessionsInitial.status).toBe(200);

      const putSessions = await fetch(
        url("/v1/rescue/tasks/glia-task-1/artifacts/sessions.tar"),
        {
          method: "PUT",
          headers: {
            ...uploadHeaders,
            "x-rescue-sha256": sessionsHash,
          },
          body: sessionsBytes,
        },
      );

      expect(putSessions.status).toBe(200);
      expect(
        rescueArtifactSummaryResponse.parse(await putSessions.json()),
      ).toEqual({
        name: "sessions.tar",
        sha256: sessionsHash,
        size: sessionsBytes.byteLength,
      });
    } finally {
      openSpy.mockRestore();
    }

    expect(syncCount).toBe(6);
    expect(existsSync(join(blobsDir, bundleHash))).toBe(true);
    expect(existsSync(join(blobsDir, sessionsHash))).toBe(true);
    expect(readdirSync(join(blobsDir, ".tmp"))).toEqual([]);

    const completeRes = await fetch(
      url("/v1/rescue/tasks/glia-task-1/complete"),
      {
        method: "POST",
        headers: { ...uploadHeaders, "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "session-final-1" }),
      },
    );

    expect(completeRes.status).toBe(200);
    const completed = rescueCompleteTaskResponse.parse(
      await completeRes.json(),
    );

    expect(completed).toEqual({
      id: created.id,
      gliaTaskId: "glia-task-1",
      saveState: "saved",
      savedAt: expect.any(String),
      driver: "user",
      execution: "glia",
    });

    const executions = await (
      await fetch(url("/v1/executions"), { headers: owner.headers })
    ).json();

    expect(executions).toEqual([]);
    const history = await (
      await fetch(url(`/v1/agents/${bot.id}/chat/history`), {
        headers: owner.headers,
      })
    ).json();

    expect(history.messages).toEqual([]);

    await running.close();
    running = await startServer({ dataDir, port: 0 });
    const reopenedUrl = (path: string) => new URL(path, running.server.url);

    const taskDetailRes = await fetch(
      reopenedUrl("/v1/rescue/tasks/glia-task-1"),
      { headers: connHeaders },
    );

    expect(taskDetailRes.status).toBe(200);
    const taskDetail = rescueTaskResponse.parse(await taskDetailRes.json());

    expect(taskDetail).toMatchObject({
      id: created.id,
      gliaTaskId: "glia-task-1",
      sessionId: "session-final-1",
      taskState: "finished",
      saveState: "saved",
      execution: "glia",
      driver: "user",
      botId: null,
      controlEpoch: 0,
      artifacts: [
        { name: "bundle", sha256: bundleHash, size: bundleBytes.byteLength },
        {
          name: "sessions.tar",
          sha256: sessionsHash,
          size: sessionsBytes.byteLength,
        },
      ],
    });
    expect(JSON.stringify(taskDetail)).not.toContain(
      created.uploadToken.split(".")[1]!,
    );
    expect(JSON.stringify(taskDetail)).not.toContain(
      created.controlToken.split(".")[1]!,
    );

    const downloadBundle = await fetch(
      reopenedUrl("/v1/rescue/tasks/glia-task-1/artifacts/bundle"),
      { headers: connHeaders },
    );

    expect(downloadBundle.status).toBe(200);
    expect(downloadBundle.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(downloadBundle.headers.get("x-rescue-sha256")).toBe(bundleHash);
    expect(new Uint8Array(await downloadBundle.arrayBuffer())).toEqual(
      bundleBytes,
    );

    const downloadSessions = await fetch(
      reopenedUrl("/v1/rescue/tasks/glia-task-1/artifacts/sessions.tar"),
      { headers: connHeaders },
    );

    expect(downloadSessions.status).toBe(200);
    expect(downloadSessions.headers.get("x-rescue-sha256")).toBe(sessionsHash);
    expect(new Uint8Array(await downloadSessions.arrayBuffer())).toEqual(
      sessionsBytes,
    );

    const restoredRes = await fetch(
      reopenedUrl("/v1/rescue/tasks/glia-task-1/restored"),
      {
        method: "POST",
        headers: connHeaders,
      },
    );

    expect(restoredRes.status).toBe(200);
    expect(rescueRestoredResponse.parse(await restoredRes.json())).toEqual({
      id: created.id,
      gliaTaskId: "glia-task-1",
      execution: "laptop",
      restoredAt: expect.any(String),
    });

    const afterRestore = rescueTaskResponse.parse(
      await (
        await fetch(reopenedUrl("/v1/rescue/tasks/glia-task-1"), {
          headers: connHeaders,
        })
      ).json(),
    );

    expect(afterRestore.saveState).toBe("saved");
    expect(afterRestore.execution).toBe("laptop");
    expect(afterRestore.artifacts).toHaveLength(2);
    expect(existsSync(join(blobsDir, bundleHash))).toBe(true);
    expect(existsSync(join(blobsDir, sessionsHash))).toBe(true);
  },
);

test.serial(
  "complete fails with 409 if a recorded artifact blob is missing from disk",
  async () => {
    const dataDir = tempDir("crumble-rescue-missing-blob-");
    const running = await startServer({ dataDir, port: 0 });
    cleanups.push(() => running.close());

    const url = (path: string) => new URL(path, running.server.url);
    const owner = await signUp(running, "rescue-missing");

    const connection = rescueConnectionTokenResponse.parse(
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
            authorization: `Bearer ${connection.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-missing-blob")),
        })
      ).json(),
    );

    const artifact = rescueArtifactSummaryResponse.parse(
      await (
        await fetch(
          url("/v1/rescue/tasks/glia-missing-blob/artifacts/bundle"),
          {
            method: "PUT",
            headers: { authorization: `Bearer ${created.uploadToken}` },
            body: "blob-content",
          },
        )
      ).json(),
    );

    rmSync(
      join(dataDir, "users", owner.userId, "rescue", "blobs", artifact.sha256),
    );

    const completeRes = await fetch(
      url("/v1/rescue/tasks/glia-missing-blob/complete"),
      {
        method: "POST",
        headers: { authorization: `Bearer ${created.uploadToken}` },
      },
    );

    expect(completeRes.status).toBe(409);

    const taskDetail = rescueTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks/glia-missing-blob"), {
          headers: { authorization: `Bearer ${connection.token}` },
        })
      ).json(),
    );

    expect(taskDetail.saveState).toBe("none");
    expect(taskDetail.taskState).toBe("active");
  },
);

test.serial(
  "concurrent and racing delegate / take-control CAS on control_epoch lets one win and returns 409 to loser",
  async () => {
    const dataDir = tempDir("crumble-rescue-cas-");
    const running = await startServer({ dataDir, port: 0 });
    cleanups.push(() => running.close());

    const url = (path: string) => new URL(path, running.server.url);
    const owner = await signUp(running, "rescue-cas");
    const jsonHeaders = {
      ...owner.headers,
      "content-type": "application/json",
    };

    const botA = agentResponse.parse(
      await (
        await fetch(url("/v1/agents"), {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ name: "Bot A" }),
        })
      ).json(),
    );

    const botB = agentResponse.parse(
      await (
        await fetch(url("/v1/agents"), {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ name: "Bot B" }),
        })
      ).json(),
    );

    const connection = rescueConnectionTokenResponse.parse(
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
            authorization: `Bearer ${connection.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput("glia-cas-task")),
        })
      ).json(),
    );

    const firstDelegate = await fetch(
      url(`/v1/rescue-tasks/${created.id}/delegate`),
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botId: botA.id, expectedEpoch: 0 }),
      },
    );

    expect(firstDelegate.status).toBe(200);
    expect(rescueDelegateResponse.parse(await firstDelegate.json())).toEqual({
      id: created.id,
      driver: "bot",
      botId: botA.id,
      controlEpoch: 1,
    });

    const staleDelegate = await fetch(
      url(`/v1/rescue-tasks/${created.id}/delegate`),
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botId: botB.id, expectedEpoch: 0 }),
      },
    );

    expect(staleDelegate.status).toBe(409);
    expect(
      rescueEpochConflictResponse.parse(await staleDelegate.json()),
    ).toEqual({
      error: "epoch_conflict",
      driver: "bot",
      controlEpoch: 1,
    });

    const [raceDelegate, raceTakeControl] = await Promise.all([
      fetch(url(`/v1/rescue-tasks/${created.id}/delegate`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botId: botB.id, expectedEpoch: 1 }),
      }),
      fetch(url(`/v1/rescue-tasks/${created.id}/take-control`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedEpoch: 1 }),
      }),
    ]);

    const raceResults = [
      { status: raceDelegate.status, body: await raceDelegate.json() },
      { status: raceTakeControl.status, body: await raceTakeControl.json() },
    ];

    expect(raceResults.map((result) => result.status).sort()).toEqual([
      200, 409,
    ]);
    const winner = raceResults.find((result) => result.status === 200)!;
    const loser = raceResults.find((result) => result.status === 409)!;

    const winnerDriver = (winner.body as { driver: "user" | "bot" }).driver;

    expect((winner.body as { controlEpoch: number }).controlEpoch).toBe(2);
    expect(rescueEpochConflictResponse.parse(loser.body)).toEqual({
      error: "epoch_conflict",
      driver: winnerDriver,
      controlEpoch: 2,
    });

    const fiveWay = await Promise.all([
      fetch(url(`/v1/rescue-tasks/${created.id}/take-control`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedEpoch: 2 }),
      }),
      fetch(url(`/v1/rescue-tasks/${created.id}/delegate`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botId: botA.id, expectedEpoch: 2 }),
      }),
      fetch(url(`/v1/rescue-tasks/${created.id}/delegate`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botId: botB.id, expectedEpoch: 2 }),
      }),
      fetch(url(`/v1/rescue-tasks/${created.id}/take-control`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedEpoch: 2 }),
      }),
      fetch(url(`/v1/rescue-tasks/${created.id}/delegate`), {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ botId: botA.id, expectedEpoch: 2 }),
      }),
    ]);

    const fiveStatuses = fiveWay.map((res) => res.status);

    expect(fiveStatuses.filter((status) => status === 200)).toHaveLength(1);
    expect(fiveStatuses.filter((status) => status === 409)).toHaveLength(4);

    const taken = await fetch(
      url(`/v1/rescue-tasks/${created.id}/take-control`),
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedEpoch: 3 }),
      },
    );

    expect(taken.status).toBe(200);
    expect(rescueTakeControlResponse.parse(await taken.json())).toEqual({
      id: created.id,
      driver: "user",
      controlEpoch: 4,
    });

    const unknownBot = await fetch(
      url(`/v1/rescue-tasks/${created.id}/delegate`),
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          botId: crypto.randomUUID(),
          expectedEpoch: 4,
        }),
      },
    );

    expect(unknownBot.status).toBe(400);

    const missingTask = await fetch(
      url(`/v1/rescue-tasks/${crypto.randomUUID()}/take-control`),
      {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ expectedEpoch: 0 }),
      },
    );

    expect(missingTask.status).toBe(404);
  },
);

async function connectedOwner(prefix: string) {
  const dataDir = tempDir(`crumble-${prefix}-`);
  const running = await startServer({ dataDir, port: 0 });
  cleanups.push(() => running.close());

  const url = (path: string) => new URL(path, running.server.url);
  const owner = await signUp(running, prefix);
  const jsonHeaders = { ...owner.headers, "content-type": "application/json" };

  const issue = async (label?: string) => {
    const response = await fetch(url("/v1/rescue-connection/token"), {
      method: "POST",
      headers: label === undefined ? owner.headers : jsonHeaders,
      ...(label !== undefined && { body: JSON.stringify({ label }) }),
    });

    expect(response.status).toBe(200);

    return rescueConnectionTokenResponse.parse(await response.json());
  };

  const createBot = async (name: string) =>
    agentResponse.parse(
      await (
        await fetch(url("/v1/agents"), {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ name }),
        })
      ).json(),
    );

  const createTask = async (token: string, gliaTaskId: string) =>
    rescueCreateTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(sampleTaskInput(gliaTaskId)),
        })
      ).json(),
    );

  const scopedStatus = async (token: string) =>
    (
      await fetch(url("/v1/rescue/connection"), {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;

  const tokenPost = (token: string, path: string, body: object) =>
    fetch(url(path), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  return {
    url,
    owner,
    jsonHeaders,
    issue,
    createBot,
    createTask,
    scopedStatus,
    tokenPost,
  };
}

test.serial(
  "a connection token gets 401 on the session delegate route",
  async () => {
    const { issue, createBot, createTask, tokenPost } =
      await connectedOwner("rescue-session-401");
    const bot = await createBot("Ada");
    const connection = await issue();
    const created = await createTask(connection.token, "glia-session-401");

    const delegated = await tokenPost(
      connection.token,
      `/v1/rescue-tasks/${created.id}/delegate`,
      { botId: bot.id, expectedEpoch: 0 },
    );

    expect(delegated.status).toBe(401);

    const taken = await tokenPost(
      connection.token,
      `/v1/rescue-tasks/${created.id}/take-control`,
      { expectedEpoch: 0 },
    );

    expect(taken.status).toBe(401);
  },
);

test.serial(
  "issuing a second connection token keeps the first valid",
  async () => {
    const { url, owner, issue, scopedStatus, createTask } =
      await connectedOwner("rescue-two-conn");
    const first = await issue("laptop");
    const second = await issue("desktop");

    expect(second.connectionId).not.toBe(first.connectionId);
    expect(await scopedStatus(first.token)).toBe(200);
    expect(await scopedStatus(second.token)).toBe(200);

    const status = rescueConnectionStatusResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection"), { headers: owner.headers })
      ).json(),
    );

    expect(status.connected).toBe(true);
    expect(status.connections).toEqual([
      { id: first.connectionId, label: "laptop", issuedAt: first.issuedAt },
      { id: second.connectionId, label: "desktop", issuedAt: second.issuedAt },
    ]);

    const fromFirst = await createTask(first.token, "glia-from-first");
    const fromSecond = await createTask(second.token, "glia-from-second");

    const tasks = rescueTasksResponse.parse(
      await (
        await fetch(url("/v1/rescue-tasks"), { headers: owner.headers })
      ).json(),
    );

    expect(
      tasks.tasks.find((task) => task.id === fromFirst.id)?.connectionId,
    ).toBe(first.connectionId);
    expect(
      tasks.tasks.find((task) => task.id === fromSecond.id)?.connectionId,
    ).toBe(second.connectionId);
  },
);

test.serial(
  "a connection label is optional and limited in length",
  async () => {
    const { url, owner, jsonHeaders, issue } =
      await connectedOwner("rescue-label");
    const unlabeled = await issue();

    const tooLong = await fetch(url("/v1/rescue-connection/token"), {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ label: "x".repeat(101) }),
    });

    expect(tooLong.status).toBe(400);

    const status = rescueConnectionStatusResponse.parse(
      await (
        await fetch(url("/v1/rescue-connection"), { headers: owner.headers })
      ).json(),
    );

    expect(status.connections).toEqual([
      { id: unlabeled.connectionId, label: "", issuedAt: unlabeled.issuedAt },
    ]);
  },
);

test.serial("revoking one connection leaves the other valid", async () => {
  const { url, owner, issue, scopedStatus, createTask } =
    await connectedOwner("rescue-revoke-one");
  const first = await issue("laptop");
  const second = await issue("desktop");
  const fromFirst = await createTask(first.token, "glia-revoked-conn");
  const fromSecond = await createTask(second.token, "glia-kept-conn");

  const revoked = await fetch(
    url(`/v1/rescue-connection/${first.connectionId}`),
    { method: "DELETE", headers: owner.headers },
  );

  expect(revoked.status).toBe(204);
  expect(await scopedStatus(first.token)).toBe(401);
  expect(await scopedStatus(second.token)).toBe(200);

  const uploadAfterRevoke = (gliaTaskId: string, token: string) =>
    fetch(url(`/v1/rescue/tasks/${gliaTaskId}/artifacts/bundle`), {
      method: "PUT",
      headers: { authorization: `Bearer ${token}` },
      body: "bytes",
    });

  expect(
    (await uploadAfterRevoke("glia-revoked-conn", fromFirst.uploadToken))
      .status,
  ).toBe(401);
  expect(
    (await uploadAfterRevoke("glia-kept-conn", fromSecond.uploadToken)).status,
  ).toBe(200);

  const status = rescueConnectionStatusResponse.parse(
    await (
      await fetch(url("/v1/rescue-connection"), { headers: owner.headers })
    ).json(),
  );

  expect(status).toEqual({
    connected: true,
    connectionId: second.connectionId,
    issuedAt: second.issuedAt,
    connections: [
      { id: second.connectionId, label: "desktop", issuedAt: second.issuedAt },
    ],
  });

  const again = await fetch(
    url(`/v1/rescue-connection/${first.connectionId}`),
    { method: "DELETE", headers: owner.headers },
  );

  expect(again.status).toBe(404);

  const all = await fetch(url("/v1/rescue-connection"), {
    method: "DELETE",
    headers: owner.headers,
  });

  expect(all.status).toBe(204);
  expect(await scopedStatus(second.token)).toBe(401);
});

test.serial("lists bots for a connection token", async () => {
  const { url, jsonHeaders, issue, createBot } =
    await connectedOwner("rescue-bots");
  const ada = await createBot("Ada");
  const bert = await createBot("Bert");

  const paused = await fetch(url(`/v1/agents/${bert.id}`), {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify({ enabled: false }),
  });

  expect(paused.status).toBe(200);

  const connection = await issue();

  const listed = await fetch(url("/v1/rescue/bots"), {
    headers: { authorization: `Bearer ${connection.token}` },
  });

  expect(listed.status).toBe(200);
  expect(listed.headers.get("cache-control")).toBe("no-store");

  const body = (await listed.json()) as { bots: Array<{ id: string }> };

  expect(body.bots.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
    [
      { id: ada.id, name: "Ada", enabled: true },
      { id: bert.id, name: "Bert", enabled: false },
    ].toSorted((a, b) => a.id.localeCompare(b.id)),
  );
  expect(rescueBotsResponse.parse(body).bots).toHaveLength(2);
});

test.serial("delegates by glia task id with a connection token", async () => {
  const { issue, createBot, createTask, tokenPost } = await connectedOwner(
    "rescue-token-delegate",
  );
  const bot = await createBot("Ada");
  const connection = await issue();
  const created = await createTask(connection.token, "glia-token-delegate");
  const path = "/v1/rescue/tasks/glia-token-delegate/delegate";

  const delegated = await tokenPost(connection.token, path, {
    botId: bot.id,
    expectedEpoch: 0,
  });

  expect(delegated.status).toBe(200);
  expect(rescueDelegateResponse.parse(await delegated.json())).toEqual({
    id: created.id,
    driver: "bot",
    botId: bot.id,
    controlEpoch: 1,
  });

  const stale = await tokenPost(connection.token, path, {
    botId: bot.id,
    expectedEpoch: 0,
  });

  expect(stale.status).toBe(409);
  expect(rescueEpochConflictResponse.parse(await stale.json())).toEqual({
    error: "epoch_conflict",
    driver: "bot",
    controlEpoch: 1,
  });

  const unknownBot = await tokenPost(connection.token, path, {
    botId: crypto.randomUUID(),
    expectedEpoch: 1,
  });

  expect(unknownBot.status).toBe(400);

  const missingTask = await tokenPost(
    connection.token,
    "/v1/rescue/tasks/glia-absent/delegate",
    { botId: bot.id, expectedEpoch: 0 },
  );

  expect(missingTask.status).toBe(404);
});

test.serial("takes control by glia task id", async () => {
  const { issue, createBot, createTask, tokenPost } =
    await connectedOwner("rescue-token-take");
  const bot = await createBot("Ada");
  const connection = await issue();
  const created = await createTask(connection.token, "glia-token-take");

  await tokenPost(
    connection.token,
    "/v1/rescue/tasks/glia-token-take/delegate",
    { botId: bot.id, expectedEpoch: 0 },
  );

  const path = "/v1/rescue/tasks/glia-token-take/take-control";
  const stale = await tokenPost(connection.token, path, { expectedEpoch: 0 });

  expect(stale.status).toBe(409);
  expect(rescueEpochConflictResponse.parse(await stale.json())).toEqual({
    error: "epoch_conflict",
    driver: "bot",
    controlEpoch: 1,
  });

  const taken = await tokenPost(connection.token, path, { expectedEpoch: 1 });

  expect(taken.status).toBe(200);
  expect(rescueTakeControlResponse.parse(await taken.json())).toEqual({
    id: created.id,
    driver: "user",
    controlEpoch: 2,
  });

  const missingTask = await tokenPost(
    connection.token,
    "/v1/rescue/tasks/glia-absent/take-control",
    { expectedEpoch: 0 },
  );

  expect(missingTask.status).toBe(404);
});

test.serial(
  "an upload or control token gets 401 on the bot list and token control routes",
  async () => {
    const { url, owner, issue, createBot, createTask, tokenPost } =
      await connectedOwner("rescue-token-scope");
    const bot = await createBot("Ada");
    const connection = await issue();
    const created = await createTask(connection.token, "glia-token-scope");

    for (const token of [
      created.uploadToken,
      created.controlToken,
      `${owner.userId}.${"x".repeat(43)}`,
    ]) {
      const bots = await fetch(url("/v1/rescue/bots"), {
        headers: { authorization: `Bearer ${token}` },
      });

      expect(bots.status).toBe(401);
      expect(await bots.json()).toEqual({ error: "Rescue token required" });
      expect(
        (
          await tokenPost(token, "/v1/rescue/tasks/glia-token-scope/delegate", {
            botId: bot.id,
            expectedEpoch: 0,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await tokenPost(
            token,
            "/v1/rescue/tasks/glia-token-scope/take-control",
            { expectedEpoch: 0 },
          )
        ).status,
      ).toBe(401);
    }

    const sessionOnly = await fetch(url("/v1/rescue/bots"), {
      headers: owner.headers,
    });

    expect(sessionOnly.status).toBe(401);

    const task = rescueTaskResponse.parse(
      await (
        await fetch(url("/v1/rescue/tasks/glia-token-scope"), {
          headers: { authorization: `Bearer ${connection.token}` },
        })
      ).json(),
    );

    expect(task.driver).toBe("user");
    expect(task.controlEpoch).toBe(0);
  },
);

test("schema foreign keys enforce ON DELETE SET NULL and ON DELETE CASCADE", () => {
  const dir = tempDir("crumble-rescue-fk-");
  const store = new Store(dir);

  const bot = store.createAgent({
    name: "FK Bot",
    description: "",
    instructions: "",
    provider: "faux",
    model: "chat",
    enabled: true,
    tools: [],
    mcpServers: [],
    delegates: [],
  });

  const convo = store.createConversation({
    agentId: bot.id,
    title: "Rescue chat",
  });

  store.close();

  const db = new Database(join(dir, "store.sqlite"));

  db.run("PRAGMA foreign_keys = ON;");
  db.query(
    "INSERT INTO rescue_connections (id, token_hash, status, issued_at) VALUES (?, ?, ?, ?)",
  ).run("conn-1", "a".repeat(64), "active", "2026-12-07T00:00:00.000Z");

  db.query(
    "INSERT INTO rescue_tasks (id, connection_id, glia_task_id, repo, branch, base_rev, cwd, upload_token_hash, control_token_hash, task_state, save_state, execution, driver, bot_id, bot_conversation_id, control_epoch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "task-1",
    "conn-1",
    "glia-1",
    "repo",
    "main",
    "rev",
    "/cwd",
    "b".repeat(64),
    "c".repeat(64),
    "active",
    "none",
    "glia",
    "bot",
    bot.id,
    convo.id,
    1,
    "2026-12-07T00:00:00.000Z",
    "2026-12-07T00:00:00.000Z",
  );

  db.query(
    "INSERT INTO rescue_artifacts (id, task_id, name, sha256, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "art-1",
    "task-1",
    "bundle",
    "d".repeat(64),
    10,
    "2026-12-07T00:00:00.000Z",
    "2026-12-07T00:00:00.000Z",
  );

  db.query("DELETE FROM rescue_connections WHERE id = ?").run("conn-1");
  db.query("DELETE FROM conversations WHERE id = ?").run(convo.id);
  db.query("DELETE FROM agents WHERE id = ?").run(bot.id);

  const row = db
    .query(
      "SELECT connection_id, bot_id, bot_conversation_id FROM rescue_tasks WHERE id = ?",
    )
    .get("task-1") as {
    connection_id: string | null;
    bot_id: string | null;
    bot_conversation_id: string | null;
  };

  expect(row).toEqual({
    connection_id: null,
    bot_id: null,
    bot_conversation_id: null,
  });

  db.query("DELETE FROM rescue_tasks WHERE id = ?").run("task-1");

  const artifacts = db
    .query("SELECT id FROM rescue_artifacts WHERE task_id = ?")
    .all("task-1");

  expect(artifacts).toEqual([]);
  db.close();
});

async function instructionFixture() {
  const dir = tempDir("crumble-rescue-instruction-");
  const store = new Store(dir);
  const service = standaloneBots(store, idleRuntime());
  const token = "t".repeat(40);
  const app = testAPI(service, token);
  const notices = takeNotices(store);
  cleanups.push(() => store.close());
  cleanups.push(() => notices.stop());

  const owner = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };

  const bot = store.createAgent(agentInput.parse({ name: "Ada" }));

  const issued = rescueConnectionTokenResponse.parse(
    await (
      await app.request("/v1/rescue-connection/token", {
        method: "POST",
        headers: owner,
      })
    ).json(),
  );

  const created = rescueCreateTaskResponse.parse(
    await (
      await app.request("/v1/rescue/tasks", {
        method: "POST",
        headers: { ...owner, [RESCUE_TOKEN_HEADER]: issued.token },
        body: JSON.stringify(sampleTaskInput("glia-instruction")),
      })
    ).json(),
  );

  const delegate = (body: object) =>
    app.request(`/v1/rescue-tasks/${created.id}/delegate`, {
      method: "POST",
      headers: owner,
      body: JSON.stringify(body),
    });

  return { notices: notices.notices, bot, created, delegate };
}

function idleRuntime(): any {
  return {
    openChat: async () => "c1",
    prepareInput: async (_a: unknown, text: string) => ({
      modelContent: text,
      data: { text },
    }),
    submit: async () => "sub-1",
    wait: async () => ({ status: "done" }),
    snapshot: async () => ({
      conversationId: "c1",
      messages: [],
      live: null,
      status: "idle",
      updatedAt: Date.now(),
    }),
    abort: async () => {},
    deleteAgent: async () => {},
    history: async () => ({ messages: [] }),
    jobs: async () => [],
    close: async () => {},
  };
}

test("delegating with an instruction posts it to the bot as a notice", async () => {
  const { notices, bot, created, delegate } = await instructionFixture();
  const instruction =
    'Finish the "migration" tests\nthen run $HOME/bin/check -x';

  const delegated = await delegate({
    botId: bot.id,
    expectedEpoch: 0,
    instruction,
  });

  expect(delegated.status).toBe(200);
  expect(notices).toHaveLength(1);

  const [notice] = notices;

  expect(notice?.agentId).toBe(bot.id);
  expect(notice?.requestId).toBe(`rescue:${created.id}:delegate-1`);
  expect(parseRequestId(notice!.requestId)).toEqual({
    kind: "rescue",
    taskId: created.id,
    detail: "delegate-1",
  });

  for (const part of [
    instruction,
    "Fix flaky migration",
    "crumble-project/bot",
    "fix/rescue",
    "rescue_task",
  ]) {
    expect(notice?.text).toContain(part);
  }
});

test("delegating without an instruction posts nothing", async () => {
  const { notices, bot, delegate } = await instructionFixture();

  const delegated = await delegate({ botId: bot.id, expectedEpoch: 0 });

  expect(delegated.status).toBe(200);
  expect(notices).toEqual([]);
});

test("an instruction over 4000 characters is refused with 400", async () => {
  const { notices, bot, delegate } = await instructionFixture();

  const refused = await delegate({
    botId: bot.id,
    expectedEpoch: 0,
    instruction: "x".repeat(4001),
  });

  expect(refused.status).toBe(400);

  const blank = await delegate({
    botId: bot.id,
    expectedEpoch: 0,
    instruction: "   ",
  });

  expect(blank.status).toBe(400);
  expect(notices).toEqual([]);

  const accepted = await delegate({
    botId: bot.id,
    expectedEpoch: 0,
    instruction: ` ${"x".repeat(4000)} `,
  });

  expect(accepted.status).toBe(200);
});

test("a delegate that loses the epoch race posts nothing", async () => {
  const { notices, bot, delegate } = await instructionFixture();

  const responses = await Promise.all([
    delegate({ botId: bot.id, expectedEpoch: 0, instruction: "First." }),
    delegate({ botId: bot.id, expectedEpoch: 0, instruction: "Second." }),
  ]);

  expect(responses.map((response) => response.status).sort()).toEqual([
    200, 409,
  ]);
  expect(notices).toHaveLength(1);
});
