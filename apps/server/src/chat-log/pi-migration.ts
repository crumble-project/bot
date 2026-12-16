import { Database } from "bun:sqlite";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AXON_REPLY_ENTRY, MESSAGE_ENTRY } from "../transcript/entries";
import { chatLogStore } from "./chat-log";
import type { ChatLog, ChatLogStore, NewEntry } from "./chat-log";

const IMPORTED = "legacy_chat_imported";
const PI_THROUGH = "pi_through";
const EXPORT_PREFIX = "crumble-export:";
const ROOT = 1;
const SCHEMA_VERSIONS = new Set([1, 2]);
const SNAPSHOT_FILES = ["", "-wal", "-journal"];

const INTERRUPTED =
  "[This turn was interrupted when the chat moved to another engine, so its outcome is unknown. Tools may have run. Inspect the current state before repeating any action.]";

const json = z.json();
type Json = z.infer<typeof json>;
const jsonObject = z.record(z.string(), json);
type JsonObject = z.infer<typeof jsonObject>;

const legacyEntry = z
  .object({
    id: z.number(),
    conversationId: z.literal(ROOT),
    kind: z.string(),
    head: z.number().optional(),
    edits: z.array(z.object({ target: z.number() }).catchall(json)).optional(),
  })
  .catchall(json);
type LegacyEntry = z.infer<typeof legacyEntry>;

const legacyConversation = z.object({}).catchall(json);

const exportSubmission = z.object({
  type: z.literal("write"),
  status: z.literal("done"),
  requestId: z.string().startsWith(EXPORT_PREFIX),
  entry: z.number(),
});

const submissionInFlight = z.object({
  id: z.number(),
  type: z.enum(["input", "write"]),
  status: z.enum(["queued", "placed"]),
  requestId: z.string().optional(),
});
type SubmissionInFlight = z.infer<typeof submissionInFlight>;

const inbox = z.object({
  items: z.array(
    z.object({
      id: z.number(),
      mode: z.string(),
      content: json.optional(),
      entry: jsonObject.optional(),
    }),
  ),
});
type InboxItem = z.infer<typeof inbox>["items"][number];

const delta = z.array(z.array(json).min(1));

const parsed = <T>(schema: z.ZodType<T>, text: string, what: string) => {
  const result = schema.safeParse(JSON.parse(text));

  if (!result.success) {
    throw new Error(`The legacy chat holds an invalid ${what}`);
  }

  return result.data;
};

export async function importLegacyChat(
  log: ChatLog,
  path: string,
): Promise<void> {
  const store = chatLogStore(log);

  if (store.meta(IMPORTED) !== undefined || !(await Bun.file(path).exists())) {
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "crumble-legacy-chat-"));

  try {
    const legacy = await snapshot(path, join(dir, "legacy.sqlite"));

    try {
      importSnapshot(log, store, legacy);
    } finally {
      legacy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function fileState(file: string) {
  const info = await stat(file).catch(() => undefined);

  return info ? `${info.size}:${info.mtimeMs}:${info.ino}` : undefined;
}

async function snapshot(path: string, copy: string) {
  const states = () =>
    Promise.all(SNAPSHOT_FILES.map((suffix) => fileState(`${path}${suffix}`)));
  const before = await states();

  for (const [index, suffix] of SNAPSHOT_FILES.entries()) {
    if (before[index] !== undefined) {
      await copyFile(`${path}${suffix}`, `${copy}${suffix}`);
    }
  }
  const after = await states();

  if (after.some((state, index) => state !== before[index])) {
    throw new Error(
      `The legacy chat ${path} changed while it was copied; stop whatever writes it and retry`,
    );
  }
  const db = new Database(copy, { strict: true });

  try {
    const version = db
      .query<{ version: number }, []>(
        "SELECT version FROM durable_schema WHERE singleton = 1",
      )
      .get()?.version;

    if (version === undefined || !SCHEMA_VERSIONS.has(version)) {
      throw new Error(
        `The legacy chat ${path} has an unsupported Pi Durable schema (${version ?? "none"})`,
      );
    }

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function importSnapshot(log: ChatLog, store: ChatLogStore, legacy: Database) {
  const root = legacy
    .query<{ record: string }, [number]>(
      "SELECT record FROM conversations WHERE id = ?",
    )
    .get(ROOT);

  // Without the root conversation the chat can't be told apart from a fork,
  // so a legacy file that holds anything else is refused, not marked done.
  if (!root && !isEmpty(legacy)) {
    throw new Error(
      "The legacy chat has conversations or entries but no root conversation",
    );
  }

  if (
    root &&
    parsed(legacyConversation, root.record, "conversation")["parent"] !==
      undefined
  ) {
    throw new Error("The legacy root conversation is a fork");
  }
  const exported = exportedEntries(legacy);
  const linked = new Set(exported.values());
  const inFlight = root ? submissionsInFlight(legacy) : [];
  const drafts = new Map(inboxItems(legacy).map((item) => [item.id, item]));

  store.transaction(() => {
    if (store.meta(IMPORTED) !== undefined) {
      return;
    }
    const through = Number(store.meta(PI_THROUGH) ?? 0);
    const ids = new Map<number, number>();
    const lookup = (piId: number) =>
      ids.get(piId) ?? store.idOfPi(piId) ?? exported.get(piId);
    let imported = 0;

    for (const row of root
      ? legacy
          .query<{ record: string }, [number, number]>(
            "SELECT record FROM entries WHERE conversation_id = ? AND id > ? ORDER BY id",
          )
          .iterate(ROOT, through)
      : []) {
      const entry = parsed(legacyEntry, row.record, "entry");
      const known = lookup(entry.id);

      if (known !== undefined) {
        ids.set(entry.id, known);
        continue;
      }
      const max = store.maxId();
      const id = entry.id > max ? entry.id : max + 1;
      ids.set(entry.id, id);
      const record = recordOf(entry, lookup, log.agentId);
      refuseHiding(store, record, linked);
      const requestId =
        record.kind === MESSAGE_ENTRY ? requestIdOf(record.data) : undefined;
      store.append({
        id,
        piId: entry.id,
        ...(requestId !== undefined &&
          !store.hasRequest(requestId) && { requestId }),
        record,
      });
      imported++;
    }

    for (const submission of inFlight) {
      imported += importInFlight(store, submission, drafts.get(submission.id));
    }
    store.setMeta(
      IMPORTED,
      JSON.stringify({ at: new Date().toISOString(), imported }),
    );
  });
}

// A Pi compaction starts the context at its head, so every chat entry before
// that head drops out of it. One the chat log holds and Pi never saw, written
// on Axon before this legacy file showed up, would be lost from the model
// context without having been summarized. Which came first is unknown, so the
// import is refused rather than guessed.
function refuseHiding(
  store: ChatLogStore,
  record: NewEntry["record"],
  linked: ReadonlySet<number>,
) {
  if (record.head === undefined) {
    return;
  }
  const hidden = store
    .unlinkedBelow(record.head)
    .filter((id) => !linked.has(id));

  if (hidden.length) {
    throw new Error(
      `The legacy chat compacts history that the chat log continued without Pi: importing it would hide ${hidden.length} chat entries (from ${hidden[0]}) from the model. Move the legacy file away to keep the chat log as it is.`,
    );
  }
}

function recordOf(
  entry: LegacyEntry,
  lookup: (piId: number) => number | undefined,
  agentId: string,
) {
  const localId = (piId: number) => {
    const id = lookup(piId);

    if (id === undefined) {
      throw new Error(
        `Legacy entry ${entry.id} refers to entry ${piId}, which the chat log does not have`,
      );
    }

    return id;
  };
  const {
    id: _id,
    conversationId: _conversation,
    head,
    edits,
    ...rest
  } = entry;
  const data = objectOrUndefined(rest["data"]);
  const replyTo = data?.["replyTo"];
  const prefix = `${agentId}:`;
  const replied =
    typeof replyTo === "string" && replyTo.startsWith(prefix)
      ? Number(replyTo.slice(prefix.length))
      : Number.NaN;

  return entryRecord({
    ...rest,
    ...(head !== undefined && { head: localId(head) }),
    ...(edits && {
      edits: edits.map((edit) => ({ ...edit, target: localId(edit.target) })),
    }),
    ...(data &&
      Number.isSafeInteger(replied) && {
        data: { ...data, replyTo: `${prefix}${lookup(replied) ?? replied}` },
      }),
  });
}

function importInFlight(
  store: ChatLogStore,
  submission: SubmissionInFlight,
  draft: InboxItem | undefined,
) {
  const requestId = submission.requestId ?? `pi-submission:${submission.id}`;

  if (submission.type === "write") {
    const entry = draft?.mode === "write" ? draft.entry : undefined;

    if (
      !entry ||
      entry["head"] !== undefined ||
      entry["edits"] !== undefined ||
      requestId.startsWith(EXPORT_PREFIX) ||
      store.hasRequest(requestId)
    ) {
      return 0;
    }
    const { kind, data, model } = entry;
    store.append({
      requestId,
      record: entryRecord({
        ...(kind !== undefined && { kind }),
        ...(data !== undefined && { data }),
        ...(Array.isArray(model) && { model }),
      }),
    });

    return 1;
  }
  let count = 0;

  if (
    submission.status === "queued" &&
    draft &&
    draft.mode !== "write" &&
    !store.hasRequest(requestId)
  ) {
    const kind = draft.entry?.["kind"];
    store.append({
      requestId,
      record: entryRecord({
        kind: typeof kind === "string" ? kind : MESSAGE_ENTRY,
        data: { requestId, ...objectOrUndefined(draft.entry?.["data"]) },
        model: [
          { role: "user", content: draft.content ?? "", timestamp: Date.now() },
        ],
      }),
    });
    count++;
  }
  const reply = `axon-reply:${requestId}`;

  if (!store.hasRequest(reply)) {
    store.append({ requestId: reply, record: interruptedReply(requestId) });
    count++;
  }

  return count;
}

function interruptedReply(requestId: string) {
  const timestamp = Date.now();

  return entryRecord({
    kind: AXON_REPLY_ENTRY,
    data: {
      text: "",
      requestId,
      outcome: "failed",
      tools: [],
      axonEntryIds: [],
      timestamp,
      error: "unknown",
    },
    model: [
      {
        role: "assistant",
        content: [{ type: "text", text: INTERRUPTED }],
        api: "crumble",
        provider: "crumble",
        model: "chat-log",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp,
      },
    ],
  });
}

function isEmpty(legacy: Database) {
  return (
    legacy
      .query<{ found: number }, []>(
        "SELECT EXISTS (SELECT 1 FROM conversations) OR EXISTS (SELECT 1 FROM entries) OR EXISTS (SELECT 1 FROM submissions) AS found",
      )
      .get()?.found === 0
  );
}

function exportedEntries(legacy: Database) {
  const linked = new Map<number, number>();

  for (const { record } of legacy
    .query<{ record: string }, [number]>(
      "SELECT record FROM submissions WHERE conversation_id = ? AND status = 'done' AND request_id LIKE '\"crumble-export:%'",
    )
    .all(ROOT)) {
    const submission = exportSubmission.safeParse(JSON.parse(record));
    const id = submission.success
      ? Number(submission.data.requestId.slice(EXPORT_PREFIX.length))
      : Number.NaN;

    if (submission.success && Number.isSafeInteger(id)) {
      linked.set(submission.data.entry, id);
    }
  }

  return linked;
}

function submissionsInFlight(legacy: Database) {
  return legacy
    .query<{ record: string }, [number]>(
      "SELECT record FROM submissions WHERE conversation_id = ? AND status IN ('queued', 'placed') ORDER BY id",
    )
    .all(ROOT)
    .map(({ record }) => parsed(submissionInFlight, record, "submission"));
}

function inboxItems(legacy: Database) {
  const document = legacy
    .query<{ id: number }, [string, number]>(
      "SELECT id FROM documents WHERE kind = ? AND scope_kind = 'conversation' AND owner_id = ? AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .get(JSON.stringify("pi.inbox"), ROOT);

  if (!document) {
    return [];
  }
  const revisions = legacy
    .query<
      { seq: number; kind: string; version: number; content: string },
      [number]
    >(
      "SELECT seq, kind, version, content FROM document_revisions WHERE document_id = ? ORDER BY seq",
    )
    .all(document.id);
  const baseAt = revisions.findLastIndex(({ kind }) => kind === "base");
  const base = revisions[baseAt];

  if (!base) {
    throw new Error("The legacy chat inbox has no base revision");
  }
  let value = parsed(json, base.content, "inbox");

  for (const revision of revisions.slice(baseAt + 1)) {
    if (revision.version !== base.version) {
      throw new Error("The legacy chat inbox changes version without a base");
    }
    value = applyDelta(value, parsed(delta, revision.content, "inbox change"));
  }
  const items = inbox.safeParse(value);

  if (!items.success) {
    throw new Error("The legacy chat holds an invalid inbox");
  }

  return items.data.items;
}

function applyDelta(target: Json, ops: Array<Array<Json>>) {
  let root = target;

  for (const [code, path = null, ...args] of ops) {
    if (code === "r") {
      root = path;
      continue;
    }

    if (!Array.isArray(path)) {
      throw new Error("The legacy chat holds an invalid inbox change");
    }

    if (code === "p" || code === "m") {
      const list = walk(root, path);

      if (!Array.isArray(list)) {
        throw new Error("The legacy chat holds an invalid inbox change");
      }
      const [first = null, second = null, third = null] = args;

      if (code === "p") {
        list.splice(
          Number(first),
          Number(second),
          ...(Array.isArray(third) ? third : []),
        );
        continue;
      }
      const previous = [...list];

      if (!Array.isArray(first) || first.length !== list.length) {
        throw new Error("The legacy chat holds an invalid inbox change");
      }
      first.forEach((from, index) => {
        list[index] = previous[Number(from)] ?? null;
      });
      continue;
    }
    setAt(walk(root, path.slice(0, -1)), path.at(-1), code, args[0] ?? null);
  }

  return root;
}

function setAt(
  parent: Json,
  key: Json | undefined,
  code: Json | undefined,
  arg: Json,
) {
  if (Array.isArray(parent) && typeof key === "number") {
    if (code === "d") {
      parent.splice(key, 1);
    } else {
      parent[key] = changed(parent[key] ?? null, code, arg);
    }

    return;
  }
  const fields = objectOrUndefined(parent);

  if (!fields || typeof key !== "string") {
    throw new Error("The legacy chat holds an invalid inbox change");
  }

  if (code === "d") {
    delete fields[key];
  } else {
    fields[key] = changed(fields[key] ?? null, code, arg);
  }
}

function changed(current: Json, code: Json | undefined, arg: Json): Json {
  switch (code) {
    case "s":
      return arg;
    case "a":
      return `${String(current)}${String(arg)}`;
    case "t":
      return String(current).slice(Number(arg));
    default:
      throw new Error("The legacy chat holds an invalid inbox change");
  }
}

function walk(root: Json, path: Array<Json>) {
  let value = root;

  for (const key of path) {
    const fields = objectOrUndefined(value);

    if (Array.isArray(value) && typeof key === "number") {
      value = value[key] ?? null;
    } else if (fields && typeof key === "string") {
      value = fields[key] ?? null;
    } else {
      throw new Error("The legacy chat holds an invalid inbox change");
    }
  }

  return value;
}

const isEntryRecord = (
  value: JsonObject,
): value is JsonObject & NewEntry["record"] =>
  typeof value["kind"] === "string" &&
  (value["model"] === undefined || Array.isArray(value["model"]));

function entryRecord(value: JsonObject) {
  if (!isEntryRecord(value)) {
    throw new Error("The legacy chat holds an invalid entry");
  }

  return value;
}

const objectOrUndefined = (value: Json | undefined) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : undefined;

const requestIdOf = (data: Json | undefined) => {
  const requestId = objectOrUndefined(data)?.["requestId"];

  return typeof requestId === "string" ? requestId : undefined;
};
