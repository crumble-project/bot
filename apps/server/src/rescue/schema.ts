import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { agents, conversations } from "../bot-store/schema";
import {
  RESCUE_CONNECTION_STATUSES,
  RESCUE_DRIVERS,
  RESCUE_EXECUTIONS,
  RESCUE_SAVE_STATES,
  RESCUE_TASK_STATES,
} from "../contract/rescue";

export const rescueConnections = sqliteTable(
  "rescue_connections",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
    status: text("status", { enum: RESCUE_CONNECTION_STATUSES }).notNull(),
    label: text("label").notNull().default(""),
    issuedAt: text("issued_at").notNull(),
    revokedAt: text("revoked_at"),
  },
  (table) => [
    uniqueIndex("rescue_connections_token_hash").on(table.tokenHash),
    index("rescue_connections_status").on(table.status),
  ],
);

export const rescueTasks = sqliteTable(
  "rescue_tasks",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id").references(() => rescueConnections.id, {
      onDelete: "set null",
    }),
    gliaTaskId: text("glia_task_id").notNull(),
    title: text("title"),
    repo: text("repo").notNull(),
    branch: text("branch").notNull(),
    baseRev: text("base_rev").notNull(),
    cwd: text("cwd").notNull(),
    sessionId: text("session_id"),
    worktree: text("worktree"),
    sandboxId: text("sandbox_id"),
    uploadTokenHash: text("upload_token_hash").notNull(),
    controlTokenHash: text("control_token_hash").notNull(),
    taskState: text("task_state", { enum: RESCUE_TASK_STATES }).notNull(),
    saveState: text("save_state", { enum: RESCUE_SAVE_STATES }).notNull(),
    execution: text("execution", { enum: RESCUE_EXECUTIONS }).notNull(),
    driver: text("driver", { enum: RESCUE_DRIVERS }).notNull(),
    botId: text("bot_id").references(() => agents.id, { onDelete: "set null" }),
    botConversationId: text("bot_conversation_id").references(
      () => conversations.id,
      { onDelete: "set null" },
    ),
    controlEpoch: integer("control_epoch").notNull().default(0),
    savedAt: text("saved_at"),
    restoredAt: text("restored_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("rescue_tasks_glia_task_id").on(table.gliaTaskId),
    uniqueIndex("rescue_tasks_upload_token_hash").on(table.uploadTokenHash),
    uniqueIndex("rescue_tasks_control_token_hash").on(table.controlTokenHash),
    index("rescue_tasks_created_at").on(table.createdAt),
  ],
);

export const rescueArtifacts = sqliteTable(
  "rescue_artifacts",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => rescueTasks.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("rescue_artifacts_task_name").on(table.taskId, table.name),
    index("rescue_artifacts_sha256").on(table.sha256),
  ],
);
