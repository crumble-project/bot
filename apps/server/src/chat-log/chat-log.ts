import { Database } from "bun:sqlite";
import type { Context } from "@earendil-works/chord/context";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
  ContextEdit,
  ContextView,
  ConversationId,
  Cursor,
  EntryId,
  EntryQuery,
  EntryRecord,
  Page,
  SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import { Predicate } from "effect";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  conversationIdOf,
  entryIdOf,
  submissionIdOf,
} from "../shared/entry-ids";
import type { ChatEntries, ChatWrite, ChatWritten } from "./chat-entries";

export interface ChatLog extends ChatEntries {
  readonly agentId: string;
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE entries (
  id INTEGER PRIMARY KEY,
  request_id TEXT UNIQUE,
  pi_id INTEGER UNIQUE,
  record TEXT NOT NULL CHECK (json_valid(record))
) STRICT;
CREATE INDEX entries_heads ON entries (id) WHERE json_extract(record, '$.head') IS NOT NULL;
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`;

const HEAD_FILTER = "json_extract(record, '$.head') IS NOT NULL";

type Row = { record: string };

export type LogEntry = {
  readonly id: number;
  readonly requestId: string | undefined;
  readonly record: EntryRecord;
};

export type NewEntry = {
  readonly requestId?: string | undefined;
  readonly piId?: number | undefined;
  readonly record: Omit<EntryRecord, "id" | "conversationId">;
  readonly id?: number;
};

// What the Pi migration needs beyond ChatEntries. Kept off the ChatLog interface on purpose.
export type ChatLogStore = {
  meta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  isEmpty(): boolean;
  setConversationId(id: ConversationId): void;
  maxId(): number;
  idOfPi(piId: number): number | undefined;
  hasRequest(requestId: string): boolean;
  append(entry: NewEntry): number;
  unexported(): Array<LogEntry>;
  markExported(id: number, piId: number): void;
  hasUnexported(): boolean;
  scan(visit: (record: EntryRecord) => void): void;
  transaction<T>(run: () => T): T;
};

const stores = new WeakMap<ChatLog, ChatLogStore>();

export function chatLogStore(log: ChatLog): ChatLogStore {
  const store = stores.get(log);

  if (!store) {
    throw new Error("Not a chat log opened by ChatLogFiles");
  }

  return store;
}

const isEntryRecord = (value: unknown): value is EntryRecord =>
  Predicate.hasProperty(value, "id") &&
  Predicate.isNumber(value.id) &&
  Predicate.hasProperty(value, "kind") &&
  Predicate.isString(value.kind);

function parse(row: Row): EntryRecord {
  const record: unknown = JSON.parse(row.record);

  if (!isEntryRecord(record)) {
    throw new Error("The chat log holds an invalid entry");
  }

  return record;
}

class SqliteChatLog implements ChatLog {
  private conversationId: ConversationId;

  constructor(
    readonly agentId: string,
    private readonly db: Database,
  ) {
    this.conversationId = conversationIdOf(
      Number(this.meta("conversation_id") ?? 1),
    );
    stores.set(this, this.store());
  }

  get id() {
    return this.conversationId;
  }

  private meta(key: string) {
    return this.db
      .query<{ value: string }, [string]>(
        "SELECT value FROM meta WHERE key = ?",
      )
      .get(key)?.value;
  }

  private setMeta(key: string, value: string) {
    this.db
      .query(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  private maxId() {
    return (
      this.db
        .query<{ id: number | null }, []>("SELECT max(id) AS id FROM entries")
        .get()?.id ?? 0
    );
  }

  private byRequest(requestId: string) {
    return this.db
      .query<{ id: number }, [string]>(
        "SELECT id FROM entries WHERE request_id = ?",
      )
      .get(requestId)?.id;
  }

  private append(entry: NewEntry) {
    const id = entry.id ?? this.maxId() + 1;
    const record = {
      ...entry.record,
      id,
      conversationId: this.conversationId,
    };
    this.db
      .query(
        "INSERT INTO entries (id, request_id, pi_id, record) VALUES (?, ?, ?, ?)",
      )
      .run(
        id,
        entry.requestId ?? null,
        entry.piId ?? null,
        JSON.stringify(record),
      );

    return id;
  }

  private store(): ChatLogStore {
    return {
      meta: (key) => this.meta(key),
      setMeta: (key, value) => this.setMeta(key, value),
      isEmpty: () => this.maxId() === 0,
      setConversationId: (id) => {
        if (this.maxId() !== 0) {
          throw new Error("The chat log already has entries");
        }
        this.setMeta("conversation_id", String(id));
        this.conversationId = id;
      },
      maxId: () => this.maxId(),
      idOfPi: (piId) =>
        this.db
          .query<{ id: number }, [number]>(
            "SELECT id FROM entries WHERE pi_id = ?",
          )
          .get(piId)?.id,
      hasRequest: (requestId) => this.byRequest(requestId) !== undefined,
      append: (entry) => this.append(entry),
      unexported: () =>
        this.db
          .query<Row & { id: number; request_id: string | null }, []>(
            "SELECT id, request_id, record FROM entries WHERE pi_id IS NULL ORDER BY id",
          )
          .all()
          .map((row) => ({
            id: row.id,
            requestId: row.request_id ?? undefined,
            record: parse(row),
          })),
      markExported: (id, piId) => {
        this.db
          .query("UPDATE entries SET pi_id = ? WHERE id = ?")
          .run(piId, id);
      },
      hasUnexported: () =>
        this.db
          .query<{ found: number }, []>(
            "SELECT EXISTS (SELECT 1 FROM entries WHERE pi_id IS NULL) AS found",
          )
          .get()?.found === 1,
      scan: (visit) => {
        for (const row of this.db
          .query<Row, []>("SELECT record FROM entries ORDER BY id")
          .iterate()) {
          visit(parse(row));
        }
      },
      transaction: (run) => this.db.transaction(run).immediate(),
    };
  }

  async entries(
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<EntryRecord, Cursor>> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error(`Invalid page limit: ${limit}`);
    }
    const after = cursor ? cursorOf(cursor) : undefined;

    if (after && query.order && query.order !== after.order) {
      throw new Error("The cursor continues a scan in another order");
    }
    const order = after?.order ?? query.order ?? "descending";
    let min = query.minEntryId ?? 0;
    let max = query.maxEntryId ?? Number.MAX_SAFE_INTEGER;

    if (after && order === "ascending") {
      min = Math.max(min, after.id + 1);
    }

    if (after && order === "descending") {
      max = Math.min(max, after.id - 1);
    }
    const rows = this.db
      .query<Row, [number, number, number]>(
        `SELECT record FROM entries WHERE id >= ? AND id <= ? ORDER BY id ${order === "ascending" ? "ASC" : "DESC"} LIMIT ?`,
      )
      .all(min, max, limit + 1);
    const items = rows.slice(0, limit).map(parse);
    const last = items.at(-1);

    return rows.length > limit && last
      ? { items, next: { order, id: last.id } }
      : { items };
  }

  async submit(write: ChatWrite, _context: Context): Promise<ChatWritten> {
    const id = this.db
      .transaction(() => {
        const existing = this.byRequest(write.requestId);

        if (existing !== undefined) {
          return existing;
        }
        const { kind, data, model } = write.entry;

        return this.append({
          requestId: write.requestId,
          record: {
            kind,
            ...(data !== undefined && { data }),
            ...(model !== undefined && { model }),
          },
        });
      })
      .immediate();
    const settled: SettledSubmissionRecord = {
      id: submissionIdOf(id),
      conversationId: this.conversationId,
      requestId: write.requestId,
      type: "write",
      status: "done",
      entry: entryIdOf(id),
    };

    return { id: settled.id, wait: async () => settled };
  }

  async context(_context: Context): Promise<ContextView> {
    const marker = this.db
      .query<Row, []>(
        `SELECT record FROM entries WHERE ${HEAD_FILTER} ORDER BY id DESC LIMIT 1`,
      )
      .get();
    const head = marker ? parse(marker) : undefined;
    const range = this.db
      .query<Row, [number]>(
        "SELECT record FROM entries WHERE id >= ? ORDER BY id",
      )
      .all(head?.head ?? 0)
      .map(parse);

    return contextView(head, range);
  }

  close() {
    this.db.close();
  }
}

function cursorOf(cursor: Cursor) {
  const { order, id } = cursor;

  if (
    (order !== "ascending" && order !== "descending") ||
    typeof id !== "number"
  ) {
    throw new Error("Invalid chat log cursor");
  }

  return { order, id } as const;
}

export function contextView(
  head: EntryRecord | undefined,
  range: ReadonlyArray<EntryRecord>,
): ContextView {
  const entries = [
    ...(head ? [head] : []),
    ...range.filter((entry) => entry.head === undefined),
  ];
  const edits = new Map<EntryId, ContextEdit>();

  for (const entry of [...entries].sort((a, b) => a.id - b.id)) {
    for (const edit of entry.edits ?? []) {
      edits.set(edit.target, edit);
    }
  }
  const contributions = entries.map((entry) => {
    const edit = edits.get(entry.id);
    const messages = edit
      ? edit.action === "replace"
        ? edit.messages
        : []
      : (entry.model ?? []);

    return messages.filter(
      (message) =>
        message.role !== "assistant" ||
        (message.stopReason !== "error" && message.stopReason !== "aborted"),
    );
  });

  return {
    head,
    entries,
    contributions,
    messages: orderToolResults(withBaseline(contributions.flat())),
  };
}

function withBaseline(messages: ReadonlyArray<Message>) {
  const baseline = messages.find((message) => message.role === "system");

  return baseline
    ? [baseline, ...messages.filter((message) => message !== baseline)]
    : [...messages];
}

const MISSING_RESULT =
  "Tool result unavailable: history ends before this call completed.";

function orderToolResults(messages: ReadonlyArray<Message>) {
  const ordered: Array<Message> = [];
  let turn:
    | {
        assistant: AssistantMessage;
        results: Map<string, ToolResultMessage>;
        rest: Array<Message>;
      }
    | undefined;

  const close = () => {
    if (!turn) {
      return;
    }
    ordered.push(turn.assistant);

    for (const block of turn.assistant.content) {
      if (block.type === "toolCall") {
        ordered.push(
          turn.results.get(block.id) ?? missingResult(turn.assistant, block),
        );
      }
    }
    ordered.push(...turn.rest);
    turn = undefined;
  };

  for (const message of messages) {
    if (message.role === "assistant") {
      close();
      turn = { assistant: message, results: new Map(), rest: [] };
    } else if (message.role !== "toolResult") {
      (turn?.rest ?? ordered).push(message);
    } else if (turn && !turn.results.has(message.toolCallId)) {
      turn.results.set(message.toolCallId, message);
    }
  }
  close();

  return ordered;
}

function missingResult(
  assistant: AssistantMessage,
  call: { id: string; name: string },
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: MISSING_RESULT }],
    isError: true,
    details: { reason: "missing_result" },
    timestamp: assistant.timestamp,
  };
}

export const chatLogDir = (dataDir: string) =>
  join(dataDir, "agents", "chat-log");

export class ChatLogFiles {
  private readonly opened = new Map<string, Promise<SqliteChatLog>>();
  private closed = false;

  constructor(private readonly dir: string) {}

  private path(agentId: string) {
    return join(this.dir, `${agentId}.sqlite`);
  }

  exists(agentId: string) {
    return Bun.file(this.path(agentId)).exists();
  }

  async open(agentId: string): Promise<ChatLog> {
    if (this.closed) {
      throw new Error("Chat logs are closed");
    }
    const existing = this.opened.get(agentId);

    if (existing) {
      return existing;
    }
    const opening = this.openFile(agentId);
    this.opened.set(agentId, opening);

    try {
      return await opening;
    } catch (error) {
      this.opened.delete(agentId);
      throw error;
    }
  }

  private async openFile(agentId: string) {
    await mkdir(this.dir, { recursive: true });
    const db = new Database(this.path(agentId), { create: true, strict: true });

    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec("PRAGMA busy_timeout = 5000");
      migrate(db);

      return new SqliteChatLog(agentId, db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  async delete(agentId: string) {
    const pending = this.opened.get(agentId);
    this.opened.delete(agentId);

    if (pending) {
      (await pending.catch(() => undefined))?.close();
    }

    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${this.path(agentId)}${suffix}`, { force: true });
    }
  }

  async close() {
    this.closed = true;
    const opened = await Promise.allSettled(this.opened.values());
    this.opened.clear();

    for (const each of opened) {
      if (each.status === "fulfilled") {
        each.value.close();
      }
    }
  }
}

function migrate(db: Database) {
  const version =
    db.query<{ user_version: number }, []>("PRAGMA user_version").get()
      ?.user_version ?? 0;

  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Chat log schema ${version} is newer than this release supports (${SCHEMA_VERSION})`,
    );
  }

  if (version === 0) {
    db.transaction(() => {
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }).immediate();
  }
}
