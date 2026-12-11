import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import type { SignatureScheme } from "../contract/event-sources";

export const eventSources = sqliteTable("event_sources", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
  signatureScheme: text("signature_scheme").$type<SignatureScheme>(),
  rejectedCount: integer("rejected_count").notNull().default(0),
});

export const relayEvents = sqliteTable(
  "relay_events",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id").notNull(),
    receivedAt: text("received_at").notNull(),
    method: text("method").notNull(),
    query: text("query").notNull(),
    headers: text("headers", { mode: "json" })
      .$type<Array<[string, string]>>()
      .notNull(),
    body: text("body").notNull(),
    storedAt: text("stored_at").notNull(),
  },
  (table) => [index("relay_events_by_stored_at").on(table.storedAt)],
);

export const rejectedRelayEvents = sqliteTable("rejected_relay_events", {
  id: text("id").primaryKey(),
  storedAt: text("stored_at").notNull(),
});
