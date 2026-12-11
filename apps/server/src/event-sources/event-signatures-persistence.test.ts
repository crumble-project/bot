import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect, ManagedRuntime } from "effect";
import { productLayer } from "../app/product-layer";
import { migrateFile, migrationsFolder } from "../shared/database";
import { SecretRepository } from "../secrets/secret-repository";
import { EventRepository } from "./event-repository";
import { signingSecretKey } from "./signatures";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});
const folder = () => {
  const path = mkdtempSync("/tmp/crumble-signature-persistence-");
  folders.push(path);
  return path;
};

test("preceding-schema upgrade keeps existing sources and events unsigned, then counters and encrypted secrets survive reopen", async () => {
  const data = folder();
  const previous = folder();
  const migrations = readdirSync(migrationsFolder("store")).sort();
  const signatures = migrations.findIndex((name) =>
    name.endsWith("_event_source_signatures"),
  );
  expect(signatures).toBeGreaterThan(0);
  for (const migration of migrations.slice(0, signatures))
    cpSync(
      join(migrationsFolder("store"), migration),
      join(previous, migration),
      { recursive: true },
    );
  const file = join(data, "store.sqlite");
  Effect.runSync(migrateFile(file, previous));
  const db = new Database(file);
  db.run(
    "INSERT INTO event_sources (id, name, created_at) VALUES ('source', 'Existing', '2026-01-01')",
  );
  db.run(
    "INSERT INTO relay_events (id, source_id, received_at, method, query, headers, body, stored_at) VALUES ('old', 'source', '2026-01-01', 'POST', '', '[]', '', '2026-01-01')",
  );
  db.close();
  const first = ManagedRuntime.make(productLayer(data));
  try {
    expect(
      await first.runPromise(
        EventRepository.use((events) => events.getSource("source")),
      ),
    ).toEqual({
      id: "source",
      name: "Existing",
      createdAt: "2026-01-01",
      signatureScheme: null,
      rejectedCount: 0,
    });
    expect(
      await first.runPromise(
        EventRepository.use((events) => events.getEvent("old")),
      ),
    ).not.toBeNull();
    await first.runPromise(
      Effect.gen(function* () {
        const events = yield* EventRepository;
        yield* events.updateSource("source", {
          name: "Signed",
          signatureScheme: "github",
        });
        yield* (yield* SecretRepository).set(
          signingSecretKey("source"),
          "persisted-secret",
        );
        yield* events.rejectEvent("bad", "source");
        yield* events.rejectEvent("bad", "source");
      }),
    );
  } finally {
    await first.dispose();
  }
  const second = ManagedRuntime.make(productLayer(data));
  try {
    expect(
      await second.runPromise(
        EventRepository.use((events) => events.getSource("source")),
      ),
    ).toMatchObject({
      name: "Signed",
      signatureScheme: "github",
      rejectedCount: 1,
    });
    expect(
      await second.runPromise(
        SecretRepository.use((secrets) =>
          secrets.get(signingSecretKey("source")),
        ),
      ),
    ).toBe("persisted-secret");
    await second.runPromise(
      EventRepository.use((events) => events.rejectEvent("bad", "source")),
    );
    expect(
      await second.runPromise(
        EventRepository.use((events) =>
          events.storeEvent({
            id: "bad",
            sourceId: "source",
            method: "POST",
            query: "",
            body: "",
            headers: [],
            receivedAt: "2026-01-01",
          }),
        ),
      ),
    ).toEqual({ stored: false, runs: 0 });
    await second.runPromise(
      EventRepository.use((events) => events.prune("9999")),
    );
    expect(
      await second.runPromise(
        EventRepository.use((events) => events.getSource("source")),
      ),
    ).toMatchObject({ rejectedCount: 1 });
  } finally {
    await second.dispose();
  }
});

test("rejection marker and counter roll back together on write failure", async () => {
  const data = folder();
  const runtime = ManagedRuntime.make(productLayer(data));
  try {
    await runtime.runPromise(
      EventRepository.use((events) =>
        events.addSource({
          id: "source",
          name: "Test",
          createdAt: "2026-01-01",
        }),
      ),
    );
    const db = new Database(join(data, "store.sqlite"));
    try {
      db.run(
        "CREATE TRIGGER reject_counter BEFORE UPDATE OF rejected_count ON event_sources BEGIN SELECT RAISE(ABORT, 'write failed'); END",
      );
      await expect(
        runtime.runPromise(
          EventRepository.use((events) => events.rejectEvent("bad", "source")),
        ),
      ).rejects.toThrow();
      expect(db.query("SELECT * FROM rejected_relay_events").all()).toEqual([]);
      db.run("DROP TRIGGER reject_counter");
      await runtime.runPromise(
        EventRepository.use((events) => events.rejectEvent("bad", "source")),
      );
      expect(
        await runtime.runPromise(
          EventRepository.use((events) => events.getSource("source")),
        ),
      ).toMatchObject({ rejectedCount: 1 });
    } finally {
      db.close();
    }
  } finally {
    await runtime.dispose();
  }
});
