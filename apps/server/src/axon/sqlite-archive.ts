import { Database } from "bun:sqlite";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

export type ArchivedConversation = {
  id: number;
  ownerConversationId: number | null;
  ownerTaskId: number | null;
  parentConversationId: number | null;
  parentAtEntryId: number | null;
  entryCount: number;
  firstEntryId: number | null;
  lastEntryId: number | null;
};

export type ArchivedEntry = {
  id: number;
  conversationId: number;
  commitSeq: number;
  head: number | null;
  kind: string;
  model?: unknown;
  data?: unknown;
  edits?: unknown;
  byTaskId?: number | undefined;
};

export type ReadArchivedEntriesOptions = {
  order?: "ascending" | "descending" | undefined;
  limit?: number | undefined;
  afterEntryId?: number | undefined;
  beforeEntryId?: number | undefined;
  minEntryId?: number | undefined;
  maxEntryId?: number | undefined;
  includeForkAncestors?: boolean | undefined;
};

export type ArchivedEntriesPage = {
  entries: Array<ArchivedEntry>;
  hasMore: boolean;
};

const conversationRecordSchema = z
  .object({
    id: z.number().int(),
    parent: z
      .object({
        conversationId: z.number().int(),
        at: z.number().int(),
      })
      .optional(),
  })
  .passthrough();

const entryRecordSchema = z
  .object({
    id: z.number().int(),
    conversationId: z.number().int(),
    kind: z.string(),
    model: z.unknown().optional(),
    data: z.unknown().optional(),
    head: z.number().int().optional(),
    edits: z.unknown().optional(),
    byTaskId: z.number().int().optional(),
  })
  .passthrough();

const conversationRowSchema = z.object({
  id: z.number(),
  owner_conversation_id: z.number().nullable(),
  owner_task_id: z.number().nullable(),
  record: z.string(),
  entry_count: z.number(),
  first_entry_id: z.number().nullable(),
  last_entry_id: z.number().nullable(),
});

const singleConversationRowSchema = z.object({
  id: z.number(),
  record: z.string(),
});

const entryRowSchema = z.object({
  id: z.number(),
  conversation_id: z.number(),
  head: z.number().nullable(),
  commit_seq: z.number(),
  record: z.string(),
});

type EntryRow = z.infer<typeof entryRowSchema>;

function isWalHeader(dbPath: string): boolean {
  const fd = openSync(dbPath, "r");
  try {
    const header = Buffer.alloc(20);
    const bytesRead = readSync(fd, header, 0, 20, 0);
    if (bytesRead < 20) {
      return false;
    }
    return header[18] === 2 || header[19] === 2;
  } finally {
    closeSync(fd);
  }
}

function hasNonEmptyFile(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  return statSync(filePath).size > 0;
}

function withReadonlyDatabase<T>(dbPath: string, run: (db: Database) => T): T {
  if (!existsSync(dbPath)) {
    throw new Error(`Archive database not found: ${dbPath}`);
  }

  const walPath = `${dbPath}-wal`;
  if (isWalHeader(dbPath)) {
    if (hasNonEmptyFile(walPath)) {
      const tempDir = mkdtempSync(path.join(tmpdir(), "crumble-sqlite-ro-"));
      try {
        const tempDbPath = path.join(tempDir, path.basename(dbPath));
        copyFileSync(dbPath, tempDbPath);
        copyFileSync(walPath, `${tempDbPath}-wal`);
        const tempDb = new Database(tempDbPath);
        try {
          tempDb.exec("PRAGMA query_only = ON");
          return run(tempDb);
        } finally {
          tempDb.close(false);
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }

    const immutableUrl = new URL(pathToFileURL(path.resolve(dbPath)).href);
    immutableUrl.searchParams.set("immutable", "1");
    const db = new Database(immutableUrl.href, { readonly: true });
    try {
      return run(db);
    } finally {
      db.close(false);
    }
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    return run(db);
  } finally {
    db.close(false);
  }
}

function parseEntryRow(row: EntryRow): ArchivedEntry {
  const parsed = entryRecordSchema.parse(JSON.parse(row.record));
  const entry: ArchivedEntry = {
    id: row.id,
    conversationId: row.conversation_id,
    commitSeq: row.commit_seq,
    head: parsed.head ?? row.head ?? null,
    kind: parsed.kind,
  };
  if (parsed.model !== undefined) {
    entry.model = parsed.model;
  }
  if (parsed.data !== undefined) {
    entry.data = parsed.data;
  }
  if (parsed.edits !== undefined) {
    entry.edits = parsed.edits;
  }
  if (parsed.byTaskId !== undefined) {
    entry.byTaskId = parsed.byTaskId;
  }
  return entry;
}

export function listConversations(dbPath: string): Array<ArchivedConversation> {
  return withReadonlyDatabase(dbPath, (db) => {
    const rows = z.array(conversationRowSchema).parse(
      db
        .query(
          `SELECT
              c.id AS id,
              c.owner_conversation_id AS owner_conversation_id,
              c.owner_task_id AS owner_task_id,
              c.record AS record,
              COUNT(e.id) AS entry_count,
              MIN(e.id) AS first_entry_id,
              MAX(e.id) AS last_entry_id
            FROM conversations c
            LEFT JOIN entries e ON e.conversation_id = c.id
            GROUP BY c.id
            ORDER BY c.id ASC`,
        )
        .all(),
    );

    return rows.map((row) => {
      const parsed = conversationRecordSchema.parse(JSON.parse(row.record));
      return {
        id: row.id,
        ownerConversationId: row.owner_conversation_id,
        ownerTaskId: row.owner_task_id,
        parentConversationId: parsed.parent?.conversationId ?? null,
        parentAtEntryId: parsed.parent?.at ?? null,
        entryCount: Number(row.entry_count),
        firstEntryId: row.first_entry_id,
        lastEntryId: row.last_entry_id,
      };
    });
  });
}

type Segment = {
  conversationId: number;
  upper: number | undefined;
};

function resolveSegments(
  db: Database,
  conversationId: number,
  includeForkAncestors: boolean,
  maxEntryId: number | undefined,
): Array<Segment> {
  const selectConversation = db.query(
    "SELECT id, record FROM conversations WHERE id = ?",
  );
  const visited = new Set<number>();
  const segments: Array<Segment> = [];
  let currentId: number | undefined = conversationId;
  let upper = maxEntryId;

  while (currentId !== undefined) {
    if (visited.has(currentId)) {
      throw new Error(`Cycle detected in archived conversation ${currentId}`);
    }
    visited.add(currentId);

    const row = singleConversationRowSchema
      .nullable()
      .parse(selectConversation.get(currentId));
    if (!row) {
      throw new Error(`Conversation not found in archive: ${currentId}`);
    }

    const parsed = conversationRecordSchema.parse(JSON.parse(row.record));
    segments.push({ conversationId: row.id, upper });

    if (!includeForkAncestors || !parsed.parent) {
      break;
    }

    upper =
      upper === undefined
        ? parsed.parent.at
        : Math.min(upper, parsed.parent.at);
    currentId = parsed.parent.conversationId;
  }

  return segments;
}

export function readEntries(
  dbPath: string,
  conversationId: number,
  opts: ReadArchivedEntriesOptions = {},
): ArchivedEntriesPage {
  if (!Number.isSafeInteger(conversationId) || conversationId < 0) {
    throw new Error(`Invalid conversation ID: ${conversationId}`);
  }

  const order = opts.order ?? "ascending";
  const limit = opts.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`Invalid entry limit: ${limit}`);
  }

  const includeForkAncestors = opts.includeForkAncestors ?? true;

  let lowerBound = opts.minEntryId;
  if (opts.afterEntryId !== undefined) {
    lowerBound =
      lowerBound === undefined
        ? opts.afterEntryId + 1
        : Math.max(lowerBound, opts.afterEntryId + 1);
  }

  let upperBound = opts.maxEntryId;
  if (opts.beforeEntryId !== undefined) {
    upperBound =
      upperBound === undefined
        ? opts.beforeEntryId - 1
        : Math.min(upperBound, opts.beforeEntryId - 1);
  }

  return withReadonlyDatabase(dbPath, (db) => {
    const segments = resolveSegments(
      db,
      conversationId,
      includeForkAncestors,
      upperBound,
    );

    const orderedSegments =
      order === "ascending" ? [...segments].reverse() : segments;

    const collected: Array<ArchivedEntry> = [];

    for (const segment of orderedSegments) {
      if (
        lowerBound !== undefined &&
        segment.upper !== undefined &&
        segment.upper < lowerBound
      ) {
        continue;
      }

      const clauses = ["conversation_id = ?"];
      const params: Array<number> = [segment.conversationId];

      if (lowerBound !== undefined) {
        clauses.push("id >= ?");
        params.push(lowerBound);
      }

      if (segment.upper !== undefined) {
        clauses.push("id <= ?");
        params.push(segment.upper);
      }

      const remaining = limit + 1 - collected.length;
      params.push(remaining);

      const direction = order === "ascending" ? "ASC" : "DESC";
      const rows = z.array(entryRowSchema).parse(
        db
          .query(
            `SELECT id, conversation_id, head, commit_seq, record
               FROM entries
               WHERE ${clauses.join(" AND ")}
               ORDER BY id ${direction}
               LIMIT ?`,
          )
          .all(...params),
      );

      for (const row of rows) {
        collected.push(parseEntryRow(row));
      }

      if (collected.length > limit) {
        break;
      }
    }

    const hasMore = collected.length > limit;
    return {
      entries: hasMore ? collected.slice(0, limit) : collected,
      hasMore,
    };
  });
}
