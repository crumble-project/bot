import {
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { StationJob, StationStartInput } from "./station-client";
export const stationJobs = sqliteTable(
  "station_jobs",
  {
    owner: text("owner").notNull(),
    id: text("id").notNull(),
    agentId: text("agent_id").notNull(),
    name: text("name").notNull(),
    base: text("base").notNull(),
    repo: text("repo").notNull(),
    reporter: text("reporter"),
    ref: text("ref").notNull().default("main"),
    digest: text("digest"),
    start: text("start", { mode: "json" }).$type<StationStartInput>(),
    card: text("card", { mode: "json" }).$type<StationJob>(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.id] }),
    uniqueIndex("station_job_name").on(t.owner, t.agentId, t.name),
  ],
);
export const stationCursors = sqliteTable("station_cursors", {
  owner: text("owner").primaryKey(),
  after: integer("after").notNull(),
});
export const stationDeliveries = sqliteTable("station_deliveries", {
  key: text("key").primaryKey(),
  owner: text("owner").notNull(),
  jobId: text("job_id").notNull(),
  kind: text("kind").$type<"question" | "terminal">().notNull(),
  job: text("job", { mode: "json" }).$type<StationJob>().notNull(),
  receipt: text("receipt"),
});
