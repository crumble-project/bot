import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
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
