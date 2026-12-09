import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { agents } from "../bot-store/schema";
import {
  CHANGE_ACTIONS,
  CHANGE_ACTORS,
  CHANGE_TARGETS,
} from "../shared/domain";

export const skills = sqliteTable("skills", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  instructions: text("instructions").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  agentId: text("agent_id").references(() => agents.id, {
    onDelete: "cascade",
  }),
  description: text("description").notNull().default(""),
  createdBy: text("created_by").notNull().default("owner"),
  sourceExecutionId: text("source_execution_id"),
  useCount: integer("use_count").notNull().default(0),
  lastUsedAt: text("last_used_at"),
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
});

export const skillDocuments = sqliteTable(
  "skill_documents",
  {
    skillId: text("skill_id")
      .notNull()
      .references(() => skills.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: text("content").notNull(),
  },
  (table) => [primaryKey({ columns: [table.skillId, table.path] })],
);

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
