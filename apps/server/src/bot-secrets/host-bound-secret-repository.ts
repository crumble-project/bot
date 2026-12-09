import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { nowIso } from "../shared/time";
import { parseHosts } from "./schema";

type HostBoundTable = SQLiteTable & {
  agentId: AnySQLiteColumn;
  name: AnySQLiteColumn;
};

type WriteValues = {
  agentId: string;
  name: string;
  hosts: string;
  at: string;
};

export const hostBoundSecretCrud = <
  TTable extends HostBoundTable,
  TRow extends { hosts: string },
  TRecord,
>(options: {
  db: ProductDatabase["Service"];
  service: string;
  table: TTable;
  selectRows: (where: SQL | undefined) => Effect.Effect<Array<TRow>>;
  mapRow: (row: Omit<TRow, "hosts"> & { hosts: Array<string> }) => TRecord;
  notStoredMessage: string;
}) => {
  const { db, service, table, selectRows, mapRow, notStoredMessage } = options;

  const byKey = (agentId: string, name: string) =>
    and(eq(table.agentId, agentId), eq(table.name, name));

  const toRecord = (row: TRow): TRecord =>
    mapRow({ ...row, hosts: parseHosts(row.hosts) });

  const list = Effect.fn(`${service}.list`)(function* (agentId: string) {
    const rows = yield* selectRows(eq(table.agentId, agentId));

    return rows.map(toRecord);
  }, Effect.orDie);

  const get = Effect.fn(`${service}.get`)(function* (
    agentId: string,
    name: string,
  ) {
    const [row] = yield* selectRows(byKey(agentId, name));

    return row ? toRecord(row) : undefined;
  }, Effect.orDie);

  const upsert = Effect.fn(`${service}.save`)(function* (
    agentId: string,
    name: string,
    hostsList: ReadonlyArray<string>,
    write: (values: WriteValues) => Effect.Effect<void>,
  ) {
    const at = yield* nowIso;
    const hosts = JSON.stringify(hostsList);

    yield* write({ agentId, name, hosts, at });

    return required(yield* get(agentId, name), notStoredMessage);
  }, Effect.orDie);

  const remove = Effect.fn(`${service}.delete`)(function* (
    agentId: string,
    name: string,
  ) {
    const deleted = yield* db
      .delete(table)
      .where(byKey(agentId, name))
      .returning({ name: table.name });

    return deleted.length > 0;
  }, Effect.orDie);

  const touch = Effect.fn(`${service}.touch`)(function* (
    agentId: string,
    name: string,
    at: string,
  ) {
    yield* db.run(
      sql`UPDATE ${table} SET last_used_at = ${at} WHERE ${byKey(agentId, name)}`,
    );
  }, Effect.orDie);

  return { list, get, upsert, delete: remove, touch };
};
