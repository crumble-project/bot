import { sql } from "drizzle-orm";
import { check, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { PasswordManagerId } from "../contract/secrets";

export const passwordManagers = sqliteTable(
  "password_managers",
  {
    id: text("id").$type<PasswordManagerId>().primaryKey(),
    token: text("token").notNull(),
    connectedAt: text("connected_at").notNull(),
  },
  (table) => [
    check(
      "password_managers_id",
      sql`${table.id} IN ('1password', 'bitwarden')`,
    ),
  ],
);

export const secrets = sqliteTable(
  "credentials",
  {
    key: text("key").primaryKey(),
    value: text("value"),
    passwordManager: text("password_manager")
      .$type<PasswordManagerId>()
      .references(() => passwordManagers.id, { onDelete: "restrict" }),
    reference: text("reference"),
  },
  (table) => [
    check(
      "credentials_source",
      sql`(${table.value} IS NOT NULL AND ${table.passwordManager} IS NULL AND ${table.reference} IS NULL) OR (${table.value} IS NULL AND ${table.passwordManager} IS NOT NULL AND ${table.reference} IS NOT NULL)`,
    ),
  ],
);
