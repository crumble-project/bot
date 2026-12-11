import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { Effect, Exit, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { productLayer } from "../app/product-layer";
import { AgentRepository } from "../bot-store/agent-repository";
import { SecretRepository } from "../secrets/secret-repository";
import { Secrets, secretsLayer } from "../secrets/secrets";
import { ScheduleRepository } from "../automations/schedule-repository";
import { agentInput } from "../contract/agents";
import { scheduleInput } from "../contract/schedules";
import { ProductDatabase } from "../shared/product-database";
import { schedules } from "../bot-store/schema.schedules";
import { EventRepository } from "./event-repository";
import { EventRelay, RELAY_TOKEN_KEY } from "./event-relay";
import { EventSources } from "./event-sources";
import { eventRuns } from "../automations/schema.event-runs";
import { secrets as secretRows } from "../secrets/schema";
import { signingSecretKey } from "./signatures";
import { createHmac } from "node:crypto";
import {
  fakePasswordManager,
  fakeVendor,
  connectFakePasswordManager,
} from "../../test/support/fake-password-manager";
import { SecretValues } from "../secrets/secret-values";
import { PasswordManagerRepository } from "../secrets/password-manager-repository";
import { relayEvents } from "./schema";
import { eq, sql } from "drizzle-orm";
import { consumerMessage, type EventMessage } from "@doorstep/protocol";
import { until } from "../../test/support/until";

const TOKEN = "account-token";
const ada = "00000000-0000-4000-8000-000000000001";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const event = (id: string): EventMessage => ({
  type: "event",
  id,
  sourceId: "source-1",
  receivedAt: "2026-11-01T08:00:00.000Z",
  method: "POST",
  query: "a=1",
  headers: [["content-type", "application/json"]],
  body: Buffer.from('{"action":"opened"}').toString("base64"),
});

function fakeRelay(protocol = 1) {
  const acks: string[] = [];
  const authorizations: (string | null)[] = [];
  const deleted: string[] = [];
  const sockets = new Set<ServerWebSocket<unknown>>();
  let sources = 0;

  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization");
      authorizations.push(authorization);

      if (authorization !== `Bearer ${TOKEN}`)
        return new Response("Unauthorized", { status: 401 });

      if (url.pathname === "/v1/connect")
        return server.upgrade(request)
          ? undefined
          : new Response("Upgrade failed", { status: 400 });

      if (url.pathname === "/v1/sources" && request.method === "POST") {
        const id = `source-${++sources}`;

        return Response.json(
          { id, url: `${url.origin}/h/account/${id}-secret` },
          { status: 201 },
        );
      }

      const match = /^\/v1\/sources\/(.+)$/.exec(url.pathname);

      if (match && request.method === "DELETE") {
        deleted.push(decodeURIComponent(match[1]!));

        return new Response(null, { status: 204 });
      }

      return new Response("Not found", { status: 404 });
    },
    websocket: {
      open(socket) {
        sockets.add(socket);
        socket.send(
          JSON.stringify({ type: "hello", protocol, accountId: "account" }),
        );
      },
      message(_socket, message) {
        const ack = consumerMessage.safeParse(JSON.parse(String(message)));

        if (ack.success) acks.push(ack.data.id);
      },
      close(socket) {
        sockets.delete(socket);
      },
    },
  });

  cleanups.push(() => server.stop(true));

  return {
    url: server.url.origin,
    acks,
    authorizations,
    deleted,
    send: (message: EventMessage) => {
      for (const socket of sockets) socket.send(JSON.stringify(message));
    },
    drop: () => {
      for (const socket of sockets) socket.close();
    },
    connections: () => sockets.size,
  };
}

async function fixture(manager = fakePasswordManager()) {
  const folder = mkdtempSync(join(tmpdir(), "crumble-event-relay-"));

  const runtime = ManagedRuntime.make(
    EventSources.layer.pipe(
      Layer.provideMerge(EventRelay.layer),
      Layer.provideMerge(secretsLayer([fakeVendor(manager)])),
      Layer.provideMerge(productLayer(folder)),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

  cleanups.push(async () => {
    await runtime.dispose();
    rmSync(folder, { recursive: true, force: true });
  });

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | EventSources
      | EventRelay
      | EventRepository
      | SecretRepository
      | ScheduleRepository
      | AgentRepository
      | ProductDatabase
      | Secrets
      | SecretValues
      | PasswordManagerRepository
    >,
  ) => runtime.runPromise(effect);

  const tick = () => run(EventRelay.use((relay) => relay.tick));

  const status = () => run(EventRelay.use((relay) => relay.status));

  const configure = async (
    url: string | null,
    token: string | null = TOKEN,
  ) => {
    if (token)
      await run(SecretRepository.use((s) => s.set(RELAY_TOKEN_KEY, token)));
    await run(EventSources.use((sources) => sources.setRelayUrl(url)));
  };

  const storedEvents = () =>
    run(
      ProductDatabase.use((db) =>
        db.select().from(relayEvents).pipe(Effect.orDie),
      ),
    );

  return { runtime, run, tick, status, configure, storedEvents };
}

test("the relay connects with the account token, stores each event once, and acks it", async () => {
  const relay = fakeRelay();
  const { configure, status, storedEvents, run } = await fixture();

  await configure(relay.url);
  await until(async () => (await status()).status === "connected");
  expect(relay.authorizations).toEqual([`Bearer ${TOKEN}`]);

  relay.send(event("01A"));
  await until(() => relay.acks.includes("01A"));
  relay.send(event("01A"));
  await until(() => relay.acks.length === 2);

  expect(relay.acks).toEqual(["01A", "01A"]);
  expect(await storedEvents()).toHaveLength(1);
  expect(
    await run(EventRepository.use((events) => events.getEvent("01A"))),
  ).toEqual({
    id: "01A",
    sourceId: "source-1",
    receivedAt: "2026-11-01T08:00:00.000Z",
    method: "POST",
    query: "a=1",
    headers: [["content-type", "application/json"]],
    body: "eyJhY3Rpb24iOiJvcGVuZWQifQ==",
  });
  expect(await status()).toEqual({
    url: relay.url,
    tokenConfigured: true,
    status: "connected",
    error: null,
  });
});

test("a relay speaking another protocol stops the connection until the settings change", async () => {
  const relay = fakeRelay(2);
  const { configure, status, tick } = await fixture();

  await configure(relay.url);
  await until(
    async () =>
      (await status()).error ===
      "The relay speaks protocol 2; this server needs 1.",
  );
  await until(() => relay.connections() === 0);
  const attempts = relay.authorizations.length;

  await tick();
  await Bun.sleep(50);
  expect(relay.authorizations).toHaveLength(attempts);

  await configure(`${relay.url}/`);
  await until(() => relay.authorizations.length > attempts);
});

test("a dropped connection reconnects only after the reconnect delay", async () => {
  const relay = fakeRelay();
  const { configure, status, tick, run } = await fixture();

  await configure(relay.url);
  await until(async () => (await status()).status === "connected");
  relay.drop();
  await until(async () => (await status()).status === "error");
  expect((await status()).error).toBe(
    "Lost the connection to the event relay. Reconnecting automatically.",
  );

  await tick();
  await Bun.sleep(50);
  expect(relay.connections()).toBe(0);

  await run(TestClock.adjust("61 seconds"));
  await tick();
  await until(async () => (await status()).status === "connected");
});

test("a flapping relay backs off until a connection holds", async () => {
  const relay = fakeRelay();
  const { configure, status, tick, run } = await fixture();

  const dropped = async () => {
    relay.drop();
    await until(async () => (await status()).status === "error");
  };

  await configure(relay.url);
  await until(async () => (await status()).status === "connected");
  await dropped();
  await run(TestClock.adjust("61 seconds"));
  await tick();
  await until(async () => (await status()).status === "connected");
  await dropped();

  await run(TestClock.adjust("61 seconds"));
  await tick();
  await Bun.sleep(50);
  expect(relay.connections()).toBe(0);

  await run(TestClock.adjust("61 seconds"));
  await tick();
  await until(async () => (await status()).status === "connected");

  await run(TestClock.adjust("5 minutes"));
  await tick();
  await dropped();
  await run(TestClock.adjust("61 seconds"));
  await tick();
  await until(async () => (await status()).status === "connected");
});

test("the relay status explains a missing URL or token", async () => {
  const { configure, status } = await fixture();

  expect(await status()).toEqual({
    url: null,
    tokenConfigured: false,
    status: "disconnected",
    error: null,
  });

  await configure("http://127.0.0.1:9", null);
  expect(await status()).toEqual({
    url: "http://127.0.0.1:9",
    tokenConfigured: false,
    status: "error",
    error: "Configure the Doorstep account token.",
  });
});

test("event sources are created and deleted on the relay, and kept while an automation uses them", async () => {
  const relay = fakeRelay();
  const { configure, run } = await fixture();

  await configure(relay.url);

  const created = await run(
    EventSources.use((sources) => sources.create("GitHub crumble")),
  );

  expect(created).toMatchObject({
    id: "source-1",
    name: "GitHub crumble",
    usedBy: 0,
    address: `${relay.url}/h/account/source-1-secret`,
  });
  expect(await run(EventSources.use((sources) => sources.list))).toEqual([
    {
      id: "source-1",
      name: "GitHub crumble",
      createdAt: created.createdAt,
      usedBy: 0,
      signatureScheme: null,
      rejectedCount: 0,
      signingSecret: {
        configured: false,
        passwordManager: null,
        reference: null,
      },
    },
  ]);

  await run(
    Effect.gen(function* () {
      yield* (yield* AgentRepository).create(
        agentInput.parse({ name: "Ada" }),
        ada,
      );

      const schedule = yield* (yield* ScheduleRepository).create(
        scheduleInput.parse({
          agentId: ada,
          name: "Triage",
          prompt: "Triage the issue",
          cron: "0 9 * * *",
        }),
        null,
      );

      yield* ProductDatabase.use((db) =>
        db
          .update(schedules)
          .set({ eventSourceId: "source-1" })
          .where(eq(schedules.id, schedule.id))
          .pipe(Effect.orDie),
      );
    }),
  );

  const refused = await run(
    EventSources.use((sources) => sources.remove("source-1")).pipe(Effect.exit),
  );

  expect(Exit.isFailure(refused) && String(refused.cause)).toContain(
    "Used by 1 automation",
  );
  expect(relay.deleted).toEqual([]);

  await run(
    ProductDatabase.use((db) =>
      db.update(schedules).set({ eventSourceId: null }).pipe(Effect.orDie),
    ),
  );
  await run(EventSources.use((sources) => sources.remove("source-1")));
  expect(relay.deleted).toEqual(["source-1"]);
  expect(await run(EventSources.use((sources) => sources.list))).toEqual([]);
});

test("creating a source explains a rejected token", async () => {
  const relay = fakeRelay();
  const { configure, run } = await fixture();

  await configure(relay.url, "wrong-token");

  const exit = await run(
    EventSources.use((sources) => sources.create("GitHub")).pipe(Effect.exit),
  );

  expect(Exit.isFailure(exit) && String(exit.cause)).toContain(
    "The relay rejected the account token",
  );
});

const githubSecret = "signature-test-secret";
const githubEvent = (id: string) => {
  const message = event(id);
  message.headers.push([
    "x-hub-signature-256",
    `sha256=${createHmac("sha256", githubSecret).update(Buffer.from(message.body, "base64")).digest("hex")}`,
  ]);
  return message;
};

async function addAutomation(run: Awaited<ReturnType<typeof fixture>>["run"]) {
  await run(
    Effect.gen(function* () {
      yield* (yield* AgentRepository).create(
        agentInput.parse({ name: "Ada" }),
        ada,
      );
      yield* (yield* ScheduleRepository).create(
        scheduleInput.parse({
          agentId: ada,
          name: "Triage",
          prompt: "Triage",
          eventSourceId: "source-1",
        }),
        null,
      );
    }),
  );
}

test("signature rejects are acked once per ID without payloads or automation runs; valid events run", async () => {
  const relay = fakeRelay();
  const { configure, run, status, storedEvents } = await fixture();
  await configure(relay.url);
  await run(
    EventSources.use((sources) =>
      sources.create({
        name: "GitHub",
        signatureScheme: "github",
        signingSecret: { value: githubSecret },
      }),
    ),
  );
  await addAutomation(run);
  await until(async () => (await status()).status === "connected");
  const send = async (message: EventMessage) => {
    const count = relay.acks.length;
    relay.send(message);
    await until(() => relay.acks.length > count);
  };
  await send(event("missing"));
  await send(event("missing"));
  await send({
    ...githubEvent("invalid"),
    body: Buffer.from("forged").toString("base64"),
  });
  expect(await storedEvents()).toHaveLength(0);
  const runs = () =>
    run(
      ProductDatabase.use((db) =>
        db.select().from(eventRuns).pipe(Effect.orDie),
      ),
    );
  expect(await runs()).toHaveLength(0);
  const sources = () => run(EventSources.use((sources) => sources.list));
  expect((await sources())[0]?.rejectedCount).toBe(2);
  await send(githubEvent("valid"));
  await send(githubEvent("valid"));
  expect(await storedEvents()).toHaveLength(1);
  expect(await runs()).toHaveLength(1);
  await run(
    EventSources.use((sources) =>
      sources.update("source-1", { name: "Renamed", signatureScheme: null }),
    ),
  );
  await send(event("missing"));
  expect(await storedEvents()).toHaveLength(1);
  await send(event("unsigned"));
  expect(await storedEvents()).toHaveLength(2);
  expect(await runs()).toHaveLength(2);
  expect((await sources())[0]).toMatchObject({
    name: "Renamed",
    signatureScheme: null,
    rejectedCount: 2,
    signingSecret: { configured: false },
  });
});

test("source editing preserves encrypted secrets, hides values, rejects bad configuration, and removes secrets", async () => {
  const relay = fakeRelay();
  const { configure, run } = await fixture();
  await configure(relay.url);
  const created = await run(
    EventSources.use((sources) =>
      sources.create({
        name: "GitHub",
        signatureScheme: "github",
        signingSecret: { value: githubSecret },
      }),
    ),
  );
  expect(JSON.stringify(created)).not.toContain(githubSecret);
  const encrypted = await run(
    ProductDatabase.use((db) =>
      db
        .select()
        .from(secretRows)
        .where(eq(secretRows.key, signingSecretKey(created.id)))
        .pipe(Effect.orDie),
    ),
  );
  expect(encrypted[0]?.value).not.toContain(githubSecret);
  expect(encrypted[0]?.value).not.toBe(githubSecret);
  const edit = (value: Parameters<EventSources["Service"]["update"]>[1]) =>
    run(EventSources.use((sources) => sources.update(created.id, value)));
  expect(await edit({ name: "Renamed" })).toMatchObject({
    name: "Renamed",
    signatureScheme: "github",
    signingSecret: { configured: true },
  });
  await expect(
    edit({
      name: "Bad",
      signatureScheme: "standard-webhooks",
      signingSecret: { value: "whsec_invalid!" },
    }),
  ).rejects.toThrow("Could not save an available signing secret");
  expect(await run(EventSources.use((sources) => sources.list))).toEqual(
    [{ ...created, address: undefined, name: "Renamed" }].map(
      ({ address: _, ...source }) => source,
    ),
  );
  await expect(
    edit({
      name: "Bad",
      signatureScheme: null,
      signingSecret: { value: "secret" },
    }),
  ).rejects.toThrow("Choose a signature scheme");
  await run(EventSources.use((sources) => sources.remove(created.id)));
  expect(
    await run(
      SecretRepository.use((secrets) =>
        secrets.get(signingSecretKey(created.id)),
      ),
    ),
  ).toBeUndefined();
});

test("missing, corrupt encrypted, and unavailable reference secrets reject without bypass", async () => {
  const manager = fakePasswordManager({
    "op://Vault/Webhook/secret": githubSecret,
  });
  const relay = fakeRelay();
  const { configure, run, status, storedEvents } = await fixture(manager);
  await configure(relay.url);
  await run(connectFakePasswordManager);
  const created = await run(
    EventSources.use((sources) =>
      sources.create({
        name: "GitHub",
        signatureScheme: "github",
        signingSecret: {
          reference: {
            passwordManager: "1password",
            reference: "op://Vault/Webhook/secret",
          },
        },
      }),
    ),
  );
  expect(created.signingSecret).toEqual({
    configured: true,
    passwordManager: "1password",
    reference: "op://Vault/Webhook/secret",
  });
  await addAutomation(run);
  await until(async () => (await status()).status === "connected");
  const send = async (id: string) => {
    relay.send(githubEvent(id));
    await until(() => relay.acks.includes(id));
  };
  await send("reference-valid");
  expect(await storedEvents()).toHaveLength(1);
  manager.mode = "unreachable";
  await run(
    SecretValues.use((values) =>
      values.forget("1password", "op://Vault/Webhook/secret"),
    ),
  );
  await send("unavailable");
  await run(
    SecretRepository.use((secrets) =>
      secrets.delete(signingSecretKey(created.id)),
    ),
  );
  await send("missing-secret");
  await run(
    SecretRepository.use((secrets) =>
      secrets.set(signingSecretKey(created.id), githubSecret),
    ),
  );
  await run(
    ProductDatabase.use((db) =>
      db
        .update(secretRows)
        .set({ value: "corrupt ciphertext" })
        .where(eq(secretRows.key, signingSecretKey(created.id)))
        .pipe(Effect.orDie),
    ),
  );
  await send("corrupt-secret");
  expect(await storedEvents()).toHaveLength(1);
  expect(
    await run(
      ProductDatabase.use((db) =>
        db.select().from(eventRuns).pipe(Effect.orDie),
      ),
    ),
  ).toHaveLength(1);
  expect(
    (await run(EventSources.use((sources) => sources.list)))[0]?.rejectedCount,
  ).toBe(3);
});

test("a rejection storage failure withholds the ack until a retry commits", async () => {
  const relay = fakeRelay();
  const { configure, run, status } = await fixture();
  await configure(relay.url);
  await run(
    EventSources.use((sources) =>
      sources.create({
        name: "GitHub",
        signatureScheme: "github",
        signingSecret: { value: githubSecret },
      }),
    ),
  );
  await until(async () => (await status()).status === "connected");
  await run(
    ProductDatabase.use((db) =>
      db
        .run(
          sql`CREATE TRIGGER reject_counter BEFORE UPDATE OF rejected_count ON event_sources BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`,
        )
        .pipe(Effect.orDie),
    ),
  );
  relay.send(event("retry-reject"));
  await until(
    async () =>
      (await status()).error?.includes("could not be stored") === true,
  );
  expect(relay.acks).toEqual([]);
  await run(
    ProductDatabase.use((db) =>
      db.run(sql`DROP TRIGGER reject_counter`).pipe(Effect.orDie),
    ),
  );
  relay.send(event("retry-reject"));
  await until(() => relay.acks.includes("retry-reject"));
  expect(
    (await run(EventSources.use((sources) => sources.list)))[0]?.rejectedCount,
  ).toBe(1);
});

for (const scheme of ["stripe", "standard-webhooks"] as const) {
  test(`${scheme} valid events alone reach automations, with timestamp rejects counted`, async () => {
    const relay = fakeRelay();
    const { configure, run, status, storedEvents } = await fixture();
    await configure(relay.url);
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    await run(
      EventSources.use((sources) =>
        sources.create({
          name: scheme,
          signatureScheme: scheme,
          signingSecret: { value: secret },
        }),
      ),
    );
    await addAutomation(run);
    await until(async () => (await status()).status === "connected");
    const key =
      scheme === "stripe"
        ? Buffer.from(secret)
        : Buffer.from(secret.slice(6), "base64");
    const message = (id: string, timestamp: string) => {
      const message = event(id);
      const prefix =
        scheme === "stripe" ? `${timestamp}.` : `provider-event.${timestamp}.`;
      const mac = createHmac("sha256", key)
        .update(prefix)
        .update(Buffer.from(message.body, "base64"));
      message.headers =
        scheme === "stripe"
          ? [["stripe-signature", `t=${timestamp},v1=${mac.digest("hex")}`]]
          : [
              ["webhook-id", "provider-event"],
              ["webhook-timestamp", timestamp],
              ["webhook-signature", `v1,${mac.digest("base64")}`],
            ];
      return message;
    };
    for (const [id, timestamp] of [
      ["valid", "0"],
      ["old", "301"],
      ["future", "302"],
    ] as const) {
      relay.send(message(id, timestamp));
      await until(() => relay.acks.includes(id));
    }
    expect(await storedEvents()).toHaveLength(1);
    expect(
      await run(
        ProductDatabase.use((db) =>
          db.select().from(eventRuns).pipe(Effect.orDie),
        ),
      ),
    ).toHaveLength(1);
    expect(
      (await run(EventSources.use((sources) => sources.list)))[0]
        ?.rejectedCount,
    ).toBe(2);
  });
}
