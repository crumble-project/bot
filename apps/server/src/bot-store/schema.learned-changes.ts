import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  CHANGE_ACTIONS,
  CHANGE_ACTORS,
  CHANGE_TARGETS,
} from "../shared/domain";

export const learnedChanges = sqliteTable(
  "learned_changes",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id"),
    actor: text("actor", { enum: CHANGE_ACTORS }).notNull(),
    target: text("target", { enum: CHANGE_TARGETS }).notNull(),
    targetId: text("target_id").notNull(),
    action: text("action", { enum: CHANGE_ACTIONS }).notNull(),
    beforeState: text("before_state"),
    afterState: text("after_state"),
    source: text("source"),
    revertsId: text("reverts_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("learned_changes_agent").on(table.agentId, table.createdAt),
  ],
);
