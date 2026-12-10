import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { agents } from "../src/bot-store/schema";

export const callRequests = sqliteTable(
  "call_requests",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    number: text("number").notNull(),
    callee: text("callee").notNull(),
    goal: text("goal").notNull(),
    opening: text("opening").notNull(),
    status: text("status").notNull(),
    callId: text("call_id"),
    conversationId: text("conversation_id"),
    outcome: text("outcome"),
    error: text("error"),
    requestedAt: text("requested_at").notNull(),
    decidedAt: text("decided_at"),
    endedAt: text("ended_at"),
  },
  (t) => [
    index("call_requests_by_agent").on(t.agentId),
    index("call_requests_by_call").on(t.callId),
  ],
);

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
    start: text("start", { mode: "json" }),
    card: text("card", { mode: "json" }),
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
  kind: text("kind").notNull(),
  job: text("job", { mode: "json" }).notNull(),
  receipt: text("receipt"),
});
