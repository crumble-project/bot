import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../../test/support/store";
import { desktopControlAccess } from "../bot-desktop/desktop-control";
import { pathRegister } from "./api-requests";
import { handleApiError } from "./api-errors";
import { ViewerTickets } from "../bot-desktop/desktop-viewer";
import { standaloneBots } from "../bots/bots-test-support";
import { standaloneScheduler } from "../automations/scheduler-test-support";
import { testAPI, type TestServices } from "../../test/support/api";
import { contractApp } from "../contract/api-contract";
import { jobReportRequest } from "../shared/request-ids";
import type { secretInput } from "../contract/secrets";
import type { z } from "zod";
import { registerMcpServerRoutes } from "../integrations/mcp-servers-api";
import type { McpIntegrations } from "../integrations/integrations";
import { BotDeletion } from "../bot-ports/bot-deletion";
import { Secrets } from "../secrets/secrets";
import { mcpServersOver } from "../integrations/integrations-test-support";
import { McpServers } from "../integrations/mcp-servers";
import { mcpTokenKey } from "../integrations/mcp-oauth";
import { registerPluginSettingRoutes } from "../plugins/plugin-settings-api";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import {
  connectFakePasswordManager,
  fakePasswordManager,
  fakeVendor,
  type FakePasswordManager,
} from "../../test/support/fake-password-manager";
import { SecretValues } from "../secrets/secret-values";
import { secretsLayer } from "../secrets/secrets";
import { providerSignIns } from "../providers/provider-auth";
import { ProviderCredentials } from "../providers/provider-credentials";
import { hostModels } from "../providers/providers";
import { somaPlugin, somaProvider } from "../providers/soma/plugin";
import type { CoreServices } from "./core-layer";
import { runnerOf } from "../shared/runner";
import { ScriptRuns } from "../automations/script-runs";
import type { Workspaces } from "../workspaces/workspace";
import { ScriptRunRepository } from "../automations/script-run-repository";
import { scheduleInput } from "../contract/schedules";
import type { ScriptRun } from "../automations/script-run-repository";
import type { MessageOrigin } from "../transcript/entries";
import { defaultAvatarDefinition } from "../contract/avatar";
import { STANDARD_TOOLS } from "../contract/tools";
import { until } from "../../test/support/until";
import { Library } from "../files/library";
import { FileStore } from "../files/file-store";
import { resolveMessageFiles } from "../files/message-files";

setDefaultTimeout(30_000);

type TestRequestInit = Omit<RequestInit, "headers"> & {
  headers?: Record<string, string>;
};

const token = "t".repeat(40);

type RuntimeAgent = { id: string };

type SnapshotOptions = { limit?: number };

type EventCallback = (event: { type: string }) => void;

type RequestBody = {
  content?: string;
  requestId?: string;
  attachments?: { name: string; mimeType: string; data: string }[];
  files?: string[];
};

const agentInput = (name: string, enabled = true) => ({
  name,
  enabled,
  description: "",
  instructions: "help",
  provider: "soma" as const,
  model: "default",
  tools: [],
  mcpServers: [],
  delegates: [],
});

const workspacesWith = (members: Partial<Workspaces>) => members as Workspaces;

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(options: TestServices = {}) {
  const dir = mkdtempSync(join("/tmp", "bot-api-"));
  dirs.push(dir);
  let sequence = 0;

  const runtime: any = {
    openChat: async (agent: { id: string }) => `${agent.id}:${++sequence}`,
    prepareInput: async (_agent: RuntimeAgent, text: string) => ({
      modelContent: text,
      data: { text },
    }),
    submit: async (
      _a: RuntimeAgent,
      _c: string,
      _text: string,
      requestId: string,
    ) => `submission-${requestId}`,
    wait: async () => ({ status: "done" }),
    snapshot: async (_a: RuntimeAgent, conversationId: string) => ({
      conversationId,
      messages: [],
      live: null,
      status: "idle",
      updatedAt: Date.now(),
    }),
    abort: async () => {},
    deleteAgent: async () => {},
    history: async () => ({ messages: [] }),
    close: async () => {},
  };

  const store = new Store(dir);
  const library = store.runtime.runSync(Library);
  const fileStore = store.runtime.runSync(FileStore);
  runtime.validateFiles = (agentId: string, ids: string[]) =>
    library.validate({ kind: "bot", agentId }, ids);
  runtime.resolveFiles = (agentId: string, ids: string[]) =>
    resolveMessageFiles(library, fileStore, { kind: "bot", agentId }, ids);
  const service = standaloneBots(store, runtime);

  const scheduler = standaloneScheduler(
    store.runtime,
    (a, p, r, s) => service.dispatch(a, p, r, s),
    undefined,
    options.workspaces,
  );

  return {
    app: testAPI(service, token, { scheduler, ...options }),
    store,
    runtime,
    service,
    scheduler,
  };
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  text: string,
) {
  const decoder = new TextDecoder();
  let seen = "";

  while (!seen.includes(text)) {
    const { value, done } = await reader.read();

    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }

  return seen;
}

const req = (app: any, path: string, init: TestRequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...init.headers,
    },
  });

describe("HTTP API for bots, chats, and activity", () => {
  test("coding jobs are listed with what the bot's runtime reports", async () => {
    const { app, store, runtime } = setup();
    const agent = store.createAgent(agentInput("Ada"));
    const job = { name: "fix-login", conversationId: "c1", status: "working" };
    runtime.jobs = async () => [job];

    const response = await req(app, `/v1/agents/${agent.id}/coding-jobs`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jobs: [job] });
  });

  test("a coding job's history shows its steps", async () => {
    const { app, store, runtime } = setup();
    const agent = store.createAgent(agentInput("Ada"));
    const items = [{ kind: "task", id: "1", text: "Repair the login form." }];
    runtime.jobHistory = async (
      _agent: RuntimeAgent,
      _kind: string,
      name: string,
    ) => ({
      messages: [],
      items: name === "fix-login" ? items : [],
      hasMore: false,
      oldestEntryId: null,
    });

    const response = await req(
      app,
      `/v1/agents/${agent.id}/coding-jobs/fix-login/history`,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      messages: [],
      items,
      hasMore: false,
      oldestEntryId: null,
    });
  });

  test("stopping a coding job stops that job of that bot", async () => {
    const { app, store, runtime } = setup();
    const agent = store.createAgent(agentInput("Ada"));
    const stopped: Array<[string, string]> = [];
    runtime.stopJob = async (
      owner: RuntimeAgent,
      _kind: string,
      name: string,
    ) => {
      stopped.push([owner.id, name]);
    };

    const response = await req(
      app,
      `/v1/agents/${agent.id}/coding-jobs/fix-login/cancel`,
      { method: "POST" },
    );

    expect(response.status).toBe(204);
    expect(stopped).toEqual([[agent.id, "fix-login"]]);
  });

  test("a coding job's report reaches the bot chat as a message from that job", async () => {
    const { store, runtime, service } = setup();
    const agent = store.createAgent(agentInput("Ada"));
    const submitted: Array<unknown> = [];
    runtime.submit = async (
      _agent: RuntimeAgent,
      _conversation: string,
      text: string,
      requestId: string,
      options: { origin?: unknown },
    ) => {
      submitted.push({ text, origin: options.origin });

      return `submission-${requestId}`;
    };

    await service.notice(
      agent.id,
      "[coding job fix-login reported]\nFixed.",
      jobReportRequest("coding", "fix-login", 7),
    );

    expect(submitted).toEqual([
      {
        text: "[coding job fix-login reported]\nFixed.",
        origin: { kind: "coding", name: "fix-login" },
      },
    ]);
  });

  test("desktop jobs are listed and stopped separately from coding jobs", async () => {
    const { app, store, runtime } = setup();
    const agent = store.createAgent(agentInput("Ada"));
    const job = { name: "book", conversationId: "c2", status: "working" };
    const stopped: Array<[string, string]> = [];
    runtime.jobs = async (_agent: RuntimeAgent, kind: string) =>
      kind === "desktop" ? [job] : [];
    runtime.stopJob = async (
      _agent: RuntimeAgent,
      kind: string,
      name: string,
    ) => {
      stopped.push([kind, name]);
    };

    const desktop = await req(app, `/v1/agents/${agent.id}/desktop-jobs`);
    const coding = await req(app, `/v1/agents/${agent.id}/coding-jobs`);
    const stop = await req(
      app,
      `/v1/agents/${agent.id}/desktop-jobs/book/cancel`,
      { method: "POST" },
    );

    expect(await desktop.json()).toEqual({ jobs: [job] });
    expect(await coding.json()).toEqual({ jobs: [] });
    expect(stop.status).toBe(204);
    expect(stopped).toEqual([["desktop", "book"]]);
  });

  test("answering a job reports unavailable instead of accepting an answer", async () => {
    const { app, store } = setup();
    const agent = store.createAgent(agentInput("Ada"));

    const response = await req(
      app,
      `/v1/agents/${agent.id}/coding-jobs/old/answer`,
      {
        method: "POST",
        body: JSON.stringify({ questionId: "question", text: "answer" }),
      },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/unavailable/i),
    });
  });
  test.each(["coding", "desktop"])(
    "%s job history rejects unknown bots",
    async (kind) => {
      const { app } = setup();
      const response = await req(
        app,
        `/v1/agents/${crypto.randomUUID()}/${kind}-jobs/old/history`,
      );

      expect(response.status).toBe(404);
    },
  );

  test("answering a job rejects an unknown bot before reporting unavailable", async () => {
    const { app } = setup();
    const response = await req(
      app,
      `/v1/agents/${crypto.randomUUID()}/coding-jobs/old/answer`,
      {
        method: "POST",
        body: JSON.stringify({ questionId: "question", text: "answer" }),
      },
    );

    expect(response.status).toBe(404);
  });

  test.each([
    ["GET", "coding-jobs"],
    ["GET", "desktop-jobs"],
    ["GET", "coding-jobs/old/history"],
    ["GET", "desktop-jobs/old/history"],
    ["POST", "coding-jobs/old/answer"],
    ["POST", "coding-jobs/old/cancel"],
    ["POST", "desktop-jobs/old/cancel"],
  ])("job endpoint %s %s requires authentication", async (method, path) => {
    const { app, store } = setup();
    const agent = store.createAgent(agentInput("Ada"));
    const response = await app.request(`/v1/agents/${agent.id}/${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(method === "POST"
        ? { body: JSON.stringify({ questionId: "question", text: "answer" }) }
        : {}),
    });

    expect(response.status).toBe(401);
  });

  test("reports each job kind only on a server that can run it", async () => {
    const { app, store, runtime } = setup();
    const service = standaloneBots(store, runtime);

    const scheduler = standaloneScheduler(store.runtime, (a, p, r, s) =>
      service.dispatch(a, p, r, s),
    );

    const withCoding = testAPI(service, token, {
      scheduler,
      workspaces: workspacesWith({ desktop: false }),
    });

    const withDesktop = testAPI(service, token, {
      scheduler,
      workspaces: workspacesWith({ desktop: true }),
    });

    const without = await req(app, "/v1/capabilities");
    expect(await without.json()).toEqual({
      coding: false,
      desktop: false,
      jobKinds: [],
    });
    expect(await (await req(withCoding, "/v1/capabilities")).json()).toEqual({
      coding: true,
      desktop: false,
      jobKinds: ["coding"],
    });
    expect(await (await req(withDesktop, "/v1/capabilities")).json()).toEqual({
      coding: true,
      desktop: true,
      jobKinds: ["coding", "desktop"],
    });
  });

  test("a stale profile patch returns 409 without applying profile or host changes", async () => {
    const { app } = setup();
    const created = await (
      await req(app, "/v1/agents", {
        method: "POST",
        body: JSON.stringify({ name: "Original" }),
      })
    ).json();
    expect(created.profileRevision).toMatch(/^[a-f0-9]{64}$/);
    const path = `/v1/agents/${created.id}`;
    const patch = (body: object) =>
      req(app, path, { method: "PATCH", body: JSON.stringify(body) });
    const saved = await patch({
      name: "Edited",
      expectedProfileRevision: created.profileRevision,
    });
    expect(saved.status).toBe(200);
    const current = await saved.json();
    expect(current.profileRevision).not.toBe(created.profileRevision);
    const rejected = await patch({
      memory: "Old draft",
      enabled: false,
      expectedProfileRevision: created.profileRevision,
    });
    expect(rejected.status).toBe(409);
    expect(await (await req(app, path)).json()).toMatchObject({
      name: "Edited",
      memory: "",
      enabled: true,
      profileRevision: current.profileRevision,
    });
  });

  test("avatars use only validated canonical geometry and colors", async () => {
    const { app } = setup();

    const created = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Portable" }),
    });

    expect(created.status).toBe(201);
    const bot = await created.json();
    expect(bot.avatar).toEqual(defaultAvatarDefinition(bot.id));
    expect(bot).not.toHaveProperty("avatarDefinition");

    const custom = {
      ...defaultAvatarDefinition("new"),
      color: "#123",
      eyeColor: "#abc",
    };

    const updated = await req(app, `/v1/agents/${bot.id}`, {
      method: "PATCH",
      body: JSON.stringify({ avatar: custom }),
    });

    expect(updated.status).toBe(200);
    expect((await updated.json()).avatar).toEqual(custom);

    const partial = await req(app, `/v1/agents/${bot.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Partial edit" }),
    });

    expect((await partial.json()).avatar).toEqual(custom);
    const listing = await req(app, "/v1/agents");
    expect((await listing.json())[0].avatar).toEqual(custom);

    for (const method of ["POST", "PATCH"]) {
      const legacy = await req(
        app,
        method === "POST" ? "/v1/agents" : `/v1/agents/${bot.id}`,
        {
          method,
          body: JSON.stringify({
            name: "Legacy",
            avatar: "critters:old;silhouette=cloud;color=#38bdf8",
          }),
        },
      );

      expect(legacy.status).toBe(400);
    }

    const invalid = await req(app, `/v1/agents/${bot.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        avatar: {
          ...custom,
          definition: {
            ...custom.definition,
            eyes: { x: 0, y: 0, spacing: 16, scale: 1 },
          },
        },
      }),
    });

    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain("eyes must sit inside the body");

    const invalidColor = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Bad",
        avatar: { ...custom, color: "url(bad)" },
      }),
    });

    expect(invalidColor.status).toBe(400);
    const kept = await req(app, `/v1/agents/${bot.id}`);
    expect((await kept.json()).avatar).toEqual(custom);
  });

  test("agents keep a desktop job model", async () => {
    const { app } = setup();

    const created = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Desk",
        desktopModel: { provider: "opencode-go", model: "gpt-6-luna" },
      }),
    });

    const agent = await created.json();

    expect(agent.desktopModel).toEqual({
      provider: "opencode-go",
      model: "gpt-6-luna",
    });

    const kept = await req(app, `/v1/agents/${agent.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Desk 2" }),
    });

    expect((await kept.json()).desktopModel).toEqual({
      provider: "opencode-go",
      model: "gpt-6-luna",
    });

    const cleared = await req(app, `/v1/agents/${agent.id}`, {
      method: "PATCH",
      body: JSON.stringify({ desktopModel: null }),
    });

    expect(cleared.status).toBe(200);
    expect((await cleared.json()).desktopModel).toBeUndefined();
  });

  test("legacy tool updates do not restart the bot's workspace", async () => {
    const { store, runtime } = setup();
    const service = standaloneBots(store, runtime);

    const scheduler = standaloneScheduler(store.runtime, (a, p, r, s) =>
      service.dispatch(a, p, r, s),
    );

    const restarted: string[] = [];

    const app = testAPI(service, token, {
      scheduler,
      workspaces: workspacesWith({
        restart: (agentId) => Effect.sync(() => void restarted.push(agentId)),
      }),
    });

    const agent = store.createAgent({
      name: "Desk",
      description: "",
      instructions: "",
      provider: "soma",
      model: "default",
      enabled: true,
      tools: [],
      mcpServers: [],
      delegates: [],
    });

    const patch = (tools: string[]) =>
      req(app, `/v1/agents/${agent.id}`, {
        method: "PATCH",
        body: JSON.stringify({ tools }),
      });

    expect((await patch(["desktop"])).status).toBe(200);
    await patch(["desktop", "memory"]);
    await patch(["memory"]);

    expect(restarted).toEqual([]);
  });

  test.each(["coding", "desktop"])(
    "%s job listings reject unknown bots",
    async (kind) => {
      const { app } = setup();

      const response = await req(
        app,
        `/v1/agents/${crypto.randomUUID()}/${kind}-jobs`,
      );

      expect(response.status).toBe(404);
    },
  );

  test("lists bundled and editable shared skills in one catalog", async () => {
    const dir = mkdtempSync(join("/tmp", "bot-api-common-"));
    dirs.push(dir);
    let sequence = 0;

    const runtime: any = {
      openChat: async (agent: { id: string }) => `${agent.id}:${++sequence}`,
      prepareInput: async (_agent: RuntimeAgent, text: string) => ({
        modelContent: text,
        data: { text },
      }),
      submit: async () => "submission",
      wait: async () => ({ status: "done" }),
      snapshot: async (_a: RuntimeAgent, conversationId: string) => ({
        conversationId,
        messages: [],
        live: null,
        status: "idle",
        updatedAt: Date.now(),
      }),
      abort: async () => {},
      deleteAgent: async () => {},
    };

    const store = new Store(dir);
    const service = standaloneBots(store, runtime);

    const scheduler = standaloneScheduler(store.runtime, (a, p, r, s) =>
      service.dispatch(a, p, r, s),
    );

    const app = testAPI(service, token, {
      scheduler,
      defaultSkills: [
        {
          id: "common:tasks/SKILL.md",
          name: "Tasks",
          instructions: "Use tasks",
          documents: [],
          path: "tasks/SKILL.md",
        },
      ],
    });

    const response = await req(app, "/v1/skills");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: "common:tasks/SKILL.md",
        name: "Tasks",
        instructions: "Use tasks",
        documents: [],
        path: "tasks/SKILL.md",
        source: "bundled",
      },
    ]);
    store.close();
  });

  test("requires bearer auth and validates malformed requests", async () => {
    const { app, store } = setup();
    expect((await app.request("/v1/agents")).status).toBe(401);
    expect(
      (await req(app, "/v1/agents", { method: "POST", body: "{" })).status,
    ).toBe(400);
    expect(
      (
        await req(app, "/v1/agents", {
          method: "POST",
          body: JSON.stringify({ name: "" }),
        })
      ).status,
    ).toBe(400);
    store.close();
  });

  test("CRUDs agents, keeps one chat per bot, enforces idempotency and disabled agents", async () => {
    const { app, store } = setup();

    const created = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("One")),
    });

    expect(created.status).toBe(201);
    const agent = await created.json();

    const duplicate = await req(app, `/v1/agents/${agent.id}/duplicate`, {
      method: "POST",
    });

    expect(duplicate.status).toBe(201);
    const chat = await req(app, `/v1/agents/${agent.id}/chat`);
    expect(chat.status).toBe(200);
    const snapshot = await chat.json();
    expect(snapshot.agentId).toBe(agent.id);
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/chat`).then((r: Response) =>
          r.json(),
        )
      ).conversationId,
    ).toBe(snapshot.conversationId);
    const requestId = "00000000-0000-4000-8000-000000000099";
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/messages`, {
          method: "POST",
          body: JSON.stringify({ content: "hello", requestId }),
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/messages`, {
          method: "POST",
          body: JSON.stringify({ content: "hello", requestId }),
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/messages`, {
          method: "POST",
          body: JSON.stringify({ content: "different", requestId }),
        })
      ).status,
    ).toBe(409);

    const disabled = await req(app, `/v1/agents/${agent.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });

    expect(disabled.status).toBe(200);
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/messages`, {
          method: "POST",
          body: JSON.stringify({
            content: "again",
            requestId: "00000000-0000-4000-8000-000000000100",
          }),
        })
      ).status,
    ).toBe(409);
    store.close();
  });

  test("accepts a bounded chat snapshot limit and rejects invalid limits", async () => {
    const { app, store, runtime } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("Limited")),
    }).then((r: Response) => r.json());

    let received: unknown;
    runtime.snapshot = async (
      _agent: RuntimeAgent,
      conversationId: string,
      options: SnapshotOptions,
    ) => {
      received = options;

      return {
        conversationId,
        messages: [],
        live: null,
        status: "idle",
        updatedAt: Date.now(),
      };
    };

    const limited = await req(app, `/v1/agents/${agent.id}/chat?limit=5`);
    expect(limited.status).toBe(200);
    expect(received).toEqual({ limit: 5 });
    expect((await req(app, `/v1/agents/${agent.id}/chat?limit=0`)).status).toBe(
      400,
    );
    expect(
      (await req(app, `/v1/agents/${agent.id}/chat?limit=201`)).status,
    ).toBe(400);
    store.close();
  });

  test("forwards the bounded limit to agent event snapshots", async () => {
    const { app, store, runtime } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("Event Limit")),
    }).then((r: Response) => r.json());

    let received: unknown;
    runtime.snapshot = async (
      _agent: RuntimeAgent,
      conversationId: string,
    ) => ({
      conversationId,
      messages: [],
      live: null,
      status: "idle",
      updatedAt: Date.now(),
    });
    runtime.watch = async (
      _agent: RuntimeAgent,
      _conversationId: string,
      _callback: EventCallback,
      options: SnapshotOptions,
    ) => {
      received = options;

      return async () => {};
    };

    const response = await req(app, `/v1/agents/${agent.id}/events?limit=5`);
    expect(response.status).toBe(200);
    expect(received).toEqual({ limit: 5 });
    await response.body?.cancel();
    store.close();
  });

  test("bot messages accept library IDs and reject legacy attachments", async () => {
    const { app } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("Files")),
    }).then((r: Response) => r.json());

    const send = (body: RequestBody) =>
      req(app, `/v1/agents/${agent.id}/messages`, {
        method: "POST",
        body: JSON.stringify(body),
      });

    const id = crypto.randomUUID();
    expect(
      (await send({ content: "", requestId: crypto.randomUUID(), files: [id] }))
        .status,
    ).toBe(400);
    expect(
      (
        await send({
          content: "read",
          requestId: crypto.randomUUID(),
          attachments: [{ name: "x", mimeType: "text/plain", data: "YQ==" }],
        })
      ).status,
    ).toBe(400);

    const upload = await app.request(`/v1/agents/${agent.id}/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-File-Name": "notes.txt",
        "Content-Type": "text/plain",
      },
      body: "hello",
    });

    expect(upload.status).toBe(201);
    const { file } = await upload.json();
    const requestId = crypto.randomUUID();
    const body = { content: "", requestId, files: [file.id] };
    const first = await send(body);
    expect(first.status).toBe(202);
    const execution = await first.json();
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/files/${file.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    const retry = await send(body);
    expect(retry.status).toBe(202);
    expect((await retry.json()).id).toBe(execution.id);

    const rejected = await send({
      content: "again",
      requestId: crypto.randomUUID(),
      files: [file.id],
    });

    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toContain(
      "notes.txt was deleted from the library",
    );
  });

  test("/v1/events sends pins as their own event", async () => {
    const { app, service } = setup();

    const response: Response = await req(app, "/v1/events");
    const reader = response.body!.getReader();
    service.announce({ type: "pins", pinnedConversations: ["agent:b1"] });
    const text = await readUntil(reader, '"agent:b1"');
    expect(text).toContain(
      'event: pins\ndata: {"pinnedConversations":["agent:b1"]}',
    );
    expect(text).not.toContain('event: activity\ndata: {"type":"pins"');
    await reader.cancel();
  });

  test("streams server-wide activity", async () => {
    const { app } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("Notifier")),
    }).then((r: Response) => r.json());

    const response: Response = await req(app, "/v1/events");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    await req(app, `/v1/agents/${agent.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi", requestId: crypto.randomUUID() }),
    });
    const text = await readUntil(reader, "event: activity");
    expect(text).toContain("event: activity");
    expect(text).toContain(`"agentId":"${agent.id}"`);
    await reader.cancel();
  });

  test("opens the activity stream with a heartbeat, so browsers connect without waiting", async () => {
    const { app } = setup();
    const response: Response = await req(app, "/v1/events");
    const reader = response.body!.getReader();

    const first = await Promise.race([
      reader.read().then(({ value }) => new TextDecoder().decode(value)),
      Bun.sleep(1000).then(() => "nothing within a second"),
    ]);

    expect(first).toContain("event: heartbeat");
    await reader.cancel();
  });

  test("includes durable latest message in agent summaries and replays chat previews", async () => {
    const { app, runtime } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("Preview Bot")),
    }).then((r: Response) => r.json());

    await req(app, `/v1/agents/${agent.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        content: "hello sidebar",
        requestId: crypto.randomUUID(),
      }),
    });
    runtime.history = async () => ({
      messages: [{ role: "user", content: "hello sidebar" }],
    });
    const listed = await req(app, "/v1/agents").then((r: Response) => r.json());
    expect(listed[0]).toMatchObject({
      name: "Preview Bot",
      lastMessage: "hello sidebar",
    });

    const response = await req(app, "/v1/events");
    const reader = response.body!.getReader();
    const text = await readUntil(reader, '"lastMessage"');
    expect(text).toContain('"type":"chat-preview"');
    expect(text).toContain(`"agentName":"Preview Bot"`);
    expect(text).toContain('"lastMessage":"hello sidebar"');
    await reader.cancel();
  });
});

describe("HTTP API for portable bot folders", () => {
  type ProfileFile = { path: string; content: string };

  async function folder(app: any, id: string): Promise<ProfileFile[]> {
    const response = await req(app, `/v1/agents/${id}/folder`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-tar");
    const entries = await new Bun.Archive(await response.arrayBuffer()).files();
    return Promise.all(
      [...entries].map(async ([path, file]) => ({
        path,
        content: await file.text(),
      })),
    );
  }

  function edited(files: ProfileFile[]): ProfileFile[] {
    return files.map((file) => ({
      ...file,
      content:
        file.path === "SOUL.md"
          ? "---\nversion: 1\nname: Edited\ndescription: Portable identity\n---\n# New purpose\n"
          : file.path === "MEMORY.md"
            ? "Remember the edited folder.\n"
            : file.path.endsWith("/references/tone.md")
              ? "Use concrete examples.\n"
              : file.content,
    }));
  }

  async function fixture() {
    const context = setup();
    const { app, store } = context;
    const delegate = store.createAgent(agentInput("Delegate"));
    const server = store.createMCPServer({
      name: "Private integration",
      url: "https://private.example.com/mcp",
      enabled: true,
    });
    const agent = store.createAgent({
      ...agentInput("Original"),
      memory: "Original memory",
      tools: ["memory", "coding"],
      mcpServers: [server.id],
      delegates: [delegate.id],
      inference: { thinkingLevel: "high", temperature: 0.4 },
      desktopModel: { provider: "soma", model: "desktop-model" },
    });
    const skill = store.createSkill({
      agentId: agent.id,
      name: "Writing",
      description: "House style",
      instructions: "Write plainly",
      documents: [{ path: "references/tone.md", content: "Plain words" }],
    });
    const credential = await req(
      app,
      `/v1/agents/${agent.id}/credentials/TOKEN`,
      {
        method: "PUT",
        body: JSON.stringify({
          hosts: ["private.example.com"],
          secret: { value: "private-folder-test-secret" },
        }),
      },
    );
    expect(credential.status).toBe(200);
    store.createConversation({ agentId: agent.id, title: "Private chat" });
    const files = await folder(app, agent.id);
    expect(files.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "SOUL.md",
        "MEMORY.md",
        "avatar.json",
        "revision.txt",
        `skills/${skill.id}/SKILL.md`,
        `skills/${skill.id}/references/tone.md`,
      ]),
    );
    return { ...context, agent, skill, files };
  }

  test("imports an edited folder as a disabled bot without host access or chat", async () => {
    const { app, store, service, agent, skill, files } = await fixture();
    try {
      expect(JSON.stringify(files)).not.toContain("private-folder-test-secret");
      expect(JSON.stringify(files)).not.toContain("private.example.com");
      const response = await req(app, "/v1/agents/import", {
        method: "POST",
        body: JSON.stringify({ files: edited(files) }),
      });
      expect(response.status).toBe(201);
      const imported = await response.json();
      expect(imported.id).not.toBe(agent.id);
      expect(imported).toMatchObject({
        name: "Edited",
        description: "Portable identity",
        instructions: "# New purpose\n",
        memory: "Remember the edited folder.\n",
        avatar: agent.avatar,
        enabled: false,
        tools: STANDARD_TOOLS,
        mcpServers: [],
      });
      expect(imported.desktopModel).toBeUndefined();
      expect(imported.inference).not.toEqual(agent.inference);
      const skills = await (
        await req(app, `/v1/agents/${imported.id}/skills`)
      ).json();
      expect(skills).toHaveLength(1);
      expect(skills[0]).toMatchObject({
        name: skill.name,
        instructions: skill.instructions,
        documents: [
          { path: "references/tone.md", content: "Use concrete examples.\n" },
        ],
      });
      expect(skills[0].id).not.toBe(skill.id);
      expect(
        await (await req(app, `/v1/agents/${imported.id}/credentials`)).json(),
      ).toEqual({ credentials: [], requests: [] });
      expect(store.listConversations(imported.id, true)).toEqual([]);
      expect(store.getAgent(agent.id)).toMatchObject({
        name: "Original",
        memory: "Original memory",
      });
    } finally {
      await service.close();
    }
  });

  test("updates profile files while preserving bot identity, host settings, and skill IDs", async () => {
    const { app, service, agent, skill, files } = await fixture();
    try {
      const credentials = await (
        await req(app, `/v1/agents/${agent.id}/credentials`)
      ).json();
      const response = await req(app, `/v1/agents/${agent.id}/folder`, {
        method: "PUT",
        body: JSON.stringify({ files: edited(files) }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: agent.id,
        name: "Edited",
        description: "Portable identity",
        instructions: "# New purpose\n",
        memory: "Remember the edited folder.\n",
        enabled: agent.enabled,
        provider: agent.provider,
        model: agent.model,
        tools: agent.tools,
        mcpServers: agent.mcpServers,
        delegates: agent.delegates,
        inference: agent.inference,
        desktopModel: agent.desktopModel,
      });
      expect(
        await (await req(app, `/v1/agents/${agent.id}/skills`)).json(),
      ).toMatchObject([
        {
          id: skill.id,
          documents: [
            { path: "references/tone.md", content: "Use concrete examples.\n" },
          ],
        },
      ]);
      expect(
        await (await req(app, `/v1/agents/${agent.id}/credentials`)).json(),
      ).toEqual(credentials);
    } finally {
      await service.close();
    }
  });

  test("rejects a stale folder after a server skill edit without changing the profile", async () => {
    const { app, store, service, agent, skill, files } = await fixture();
    try {
      store.updateSkill(skill.id, { instructions: "Server-side skill edit" });
      const before = await folder(app, agent.id);
      expect(
        before.find((file) => file.path === "revision.txt")?.content,
      ).not.toBe(files.find((file) => file.path === "revision.txt")?.content);
      const rejected = await req(app, `/v1/agents/${agent.id}/folder`, {
        method: "PUT",
        body: JSON.stringify({ files: edited(files) }),
      });
      expect(rejected.status).toBe(409);
      expect(await folder(app, agent.id)).toEqual(before);
      expect(
        await (await req(app, `/v1/agents/${agent.id}/skills`)).json(),
      ).toMatchObject([
        { id: skill.id, instructions: "Server-side skill edit" },
      ]);
    } finally {
      await service.close();
    }
  });

  test("rejects malformed folder files before creating or updating any bot", async () => {
    const { app, service, agent, skill, files } = await fixture();
    try {
      const bots = await (await req(app, "/v1/agents")).json();
      const drafts = edited(files);
      const malformed = [
        [...drafts, { path: "../escape.md", content: "Escape" }],
        [...drafts, drafts.find((file) => file.path === "MEMORY.md")!],
        drafts.map((file) =>
          file.path === "avatar.json" ? { ...file, content: "{}" } : file,
        ),
        drafts.map((file) =>
          file.path === `skills/${skill.id}/SKILL.md`
            ? { ...file, content: "Invalid skill without frontmatter" }
            : file,
        ),
      ];
      for (const invalid of malformed) {
        for (const [method, path] of [
          ["POST", "/v1/agents/import"],
          ["PUT", `/v1/agents/${agent.id}/folder`],
        ] as const) {
          const response = await req(app, path, {
            method,
            body: JSON.stringify({ files: invalid }),
          });
          expect(response.status).toBe(400);
          expect(await folder(app, agent.id)).toEqual(files);
          expect(await (await req(app, "/v1/agents")).json()).toEqual(bots);
        }
      }
    } finally {
      await service.close();
    }
  });
});

describe("HTTP API for MCP servers, skills, and memory", () => {
  test("describes how each MCP server signs in", async () => {
    const { app } = setup();

    const created = await req(app, "/v1/mcp-servers", {
      method: "POST",
      body: JSON.stringify({
        name: "Docs",
        url: "https://docs.example.com/mcp",
        enabled: true,
        token: { value: "secret" },
      }),
    }).then((r: Response) => r.json());

    const list = await req(app, "/v1/mcp-servers").then((r: Response) =>
      r.json(),
    );

    expect(list[0]).toMatchObject({
      id: created.id,
      auth: "token",
      authenticated: true,
    });
    expect(JSON.stringify(list)).not.toContain("secret");

    const bad = await req(app, `/v1/mcp-servers/${created.id}/oauth`, {
      method: "POST",
      body: JSON.stringify({ redirectUri: "not a uri" }),
    });

    expect(bad.status).toBe(400);

    const missing = await req(app, "/v1/mcp-servers/nope/oauth/callback", {
      method: "POST",
      body: JSON.stringify({ code: "c", state: "s" }),
    });

    expect(missing.status).toBe(404);

    const signedOut = await req(app, `/v1/mcp-servers/${created.id}/oauth`, {
      method: "DELETE",
    });

    expect((await signedOut.json()).auth).toBe("token");
  });

  test("changes an MCP server's settings and keeps its secrets write-only", async () => {
    const { app, store } = setup();

    const created = await req(app, "/v1/mcp-servers", {
      method: "POST",
      body: JSON.stringify({
        name: "Docs",
        url: "https://docs.example.com/mcp",
        token: { value: "token-secret" },
      }),
    }).then((r: Response) => r.json());

    const patch = (body: {
      name?: string;
      oauthClientId?: string;
      oauthClientSecret?: { value: string } | null;
    }) =>
      req(app, `/v1/mcp-servers/${created.id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });

    const renamed = await patch({ name: "Docs 2" });

    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      name: "Docs 2",
      oauthClientId: null,
    });

    const secretWritten = await patch({
      oauthClientId: "client-id",
      oauthClientSecret: { value: "client-secret" },
    });

    expect(secretWritten.status).toBe(200);
    expect(JSON.stringify(await secretWritten.json())).not.toContain(
      "client-secret",
    );

    const described = async () =>
      (await req(app, "/v1/mcp-servers").then((r: Response) => r.json()))[0];

    expect(await described()).toMatchObject({
      auth: "token",
      authenticated: true,
      oauthClientId: "client-id",
      oauthClientSecret: { configured: true },
    });

    const otherClient = await patch({ oauthClientId: "other-client-id" });

    expect(otherClient.status).toBe(200);
    expect((await otherClient.json()).oauthClientId).toBe("other-client-id");

    const secretRemoved = await patch({ oauthClientSecret: null });

    expect(secretRemoved.status).toBe(200);
    expect((await described()).oauthClientSecret.configured).toBe(false);
    expect(
      (
        await req(app, "/v1/mcp-servers/missing", {
          method: "PATCH",
          body: JSON.stringify({ name: "Nobody" }),
        })
      ).status,
    ).toBe(404);
    store.close();
  });

  test("isolates bot memory and never returns provider secrets", async () => {
    const { app, store } = setup();

    const a = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify({ ...agentInput("A"), memory: "private" }),
    }).then((r: Response) => r.json());

    const b = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("B")),
    }).then((r: Response) => r.json());

    expect(a.memory).toBe("private");
    expect(b.memory).toBe("");
    await req(app, "/v1/providers/soma", {
      method: "PUT",
      body: JSON.stringify({
        baseUrl: "http://127.0.0.1:7662",
        value: "secret",
      }),
    });
    expect(
      JSON.stringify(
        await req(app, "/v1/providers").then((r: Response) => r.json()),
      ),
    ).not.toContain("secret");
    store.close();
  });

  test("lists, pins, and deletes a bot's own skill packages apart from the shared library", async () => {
    const { app, store } = setup();

    const a = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("A")),
    }).then((r: Response) => r.json());

    store.createSkill({
      agentId: a.id,
      name: "Research",
      description: "",
      instructions: "Check sources",
      documents: [],
    });

    const writing = store.createSkill({
      agentId: a.id,
      name: "Writing",
      description: "House style",
      instructions: "Short sentences",
      documents: [{ path: "references/tone.md", content: "Plain words" }],
    });

    const b = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("B")),
    }).then((r: Response) => r.json());

    const own = await req(app, `/v1/agents/${a.id}/skills`).then(
      (r: Response) => r.json(),
    );

    expect(own.map((skill: { name: string }) => skill.name)).toEqual([
      "Research",
      "Writing",
    ]);
    expect(
      (
        await req(app, `/v1/agents/${b.id}/skills/${writing.id}`, {
          method: "PATCH",
          body: JSON.stringify({ pinned: true }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await req(app, "/v1/skills").then((r: Response) => r.json())).map(
        (skill: { id: string }) => skill.id,
      ),
    ).not.toContain(writing.id);

    const pinned = await req(app, `/v1/agents/${a.id}/skills/${writing.id}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned: true }),
    }).then((r: Response) => r.json());

    expect(pinned).toMatchObject({
      pinned: true,
      instructions: "Short sentences",
      description: "House style",
      documents: [{ path: "references/tone.md", content: "Plain words" }],
    });
    expect(
      (
        await req(app, `/v1/agents/${a.id}/skills/${writing.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await req(app, `/v1/agents/${a.id}/skills`).then((r: Response) =>
          r.json(),
        )
      ).map((skill: { name: string }) => skill.name),
    ).toEqual(["Research"]);
    store.close();
  });

  test("lists learned changes and reverts one", async () => {
    const { app, store } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("A")),
    }).then((r: Response) => r.json());

    const skill = store.createSkill({
      agentId: agent.id,
      name: "Writing",
      description: "",
      instructions: "Short",
      documents: [],
    });

    store.updateSkill(skill.id, { instructions: "Shorter" });

    const changes = await req(app, `/v1/changes?agentId=${agent.id}`).then(
      (r: Response) => r.json(),
    );

    expect(
      changes.map((change: { action: string; target: string }) => [
        change.target,
        change.action,
      ]),
    ).toEqual([
      ["skill", "update"],
      ["skill", "create"],
    ]);
    expect(changes[0]).toMatchObject({
      actor: "owner",
      agentId: agent.id,
      before: { instructions: "Short" },
      after: { instructions: "Shorter" },
    });
    expect(
      (await req(app, "/v1/changes").then((r: Response) => r.json())).length,
    ).toBe(2);
    expect((await req(app, "/v1/changes?agentId=nope")).status).toBe(400);

    const reverted = await req(app, `/v1/changes/${changes[0].id}/revert`, {
      method: "POST",
    });

    expect(reverted.status).toBe(201);
    expect(await reverted.json()).toMatchObject({
      action: "revert",
      revertsId: changes[0].id,
      after: { instructions: "Short" },
    });
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/skills`).then((r: Response) =>
          r.json(),
        )
      )[0].instructions,
    ).toBe("Short");
    expect(
      (await req(app, "/v1/changes/missing/revert", { method: "POST" })).status,
    ).toBe(404);
    store.close();
  });
});

describe("HTTP API for script tasks and schedules", () => {
  test("lists script runs newest first, pages and validates queries, and rejects an unknown task", async () => {
    const { store, service, scheduler } = setup();

    const repository = store.runtime.runSync(
      ScriptRunRepository.use(Effect.succeed),
    );

    const scriptRuns = ScriptRuns.of({
      start: () => Effect.succeed({ admitted: false }),
      recover: Effect.void,
      list: repository.list,
    });

    const app = testAPI(service, token, { scheduler, scriptRuns });

    const agent = store.createAgent({
      ...agentInput("Coder"),
      tools: ["coding"],
    });

    const schedule = store.createSchedule(
      scheduleInput.parse({
        agentId: agent.id,
        name: "Check",
        kind: "script",
        command: "echo ok",
        cron: "0 9 * * *",
      }),
    );

    const startedAt = new Date().toISOString();
    const olderAt = new Date(Date.now() - 1000).toISOString();

    const run = (id: string, at: string): ScriptRun => ({
      id,
      scheduleId: schedule.id,
      agentId: agent.id,
      command: "echo ok",
      status: "succeeded",
      exitCode: 0,
      output: "ok",
      droppedBytes: 0,
      error: null,
      startedAt: at,
      finishedAt: at,
    });

    const older = run("older", olderAt);
    const newest = run("newest", startedAt);
    store.runtime.runSync(repository.create(older));
    store.runtime.runSync(repository.create(newest));
    const path = `/v1/schedules/${schedule.id}/runs`;
    expect(await (await req(app, path)).json()).toEqual([newest, older]);
    expect(await (await req(app, `${path}?limit=1`)).json()).toEqual([newest]);
    expect(
      await (await req(app, `${path}?before=${newest.id}`)).json(),
    ).toEqual([older]);
    expect(await (await req(app, `${path}?before=unknown`)).json()).toEqual([]);

    for (const query of ["limit=0", "limit=201", "limit=bad", "before="])
      expect((await req(app, `${path}?${query}`)).status).toBe(400);
    expect(
      (await req(app, `/v1/schedules/${crypto.randomUUID()}/runs`)).status,
    ).toBe(404);
    store.close();
  });

  test("a script result notice reaches the bot with the script origin and task name", async () => {
    const { store, service, runtime } = setup();

    const agent = store.createAgent({
      ...agentInput("Coder"),
      tools: ["coding"],
    });

    const task = store.createSchedule(
      scheduleInput.parse({
        agentId: agent.id,
        name: "Daily check",
        kind: "script",
        command: "echo ok",
        cron: "0 9 * * *",
      }),
    );

    let origin: MessageOrigin | undefined;
    runtime.submit = async (
      _agent: RuntimeAgent,
      _chat: string,
      _text: string,
      _requestId: string,
      options: { origin: MessageOrigin },
    ) => {
      origin = options.origin;

      return "submission-script";
    };

    await service.notice(
      agent.id,
      "Daily check succeeded",
      `script:${task.id}:run-1`,
    );
    expect(origin).toEqual({ kind: "script", name: "Daily check" });
    await service.notice(agent.id, "Saved", "login:github:notice-1");
    expect(origin).toEqual({ kind: "credential", name: "github" });
    await service.close();
  });

  test("lists, toggles, runs, and deletes schedules through the scheduler API", async () => {
    const { app, store, scheduler } = setup();

    const agent = await req(app, "/v1/agents", {
      method: "POST",
      body: JSON.stringify(agentInput("Scheduled")),
    }).then((r: Response) => r.json());

    const created = scheduler.create(
      scheduleInput.parse({
        agentId: agent.id,
        name: "Now",
        prompt: "run",
        runAt: new Date(Date.now() + 60_000).toISOString(),
        cron: null,
        timezone: "UTC",
        enabled: true,
      }),
    );

    const listed = await (await req(app, "/v1/schedules")).json();
    const value = listed.find((each: { id: string }) => each.id === created.id);

    expect(value.description).toStartWith("Once,");
    expect(value.timing).toBe(value.description);

    const updated = await (
      await req(app, `/v1/schedules/${value.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      })
    ).json();

    expect(updated.description).toBe(value.description);
    expect(updated.timing).toBe(`Paused · ${value.description}`);
    await req(app, `/v1/schedules/${value.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
    });

    const ran = await req(app, `/v1/schedules/${value.id}/run`, {
      method: "POST",
    });

    expect(ran.status).toBe(202);
    const { result } = await ran.json();

    expect(result).toMatchObject({
      agentId: agent.id,
      scheduleId: value.id,
      prompt: "run",
      status: "running",
    });
    expect(await (await req(app, "/v1/executions")).json()).toMatchObject([
      { id: result.id, scheduleId: value.id, prompt: "run" },
    ]);
    expect(
      (await req(app, `/v1/schedules/${value.id}`, { method: "DELETE" }))
        .status,
    ).toBe(204);
    store.close();
  });
});

describe("bot desktop control and viewer", () => {
  function desktopApp(
    tools: string[] = [],
    workspace: Partial<Workspaces> = {},
  ) {
    const { store, runtime } = setup();
    const service = standaloneBots(store, runtime);

    const scheduler = standaloneScheduler(store.runtime, (a, p, r, s) =>
      service.dispatch(a, p, r, s),
    );

    const desktopControl = desktopControlAccess(store.runtime);
    const viewerTickets = new ViewerTickets();

    const app = testAPI(service, token, {
      scheduler,
      workspaces: workspacesWith({
        desktop: true,
        desktopRunning: () => false,
        startDesktop: () => Effect.void,
        ...workspace,
      }),
      viewerTickets,
    });

    const agent = store.createAgent({
      name: "Desk",
      description: "",
      instructions: "",
      provider: "soma",
      model: "default",
      enabled: true,
      tools,
      mcpServers: [],
      delegates: [],
    });

    return { app, agent, desktopControl, viewerTickets };
  }

  test("the owner takes control and hands it back", async () => {
    const { app, agent } = desktopApp();
    const url = `/v1/agents/${agent.id}/desktop/control`;

    expect(await (await req(app, url)).json()).toMatchObject({
      holder: "bot",
      changes: 0,
    });

    const taken = await req(app, url, {
      method: "PUT",
      body: JSON.stringify({ holder: "owner" }),
    });

    expect(taken.status).toBe(200);
    expect(await taken.json()).toMatchObject({ holder: "owner", changes: 1 });

    const back = await req(app, url, {
      method: "PUT",
      body: JSON.stringify({ holder: "bot" }),
    });

    expect(await back.json()).toMatchObject({ holder: "bot", changes: 2 });
  });

  test("without install desktop support a bot cannot be controlled or watched", async () => {
    const { app, agent } = desktopApp([], { desktop: false });

    const put = await req(app, `/v1/agents/${agent.id}/desktop/control`, {
      method: "PUT",
      body: JSON.stringify({ holder: "owner" }),
    });

    expect(put.status).toBe(409);
    expect(
      (
        await req(app, `/v1/agents/${agent.id}/desktop/viewer`, {
          method: "POST",
        })
      ).status,
    ).toBe(409);
  });

  test("a viewer link loads its page until its connection spends it", async () => {
    const { app, agent, viewerTickets } = desktopApp();

    const created = await req(app, `/v1/agents/${agent.id}/desktop/viewer`, {
      method: "POST",
    });

    expect(created.status).toBe(201);

    const { path } = await created.json();

    expect(path).toStartWith("/desktop-viewer/");

    const page = await app.request(path);

    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain(`${path}/websockify`);

    expect(viewerTickets.redeem(path.split("/").at(-1))).toEqual({
      agentId: agent.id,
      passive: false,
    });
    expect((await app.request(path)).status).toBe(404);
    expect((await app.request(`${path}/websockify`)).status).toBe(404);
  });

  test("the desktop status reports a running bot desktop", async () => {
    const running = new Set<string>();

    const { app, agent } = desktopApp(["desktop"], {
      desktopRunning: (id) => running.has(id),
    });

    const url = `/v1/agents/${agent.id}/desktop/status`;

    expect(await (await req(app, url)).json()).toEqual({ running: false });

    running.add(agent.id);

    expect(await (await req(app, url)).json()).toEqual({ running: true });

    const plain = desktopApp([], {
      desktop: false,
      desktopRunning: () => true,
    });

    expect(
      await (
        await req(plain.app, `/v1/agents/${plain.agent.id}/desktop/status`)
      ).json(),
    ).toEqual({ running: false });
  });

  test("a passive viewer link watches without booting the machine", async () => {
    const booted: string[] = [];

    const { app, agent, viewerTickets } = desktopApp(["desktop"], {
      startDesktop: (id) => Effect.sync(() => void booted.push(id)),
    });

    const url = `/v1/agents/${agent.id}/desktop/viewer`;

    const passive = await req(app, `${url}?passive=true`, { method: "POST" });
    const { path } = await passive.json();

    expect(passive.status).toBe(201);
    expect(viewerTickets.redeem(path.split("/").at(-1))).toEqual({
      agentId: agent.id,
      passive: true,
    });

    await req(app, url, { method: "POST" });
    await until(() => booted.length > 0);

    expect(booted).toEqual([agent.id]);
  });

  test("viewer links and control need the owner's token", async () => {
    const { app, agent } = desktopApp();

    const viewer = await app.request(`/v1/agents/${agent.id}/desktop/viewer`, {
      method: "POST",
    });

    expect(viewer.status).toBe(401);
  });

  test("desktop events start with the current control and follow each change", async () => {
    const { app, agent, desktopControl } = desktopApp();
    const res = await req(app, `/v1/agents/${agent.id}/desktop/events`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";

    const readUntil = async (text: string) => {
      while (!received.includes(text))
        received += decoder.decode((await reader.read()).value);
    };

    await readUntil('"holder":"bot"');
    expect(received).toContain("event: control");

    desktopControl.set(agent.id, "owner");
    await readUntil('"holder":"owner"');
    await reader.cancel();
  });
});

describe("job answer notifications", () => {
  test("the bot's answer to a job report becomes a reply event with the job's origin and name", () => {
    const { store, runtime } = setup();
    const service = standaloneBots(store, runtime);
    const heard: unknown[] = [];

    const agent = store.createAgent({
      name: "Desk",
      description: "",
      instructions: "",
      provider: "soma",
      model: "default",
      enabled: true,
      tools: ["desktop"],
      mcpServers: [],
      delegates: [],
    });

    service.onActivity((event) => heard.push(event));

    service.announceJobAnswer({
      agentId: agent.id,
      kind: "desktop",
      name: "github-login",
      entryId: `${agent.id}:7`,
      preview: "The job needs you to log in to GitHub.",
      eventId: "desktop-report:42",
    });

    service.announceJobAnswer({
      agentId: "00000000-0000-4000-8000-000000000999",
      kind: "desktop",
      name: "x",
      entryId: "1",
      preview: "x",
      eventId: "desktop-report:1",
    });

    expect(heard).toEqual([
      {
        type: "reply",
        executionId: "desktop-report:42",
        agentId: agent.id,
        agentName: "Desk",
        entryId: `${agent.id}:7`,
        origin: "desktop",
        jobName: "github-login",
        preview: "The job needs you to log in to GitHub.",
        createdAt: expect.any(String),
      },
    ]);
  });
});

describe("provider API keys from a password manager", () => {
  const REFERENCE = "op://Vault/OpenAI/key";

  const reference = {
    reference: { passwordManager: "1password", reference: REFERENCE },
  } as const;

  function vaultSetup(state: FakePasswordManager) {
    const { store, service, scheduler } = setup();
    const core = store.run(Effect.context<CoreServices>());
    const scope = Scope.makeUnsafe();

    const vault = Effect.runSync(
      Layer.buildWithScope(
        ProviderCredentials.layer.pipe(
          Layer.provideMerge(secretsLayer([fakeVendor(state)])),
          Layer.provide(Layer.succeedContext(core)),
        ),
        scope,
      ),
    );

    store.run(connectFakePasswordManager);

    const credentials = Context.get(vault, ProviderCredentials);
    const providerAuth = providerSignIns(
      credentials,
      hostModels(credentials, [{ provider: somaProvider({}) }]),
    );

    const app = testAPI(service, token, {
      scheduler,
      providerAuth,
      plugins: [somaPlugin({})],
    });

    return {
      app,
      credentials,
      put: (
        body:
          | { value: string }
          | typeof reference
          | ({ value: string } & typeof reference),
      ) =>
        req(app, "/v1/providers/soma", {
          method: "PUT",
          body: JSON.stringify({ baseUrl: "http://127.0.0.1:7662", ...body }),
        }),
      soma: async () =>
        (await req(app, "/v1/providers").then((r: Response) => r.json())).find(
          (provider: { provider: string }) => provider.provider === "soma",
        ),
      close: () => {
        Effect.runSync(Scope.close(scope, Exit.void));
        store.close();
      },
    };
  }

  test("a reference is stored and the model's key is read from the password manager", async () => {
    const api = vaultSetup(fakePasswordManager({ [REFERENCE]: "sk-vault" }));

    expect((await api.put(reference)).status).toBe(200);
    expect(await api.soma()).toMatchObject({
      credentialType: "api_key",
      apiKey: { passwordManager: "1password", reference: REFERENCE },
    });
    expect(await api.credentials.read("soma")).toEqual({
      type: "api_key",
      key: "sk-vault",
      env: { SOMA_URL: "http://127.0.0.1:7662" },
    });
    api.close();
  });

  test("a reference that can't be read answers 400 and keeps the previous key", async () => {
    const state = fakePasswordManager();
    const api = vaultSetup(state);

    await api.put({ value: "sk-stored" });
    state.mode = "unreachable";

    const response = await api.put(reference);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Fake could not be reached",
    });
    expect(await api.soma()).toMatchObject({
      apiKey: { passwordManager: null, reference: null },
    });
    expect(await api.credentials.read("soma")).toEqual({
      type: "api_key",
      key: "sk-stored",
      env: { SOMA_URL: "http://127.0.0.1:7662" },
    });
    api.close();
  });

  test("a body with both a key and a reference is rejected, even an empty key", async () => {
    const api = vaultSetup(fakePasswordManager({ [REFERENCE]: "sk-vault" }));

    for (const value of ["sk-typed", ""])
      expect((await api.put({ value, ...reference })).status).toBe(400);

    expect(await api.soma()).toMatchObject({ credentialType: null });
    api.close();
  });
});

describe("MCP server tokens from a password manager", () => {
  const REFERENCE = "op://Vault/Linear/token";
  const OTHER_REFERENCE = "op://Vault/Linear/other";

  const reference = (path = REFERENCE) => ({
    passwordManager: "1password" as const,
    reference: path,
  });

  type ServerBody = {
    name?: string;
    url?: string;
    agentId?: string;
    token?: { value?: string; reference?: ReturnType<typeof reference> } | null;
  };

  function mcpSetup(state: FakePasswordManager) {
    const { store, service } = setup();
    const core = store.run(Effect.context<CoreServices>());
    const scope = Scope.makeUnsafe();

    const vault = Effect.runSync(
      Layer.buildWithScope(
        secretsLayer([fakeVendor(state)]).pipe(
          Layer.provide(Layer.succeedContext(core)),
        ),
        scope,
      ),
    );

    store.run(connectFakePasswordManager);

    const run = runnerOf(Context.merge(core, vault));
    const disconnected: string[] = [];

    const integrations: McpIntegrations["Service"] = {
      oauthClient: undefined,
      failure: () => null,
      extensionsForAgent: async () => [],
      codemodeNamespaces: () => [],
      disconnect: (serverId) =>
        Effect.sync(() => {
          disconnected.push(serverId);
        }),
    };

    const app = contractApp();

    app.onError(handleApiError);
    registerMcpServerRoutes({
      register: pathRegister(
        app,
        runnerOf(
          Context.add(
            Context.merge(core, vault),
            McpServers,
            mcpServersOver(Context.merge(core, vault), integrations),
          ),
        ),
      ),
      service,
    });
    registerPluginSettingRoutes({
      register: pathRegister(app, run),
      plugins: [
        {
          id: "chat",
          settings: [
            { key: "token", kind: "secret", label: "Token", whenMissing: "" },
          ],
        },
      ],
    });

    const send = (method: string, path: string, body?: ServerBody) =>
      app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });

    return {
      state,
      store,
      run,
      disconnected,
      create: (body: ServerBody) =>
        send("POST", "/v1/mcp-servers", {
          name: "Linear",
          url: "https://mcp.linear.app/mcp",
          ...body,
        }),
      patch: (id: string, body: ServerBody) =>
        send("PATCH", `/v1/mcp-servers/${id}`, body),
      remove: (id: string) => send("DELETE", `/v1/mcp-servers/${id}`),
      list: async () => (await send("GET", "/v1/mcp-servers")).json(),
      setPluginToken: (body: z.input<typeof secretInput>) =>
        app.request("/v1/plugin-settings/chat/token", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      read: (path: string) =>
        run.runPromise(
          SecretValues.use((values) => values.read(reference(path))),
        ),
      close: () => {
        Effect.runSync(Scope.close(scope, Exit.void));
        store.close();
      },
    };
  }

  test("a server created with a token reference lists where its token is read from", async () => {
    const api = mcpSetup(fakePasswordManager({ [REFERENCE]: "lin_vault" }));
    const response = await api.create({ token: { reference: reference() } });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      token: { passwordManager: "1password", reference: REFERENCE },
    });
    expect(await api.list()).toMatchObject([
      {
        auth: "token",
        token: { passwordManager: "1password", reference: REFERENCE },
      },
    ]);
    api.close();
  });

  test("deleting a bot forgets its own servers' secrets and connections", async () => {
    const api = mcpSetup(fakePasswordManager());
    const bot = api.store.createAgent(agentInput("Ada"));

    const { id }: { id: string } = await (
      await api.create({ agentId: bot.id, token: { value: "lin_secret" } })
    ).json();

    const clear = await api.run.runPromise(
      BotDeletion.use((deletion) => deletion.prepare(bot.id)),
    );

    api.store.deleteAgent(bot.id);
    await api.run.runPromise(clear);

    expect(api.disconnected).toEqual([id]);
    expect(
      await api.run.runPromise(Secrets.use((s) => s.status(mcpTokenKey(id)))),
    ).toMatchObject({ configured: false });
    api.close();
  });

  test("deleting a server closes its connection", async () => {
    const api = mcpSetup(fakePasswordManager());
    const created: { id: string } = await (await api.create({})).json();

    expect((await api.remove(created.id)).status).toBe(204);
    expect(api.disconnected).toEqual([created.id]);
    api.close();
  });

  test("a plugin setting reads from a password manager only when its reference can be read", async () => {
    const api = mcpSetup(fakePasswordManager({ [REFERENCE]: "chat_vault" }));

    const missing = await api.setPluginToken({
      reference: reference("op://vault/missing/token"),
    });

    expect(missing.status).toBe(400);
    expect(
      (
        await api.setPluginToken({
          value: "chat_stored",
          reference: reference(),
        })
      ).status,
    ).toBe(400);
    expect((await api.setPluginToken({})).status).toBe(400);

    const saved = await api.setPluginToken({ reference: reference() });

    expect(await saved.json()).toMatchObject({
      secret: {
        configured: true,
        passwordManager: "1password",
        reference: REFERENCE,
      },
    });

    const stored = await api.setPluginToken({ value: "chat_stored" });

    expect(await stored.json()).toMatchObject({
      secret: { configured: true, passwordManager: null, reference: null },
    });
    api.close();
  });

  test("replacing a token reference with a token reads nothing and closes the connection", async () => {
    const api = mcpSetup(fakePasswordManager({ [REFERENCE]: "lin_vault" }));

    const { id } = await (
      await api.create({ token: { reference: reference() } })
    ).json();

    api.state.mode = "unreachable";

    const response = await api.patch(id, { token: { value: "lin_stored" } });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      token: { passwordManager: null, reference: null },
    });
    expect(api.state.reads).toBe(1);
    expect(api.disconnected).toEqual([id]);
    api.close();
  });

  test("a new token reference closes the connection and forgets the old value", async () => {
    const api = mcpSetup(
      fakePasswordManager({
        [REFERENCE]: "lin_vault",
        [OTHER_REFERENCE]: "lin_other",
      }),
    );

    const { id } = await (
      await api.create({ token: { reference: reference() } })
    ).json();

    await api.read(REFERENCE);
    expect(api.state.reads).toBe(1);

    expect(
      (
        await api.patch(id, {
          token: { reference: reference(OTHER_REFERENCE) },
        })
      ).status,
    ).toBe(200);
    expect(api.disconnected).toEqual([id]);

    await api.read(REFERENCE);
    expect(api.state.reads).toBe(3);
    api.close();
  });

  test("a token reference that can't be read answers 400 and changes nothing", async () => {
    const api = mcpSetup(fakePasswordManager({ [REFERENCE]: "lin_vault" }));

    const { id } = await (
      await api.create({ token: { reference: reference() } })
    ).json();

    api.state.mode = "unreachable";

    const response = await api.patch(id, {
      name: "Renamed",
      token: { reference: reference(OTHER_REFERENCE) },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Fake could not be reached",
    });
    expect(
      (await api.create({ token: { reference: reference() } })).status,
    ).toBe(400);
    expect(await api.list()).toMatchObject([
      { id, name: "Linear", token: { reference: REFERENCE } },
    ]);
    expect(api.disconnected).toEqual([]);
    api.close();
  });

  test("a token and a token reference together are rejected", async () => {
    const api = mcpSetup(fakePasswordManager({ [REFERENCE]: "lin_vault" }));

    expect(
      (
        await api.create({
          token: { value: "lin_stored", reference: reference() },
        })
      ).status,
    ).toBe(400);
    expect(await api.list()).toEqual([]);
    api.close();
  });
});
