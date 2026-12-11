import { sql } from "drizzle-orm";
import {
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { agents } from "../bot-store/schema";

export const libraryFiles = sqliteTable(
  "library_files",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    hash: text("hash").notNull(),
    sent: integer("sent", { mode: "boolean" }).notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("library_files_owner_hash")
      .on(table.agentId, table.hash)
      .where(sql`${table.sent} = 0`),
  ],
);
