import { Database } from "bun:sqlite";
import { z } from "zod";
import { ASSISTANT_ENTRY } from "../transcript/entries";
import type { MessageOrigin } from "../transcript/entries";
import {
  isConversational,
  isOwnerInput,
  textOf,
  toolCalls,
} from "../transcript/transcript";
import type {
  TranscriptMessage,
  TranscriptPage,
} from "../transcript/transcript";
import {
  formatEntryId,
  parseEntryId,
  parseMessageIndex,
} from "../shared/entry-ids";
import { clip } from "../shared/limits";

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_READ_LIMIT = 30;
const MAX_READ_LIMIT = 50;
const WINDOW_CHARACTERS = 20_000;
const MAX_QUERY_CHARS = 500;
const MAX_TOOL_TEXT_CHARS = 4000;
const SNIPPET_TOKENS = 32;
const CHAT_STREAM = "chat";

export type HistoryContext = { agentId: string };

export type HistoryChat = { id: string; name: string };

export type HistoryJob = {
  id: string;
  kind: "coding" | "desktop";
  name: string;
};

export type HistorySource = {
  chat(context: HistoryContext): Promise<HistoryChat | null>;
  page(
    context: HistoryContext,
    chat: HistoryChat,
    before?: string,
  ): Promise<TranscriptPage>;
  jobs?(context: HistoryContext): Promise<Array<HistoryJob>>;
  jobPage?(
    context: HistoryContext,
    job: HistoryJob,
    before?: string,
  ): Promise<TranscriptPage>;
};

export type HistorySender = {
  role: string;
  name: string;
  agentId?: string;
  origin?: MessageOrigin;
};

export type HistoryScope = "chat" | "jobs" | "all";

export type HistorySearchArgs = {
  query: string;
  scope?: HistoryScope | undefined;
  includeTools?: boolean | undefined;
  from?: string | number | undefined;
  to?: string | number | undefined;
  sender?: "owner" | "bot" | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
};

export type HistorySearchMatch = {
  stream: string;
  entry: number;
  entryId: string;
  messageId: string;
  sender: HistorySender;
  timestamp: number | null;
  isTool: boolean;
  snippet: string;
};

export type HistorySearchResult = {
  matches: Array<HistorySearchMatch>;
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
};

export type HistoryReadArgs = {
  stream?: string | undefined;
  includeTools?: boolean | undefined;
  around?: number | undefined;
  from?: number | undefined;
  to?: number | undefined;
  limit?: number | undefined;
};

export type HistoryReadMessage = {
  stream: string;
  entry: number;
  entryId: string;
  messageId: string;
  sender: HistorySender;
  timestamp: number | null;
  isTool: boolean;
  text: string;
  truncated: boolean;
};

export type HistoryReadResult = {
  stream: string;
  messages: Array<HistoryReadMessage>;
  firstEntry: number | null;
  lastEntry: number | null;
  hasBefore: boolean;
  hasAfter: boolean;
  omittedToolActivity: boolean;
};

type IndexedMessageRow = {
  stream_id: string;
  entry: number;
  msg_index: number;
  entry_id: string;
  message_id: string;
  sender_json: string;
  timestamp: number | null;
  is_tool: number;
  body: string;
};

type SearchMatchRow = {
  stream_id: string;
  entry: number;
  entry_id: string;
  message_id: string;
  sender_json: string;
  timestamp: number | null;
  is_tool: number;
  snippet: string;
};

type PreparedMessage = {
  entry: number;
  index: number;
  entryId: string;
  messageId: string;
  role: string;
  senderJson: string;
  timestamp: number | null;
  isTool: number;
  body: string;
};

const senderSchema = z.object({
  role: z.string(),
  name: z.string(),
  agentId: z.string().optional(),
  origin: z.custom<MessageOrigin>().optional(),
});

function parseSender(raw: string): HistorySender {
  const parsed = senderSchema.parse(JSON.parse(raw));
  const result: HistorySender = { role: parsed.role, name: parsed.name };

  if (parsed.agentId !== undefined) {
    result.agentId = parsed.agentId;
  }

  if (parsed.origin !== undefined) {
    result.origin = parsed.origin;
  }

  return result;
}

function entryNumber(chatId: string, entryId: string): number {
  const entry = parseEntryId(entryId, chatId);

  if (entry === "foreign" || entry === "malformed") {
    throw new Error("History source returned an invalid entry identifier");
  }

  return entry;
}

function messageIndex(entryId: string, messageId: string): number {
  const index = parseMessageIndex(entryId, messageId);

  if (index === undefined) {
    throw new Error("History source returned an invalid message identifier");
  }

  return index;
}

function toolActivityOf(message: TranscriptMessage): boolean {
  if (message.role === "toolResult") {
    return true;
  }

  return message.kind === ASSISTANT_ENTRY && toolCalls(message).length > 0;
}

function bodyOf(message: TranscriptMessage): string | null {
  if (isOwnerInput(message)) {
    return message.content;
  }

  return isConversational(message) ? textOf(message) : null;
}

function toolBodyOf(message: TranscriptMessage): string | null {
  if (message.role === "toolResult") {
    const label = message.toolName ?? "tool";
    const text = message.content.trim();

    return text
      ? `[tool_result ${label}] ${clip(text, MAX_TOOL_TEXT_CHARS)}`
      : null;
  }

  if (message.kind === ASSISTANT_ENTRY) {
    const calls = toolCalls(message);

    if (calls.length > 0) {
      const parts = calls.map(
        (call) =>
          `[tool_call ${call.name}] ${clip(JSON.stringify(call.arguments), 1000)}`,
      );

      return clip(parts.join("\n"), MAX_TOOL_TEXT_CHARS);
    }
  }

  return null;
}

function timestampOf(message: TranscriptMessage): number | null {
  return message.timestamp !== undefined && Number.isFinite(message.timestamp)
    ? message.timestamp
    : null;
}

function senderOf(
  chat: HistoryChat,
  message: TranscriptMessage,
): HistorySender {
  const origin = message.origin;
  const name =
    origin?.name ||
    (message.role === "user" ? "Owner" : origin?.agentId || chat.name);

  const result: HistorySender = { role: message.role, name };

  if (origin?.agentId) {
    result.agentId = origin.agentId;
  } else if (message.role === "assistant") {
    result.agentId = chat.id;
  }

  if (origin) {
    result.origin = origin;
  }

  return result;
}

function parseTimestampBound(
  value: string | number | undefined,
  label: string,
): number | null {
  if (value === undefined) {
    return null;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid ${label} timestamp`);
    }

    return Math.trunc(value);
  }

  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid ${label} timestamp`);
  }

  return parsed;
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }

  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${label} must be an integer >= ${min}`);
  }

  return Math.min(value, max);
}

function validEntryBound(
  value: number | undefined,
  label: string,
): number | null {
  if (value === undefined) {
    return null;
  }

  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }

  return value;
}

function quoteFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

export function buildFtsQuery(raw: string): string {
  const trimmed = raw.trim();

  if (!trimmed || trimmed.length > MAX_QUERY_CHARS) {
    throw new Error(
      `History query must contain non-whitespace text and at most ${MAX_QUERY_CHARS} characters`,
    );
  }

  const tokens: Array<{ kind: "term" | "or"; value: string }> = [];
  const pattern = /"([^"]+)"|(\S+)/g;

  for (const match of trimmed.matchAll(pattern)) {
    const phrase = match[1];
    const word = match[2];

    if (phrase !== undefined) {
      const cleaned = phrase.trim();

      if (cleaned) {
        tokens.push({ kind: "term", value: quoteFtsTerm(cleaned) });
      }
    } else if (word === "OR") {
      tokens.push({ kind: "or", value: "OR" });
    } else if (word !== undefined) {
      tokens.push({ kind: "term", value: quoteFtsTerm(word) });
    }
  }

  const parts: Array<string> = [];

  for (const [i, token] of tokens.entries()) {
    if (token.kind === "or") {
      const hasPrev = parts.length > 0 && parts.at(-1) !== "OR";
      const hasNext = tokens.slice(i + 1).some((next) => next.kind === "term");

      if (hasPrev && hasNext) {
        parts.push("OR");
      }
    } else {
      parts.push(token.value);
    }
  }

  return parts.length > 0 ? parts.join(" ") : quoteFtsTerm(trimmed);
}

function createIndexDb(): Database {
  const db = new Database(":memory:");

  db.exec(`
    CREATE TABLE messages (
      rowid INTEGER PRIMARY KEY,
      agent_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      entry INTEGER NOT NULL,
      msg_index INTEGER NOT NULL,
      is_tool INTEGER NOT NULL DEFAULT 0,
      entry_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL,
      sender_json TEXT NOT NULL,
      timestamp INTEGER,
      body TEXT NOT NULL,
      UNIQUE(agent_id, stream_id, entry, msg_index, is_tool)
    );
    CREATE INDEX idx_messages_stream_entry ON messages(agent_id, stream_id, is_tool, entry, msg_index);
    CREATE INDEX idx_messages_agent_ts ON messages(agent_id, timestamp);

    CREATE TABLE tool_entries (
      agent_id TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      entry INTEGER NOT NULL,
      PRIMARY KEY(agent_id, stream_id, entry)
    );

    CREATE VIRTUAL TABLE messages_fts USING fts5(
      body,
      content="messages",
      content_rowid="rowid",
      tokenize="porter unicode61"
    );

    CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body);
    END;
  `);

  return db;
}

function applyCharacterBudget(
  rows: Array<IndexedMessageRow>,
): Array<HistoryReadMessage> {
  let remaining = WINDOW_CHARACTERS;
  const result: Array<HistoryReadMessage> = [];

  for (const row of rows) {
    if (remaining <= 0) {
      break;
    }

    const truncated = row.body.length > remaining;
    const text = truncated ? row.body.slice(0, remaining) : row.body;
    remaining -= text.length;

    result.push({
      stream: row.stream_id,
      entry: row.entry,
      entryId: row.entry_id,
      messageId: row.message_id,
      sender: parseSender(row.sender_json),
      timestamp: row.timestamp,
      isTool: row.is_tool === 1,
      text,
      truncated,
    });
  }

  return result;
}

export class HistorySearch {
  private readonly db = createIndexDb();
  private readonly syncedThrough = new Map<string, number>();

  private readonly insertMessage = this.db.query(`
    INSERT OR IGNORE INTO messages
      (agent_id, stream_id, entry, msg_index, is_tool, entry_id, message_id, role, sender_json, timestamp, body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  private readonly insertToolEntry = this.db.query(`
    INSERT OR IGNORE INTO tool_entries (agent_id, stream_id, entry) VALUES (?, ?, ?)
  `);

  constructor(private readonly source: HistorySource) {}

  close(): void {
    this.db.close();
  }

  private async syncStream(
    chat: HistoryChat,
    streamId: string,
    fetchPage: (before?: string) => Promise<TranscriptPage>,
  ): Promise<void> {
    const syncKey = `${chat.id}:${streamId}`;
    const highWater = this.syncedThrough.get(syncKey) ?? 0;
    const messages: Array<PreparedMessage> = [];
    const toolEntries: Array<number> = [];
    let maxSeen = highWater;
    let before: string | undefined;

    for (;;) {
      const page = await fetchPage(before);

      for (const message of page.messages) {
        const entry = entryNumber(chat.id, message.entryId);
        const index = messageIndex(message.entryId, message.id);

        if (entry > maxSeen) {
          maxSeen = entry;
        }

        const senderJson = JSON.stringify(senderOf(chat, message));
        const ts = timestampOf(message);

        if (toolActivityOf(message)) {
          toolEntries.push(entry);
          const toolText = toolBodyOf(message);

          if (toolText) {
            messages.push({
              entry,
              index,
              entryId: message.entryId,
              messageId: message.id,
              role: message.role,
              senderJson,
              timestamp: ts,
              isTool: 1,
              body: toolText,
            });
          }
        }

        const body = bodyOf(message);

        if (body !== null && body.length > 0) {
          messages.push({
            entry,
            index,
            entryId: message.entryId,
            messageId: message.id,
            role: message.role,
            senderJson,
            timestamp: ts,
            isTool: 0,
            body,
          });
        }
      }

      if (!page.hasMore) {
        break;
      }

      if (page.oldestEntryId === null) {
        throw new Error(
          "History source did not provide a complete page cursor",
        );
      }

      const oldest = entryNumber(chat.id, page.oldestEntryId);

      if (before !== undefined && oldest >= entryNumber(chat.id, before)) {
        throw new Error(
          "History source did not provide a complete page cursor",
        );
      }

      if (highWater > 0 && oldest < highWater) {
        break;
      }

      before = formatEntryId(chat.id, oldest);
    }

    if (messages.length > 0 || toolEntries.length > 0) {
      const commit = this.db.transaction(() => {
        for (const row of messages) {
          this.insertMessage.run(
            chat.id,
            streamId,
            row.entry,
            row.index,
            row.isTool,
            row.entryId,
            row.messageId,
            row.role,
            row.senderJson,
            row.timestamp,
            row.body,
          );
        }

        for (const entry of toolEntries) {
          this.insertToolEntry.run(chat.id, streamId, entry);
        }
      });

      commit();
    }

    if (maxSeen > highWater) {
      this.syncedThrough.set(syncKey, maxSeen);
    }
  }

  private async sync(
    context: HistoryContext,
    scope: HistoryScope,
    targetStream?: string,
  ): Promise<HistoryChat> {
    const chat = await this.source.chat(context);

    if (!chat || chat.id !== context.agentId) {
      throw new Error("History chat is unavailable or access is denied");
    }

    if (
      targetStream === CHAT_STREAM ||
      (targetStream === undefined && scope !== "jobs")
    ) {
      await this.syncStream(chat, CHAT_STREAM, (before) =>
        this.source.page(context, chat, before),
      );
    }

    if (
      this.source.jobs &&
      this.source.jobPage &&
      ((targetStream !== undefined && targetStream !== CHAT_STREAM) ||
        (targetStream === undefined && scope !== "chat"))
    ) {
      const allJobs = await this.source.jobs(context);
      const jobs =
        targetStream !== undefined
          ? allJobs.filter((job) => job.id === targetStream)
          : allJobs;

      if (targetStream !== undefined && jobs.length === 0) {
        throw new Error(`History stream "${targetStream}" not found`);
      }

      const fetchJob = this.source.jobPage.bind(this.source);

      for (const job of jobs) {
        await this.syncStream(chat, job.id, (before) =>
          fetchJob(context, job, before),
        );
      }
    } else if (targetStream !== undefined && targetStream !== CHAT_STREAM) {
      throw new Error(`History stream "${targetStream}" not found`);
    }

    return chat;
  }

  async search(
    context: HistoryContext,
    args: HistorySearchArgs,
  ): Promise<HistorySearchResult> {
    const ftsQuery = buildFtsQuery(args.query);
    const scope: HistoryScope = args.scope ?? "chat";

    if (scope !== "chat" && scope !== "jobs" && scope !== "all") {
      throw new Error("scope must be 'chat', 'jobs', or 'all'");
    }

    const includeTools = args.includeTools ?? scope === "jobs";
    const fromTs = parseTimestampBound(args.from, "from");
    const toTs = parseTimestampBound(args.to, "to");
    const limit = clampInt(
      args.limit,
      DEFAULT_SEARCH_LIMIT,
      1,
      MAX_SEARCH_LIMIT,
      "limit",
    );
    const offset = clampInt(
      args.offset,
      0,
      0,
      Number.MAX_SAFE_INTEGER,
      "offset",
    );

    if (
      args.sender !== undefined &&
      args.sender !== "owner" &&
      args.sender !== "bot"
    ) {
      throw new Error("sender must be 'owner' or 'bot'");
    }

    const chat = await this.sync(context, scope);

    const clauses = ["messages_fts MATCH ?", "m.agent_id = ?"];
    const params: Array<string | number> = [ftsQuery, chat.id];

    if (scope === "chat") {
      clauses.push("m.stream_id = ?");
      params.push(CHAT_STREAM);
    } else if (scope === "jobs") {
      clauses.push("m.stream_id != ?");
      params.push(CHAT_STREAM);
    }

    if (!includeTools) {
      clauses.push("m.is_tool = 0");
    }

    if (fromTs !== null) {
      clauses.push("m.timestamp IS NOT NULL AND m.timestamp >= ?");
      params.push(fromTs);
    }

    if (toTs !== null) {
      clauses.push("m.timestamp IS NOT NULL AND m.timestamp <= ?");
      params.push(toTs);
    }

    if (args.sender === "owner") {
      clauses.push("m.role = 'user'");
    } else if (args.sender === "bot") {
      clauses.push("m.role = 'assistant'");
    }

    const where = clauses.join(" AND ");

    try {
      const countRow = this.db
        .query<{ total: number }, Array<string | number>>(
          `SELECT COUNT(*) AS total
           FROM messages_fts
           JOIN messages m ON m.rowid = messages_fts.rowid
           WHERE ${where}`,
        )
        .get(...params);

      const total = countRow?.total ?? 0;

      const rows =
        total > 0
          ? this.db
              .query<SearchMatchRow, Array<string | number>>(
                `SELECT
               m.stream_id,
               m.entry,
               m.entry_id,
               m.message_id,
               m.sender_json,
               m.timestamp,
               m.is_tool,
               snippet(messages_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet
             FROM messages_fts
             JOIN messages m ON m.rowid = messages_fts.rowid
             WHERE ${where}
             ORDER BY bm25(messages_fts), m.entry DESC, m.msg_index DESC
             LIMIT ? OFFSET ?`,
              )
              .all(...params, limit, offset)
          : [];

      const nextOffset =
        offset + rows.length < total ? offset + rows.length : null;

      return {
        matches: rows.map((row) => ({
          stream: row.stream_id,
          entry: row.entry,
          entryId: row.entry_id,
          messageId: row.message_id,
          sender: parseSender(row.sender_json),
          timestamp: row.timestamp,
          isTool: row.is_tool === 1,
          snippet: row.snippet,
        })),
        total,
        hasMore: nextOffset !== null,
        nextOffset,
      };
    } catch {
      return { matches: [], total: 0, hasMore: false, nextOffset: null };
    }
  }

  async read(
    context: HistoryContext,
    args: HistoryReadArgs = {},
  ): Promise<HistoryReadResult> {
    const stream = args.stream ?? CHAT_STREAM;
    const includeTools = args.includeTools ?? false;
    const around = validEntryBound(args.around, "around");
    const from = validEntryBound(args.from, "from");
    const to = validEntryBound(args.to, "to");
    const limit = clampInt(
      args.limit,
      DEFAULT_READ_LIMIT,
      1,
      MAX_READ_LIMIT,
      "limit",
    );

    if (around !== null && (from !== null || to !== null)) {
      throw new Error("Provide either around or from/to, not both");
    }

    if (from !== null && to !== null && from > to) {
      throw new Error("from must be less than or equal to to");
    }

    const chat = await this.sync(
      context,
      stream === CHAT_STREAM ? "chat" : "jobs",
      stream,
    );

    const toolFilter = includeTools ? "" : " AND is_tool = 0";
    let rows: Array<IndexedMessageRow>;

    if (around !== null) {
      const beforeLimit = Math.floor(limit / 2);

      const older = this.db
        .query<IndexedMessageRow, [string, string, number, number]>(
          `SELECT stream_id, entry, msg_index, entry_id, message_id, sender_json, timestamp, is_tool, body
           FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter} AND entry < ?
           ORDER BY entry DESC, msg_index DESC, is_tool DESC
           LIMIT ?`,
        )
        .all(chat.id, stream, around, beforeLimit)
        .reverse();

      const afterLimit = limit - older.length;

      const newer = this.db
        .query<IndexedMessageRow, [string, string, number, number]>(
          `SELECT stream_id, entry, msg_index, entry_id, message_id, sender_json, timestamp, is_tool, body
           FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter} AND entry >= ?
           ORDER BY entry ASC, msg_index ASC, is_tool ASC
           LIMIT ?`,
        )
        .all(chat.id, stream, around, afterLimit);

      rows = [...older, ...newer];
    } else if (from !== null && to !== null) {
      rows = this.db
        .query<IndexedMessageRow, [string, string, number, number, number]>(
          `SELECT stream_id, entry, msg_index, entry_id, message_id, sender_json, timestamp, is_tool, body
           FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter} AND entry >= ? AND entry <= ?
           ORDER BY entry ASC, msg_index ASC, is_tool ASC
           LIMIT ?`,
        )
        .all(chat.id, stream, from, to, limit);
    } else if (from !== null) {
      rows = this.db
        .query<IndexedMessageRow, [string, string, number, number]>(
          `SELECT stream_id, entry, msg_index, entry_id, message_id, sender_json, timestamp, is_tool, body
           FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter} AND entry >= ?
           ORDER BY entry ASC, msg_index ASC, is_tool ASC
           LIMIT ?`,
        )
        .all(chat.id, stream, from, limit);
    } else if (to !== null) {
      rows = this.db
        .query<IndexedMessageRow, [string, string, number, number]>(
          `SELECT stream_id, entry, msg_index, entry_id, message_id, sender_json, timestamp, is_tool, body
           FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter} AND entry <= ?
           ORDER BY entry DESC, msg_index DESC, is_tool DESC
           LIMIT ?`,
        )
        .all(chat.id, stream, to, limit)
        .reverse();
    } else {
      rows = this.db
        .query<IndexedMessageRow, [string, string, number]>(
          `SELECT stream_id, entry, msg_index, entry_id, message_id, sender_json, timestamp, is_tool, body
           FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter}
           ORDER BY entry DESC, msg_index DESC, is_tool DESC
           LIMIT ?`,
        )
        .all(chat.id, stream, limit)
        .reverse();
    }

    const messages = applyCharacterBudget(rows);
    const first = rows[0];
    const last = rows[messages.length - 1];

    if (!first || !last) {
      const hasAnyTool =
        !includeTools &&
        this.db
          .query<{ found: number }, [string, string]>(
            `SELECT 1 AS found FROM tool_entries WHERE agent_id = ? AND stream_id = ? LIMIT 1`,
          )
          .get(chat.id, stream) !== null;

      return {
        stream,
        messages: [],
        firstEntry: null,
        lastEntry: null,
        hasBefore: false,
        hasAfter: false,
        omittedToolActivity: hasAnyTool,
      };
    }

    const hasBefore =
      this.db
        .query<{ found: number }, [string, string, number, number, number]>(
          `SELECT 1 AS found FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter}
             AND (entry < ? OR (entry = ? AND msg_index < ?))
           LIMIT 1`,
        )
        .get(chat.id, stream, first.entry, first.entry, first.msg_index) !==
      null;

    const hasAfter =
      this.db
        .query<{ found: number }, [string, string, number, number, number]>(
          `SELECT 1 AS found FROM messages
           WHERE agent_id = ? AND stream_id = ?${toolFilter}
             AND (entry > ? OR (entry = ? AND msg_index > ?))
           LIMIT 1`,
        )
        .get(chat.id, stream, last.entry, last.entry, last.msg_index) !== null;

    const toolStart = hasBefore ? first.entry : 0;
    const toolEnd = hasAfter ? last.entry : Number.MAX_SAFE_INTEGER;

    const omittedToolActivity =
      !includeTools &&
      this.db
        .query<{ found: number }, [string, string, number, number]>(
          `SELECT 1 AS found FROM tool_entries
           WHERE agent_id = ? AND stream_id = ? AND entry >= ? AND entry <= ?
           LIMIT 1`,
        )
        .get(chat.id, stream, toolStart, toolEnd) !== null;

    return {
      stream,
      messages,
      firstEntry: first.entry,
      lastEntry: last.entry,
      hasBefore,
      hasAfter,
      omittedToolActivity,
    };
  }
}
