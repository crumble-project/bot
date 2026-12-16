import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { InboxDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type {
  ContextEdit,
  Conversation,
  Cursor,
  EntryRecord,
  Harness,
  InboxItem,
  JsonObject,
  SubmissionRecord,
} from "@earendil-works/pi-durable";
import { Predicate } from "effect";
import { markAxonUnknown } from "../axon/engine";
import { entryIdOf } from "../shared/entry-ids";
import { AXON_REPLY_ENTRY, MESSAGE_ENTRY } from "../transcript/entries";
import { chatLogStore } from "./chat-log";
import type { ChatLog, ChatLogStore } from "./chat-log";

const PAGE = 500;
const PI_THROUGH = "pi_through";
const MARKERS_PENDING = "export_markers_pending";

const EXPORT_PREFIX = "crumble-export:";

export const exportRequest = (logEntryId: number) =>
  `${EXPORT_PREFIX}${logEntryId}`;

const isExportRequest = (requestId: string | undefined) =>
  requestId?.startsWith(EXPORT_PREFIX) === true;

const INTERRUPTED =
  "[This turn was interrupted when the chat moved to another engine, so its outcome is unknown. Tools may have run. Inspect the current state before repeating any action.]";

export async function importFromPi(
  log: ChatLog,
  pi: Harness,
): Promise<{ imported: number }> {
  const store = chatLogStore(log);
  const root = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);

  if (!root) {
    return { imported: 0 };
  }
  const through = Number(store.meta(PI_THROUGH) ?? 0);
  const entries = await piEntriesAfter(root, through);
  const inspection = await pi.inspect(BACKGROUND_CONTEXT);
  const inFlight = inspection.submissions.filter(
    (submission) => submission.conversationId === root.id,
  );
  const inbox =
    (await pi.snapshot(InboxDoc, root.id, BACKGROUND_CONTEXT))?.items ?? [];
  const drafts = new Map(inbox.map((item) => [item.id, item]));
  const landed = entries.length ? await landedExports(pi, root, store) : [];

  const imported = store.transaction(() => {
    let count = 0;

    if (store.isEmpty() && log.id !== root.id) {
      store.setConversationId(root.id);
    }

    // An export that crashed after Pi wrote an entry but before the log recorded it: link, do not copy back.
    for (const { id, piId } of landed) {
      store.markExported(id, piId);
      store.setMeta(MARKERS_PENDING, "1");
    }
    const local = new Map<number, number>();
    const localId = (piId: number, of: number) => {
      const id = local.get(piId) ?? store.idOfPi(piId);

      if (id === undefined) {
        throw new Error(
          `Pi entry ${of} refers to entry ${piId}, which the chat log does not have`,
        );
      }

      return entryIdOf(id);
    };

    for (const entry of entries) {
      if (store.idOfPi(entry.id) !== undefined) {
        continue;
      }
      const max = store.maxId();
      const id = entry.id > max ? entry.id : max + 1;
      local.set(entry.id, id);
      const { id: _id, conversationId: _conversation, ...record } = entry;
      const requestId = inputRequestOf(entry);
      store.append({
        id,
        piId: entry.id,
        ...(requestId !== undefined &&
          !store.hasRequest(requestId) && { requestId }),
        record: {
          ...record,
          ...(entry.head !== undefined && {
            head: localId(entry.head, entry.id),
          }),
          ...(entry.edits && {
            edits: entry.edits.map((edit): ContextEdit => ({
              ...edit,
              target: localId(edit.target, entry.id),
            })),
          }),
        },
      });
      count++;
    }

    for (const submission of inFlight) {
      count += importInFlight(store, submission, drafts.get(submission.id));
    }
    const newest = entries.at(-1)?.id ?? through;
    store.setMeta(PI_THROUGH, String(Math.max(newest, through)));

    return count;
  });

  await stopPiWork(pi, inspection, root.id, (submission) =>
    isImportedWrite(submission, drafts.get(submission.id)),
  );

  return { imported };
}

// Export writes in log order and stops at its first failure, so the entries Pi holds without the log knowing are a
// prefix of the unexported ones.
async function landedExports(
  pi: Harness,
  root: Conversation,
  store: ChatLogStore,
) {
  const landed: Array<{ id: number; piId: number }> = [];

  for (const { id } of store.unexported()) {
    const submission = await pi.commit(
      (tx) => tx.submissionByRequest(root.id, exportRequest(id)),
      BACKGROUND_CONTEXT,
    );

    if (submission?.type !== "write" || submission.status !== "done") {
      break;
    }
    landed.push({ id, piId: submission.entry });
  }

  return landed;
}

// The request ID of a Pi-era input, so a client retry on Axon finds the message instead of writing it again.
const inputRequestOf = (entry: EntryRecord) =>
  entry.kind === MESSAGE_ENTRY ? requestIdOf(entry) : undefined;

async function piEntriesAfter(root: Conversation, through: number) {
  const entries: Array<EntryRecord> = [];
  let cursor: Cursor | undefined;

  do {
    const page = await root.entries(
      cursor
        ? {}
        : {
            order: "ascending",
            minEntryId: entryIdOf(through + 1),
          },
      PAGE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);

  return entries;
}

const plainWrite = (entry: JsonObject) =>
  entry["head"] === undefined &&
  entry["edits"] === undefined &&
  typeof entry["kind"] === "string";

function isImportedWrite(
  submission: SubmissionRecord,
  draft: InboxItem | undefined,
) {
  return (
    submission.type === "write" &&
    !isExportRequest(submission.requestId) &&
    draft?.mode === "write" &&
    plainWrite(draft.entry)
  );
}

function importInFlight(
  store: ChatLogStore,
  submission: SubmissionRecord,
  draft: InboxItem | undefined,
) {
  const requestId = submission.requestId ?? `pi-submission:${submission.id}`;

  if (submission.type === "write") {
    // An export write still queued in Pi already is a log entry; it settles in Pi and the next export links it.
    if (
      !isImportedWrite(submission, draft) ||
      draft?.mode !== "write" ||
      store.hasRequest(requestId)
    ) {
      return 0;
    }
    const { kind, data, model } = draft.entry;
    store.append({
      requestId,
      record: {
        kind: String(kind),
        ...(data !== undefined && { data }),
        ...(isModel(model) && { model }),
      },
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
    store.append({
      requestId,
      record: {
        kind: draft.entry?.kind ?? MESSAGE_ENTRY,
        data: { requestId, ...dataObject(draft.entry?.data) },
        model: [
          {
            role: "user",
            content: draft.content,
            timestamp: now(),
          },
        ],
      },
    });
    count++;
  }

  if (!store.hasRequest(replyRequest(requestId))) {
    store.append({
      requestId: replyRequest(requestId),
      record: {
        kind: AXON_REPLY_ENTRY,
        data: {
          text: "",
          requestId,
          outcome: "failed",
          tools: [],
          axonEntryIds: [],
          timestamp: now(),
          error: "unknown",
        },
        model: [interruptedMessage()],
      },
    });
    count++;
  }

  return count;
}

const now = () => Date.now();

const isModel = (
  value: JsonValue | undefined,
): value is Array<Message> & JsonValue =>
  Array.isArray(value) &&
  value.every((message) => Predicate.hasProperty(message, "role"));

const dataObject = (data: JsonValue | undefined) =>
  Predicate.isObject(data) && !Array.isArray(data) ? data : {};

const replyRequest = (requestId: string) => `axon-reply:${requestId}`;

function interruptedMessage(): AssistantMessage {
  return {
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
    timestamp: now(),
  };
}

// Marks only; scheduling stays paused. The next resume() runs the abort handlers instead of the turns.
async function stopPiWork(
  pi: Harness,
  inspection: Awaited<ReturnType<Harness["inspect"]>>,
  rootId: Conversation["id"],
  withdrawWrite: (submission: SubmissionRecord) => boolean,
) {
  for (const submission of inspection.submissions) {
    if (
      submission.conversationId === rootId &&
      submission.status === "queued" &&
      (submission.type === "input" || withdrawWrite(submission))
    ) {
      await pi.abortSubmission(submission.id, BACKGROUND_CONTEXT, rootId);
    }
  }

  for (const { record } of inspection.tasks) {
    if (
      record.conversationId === rootId &&
      record.owner === undefined &&
      !record.background &&
      !record.abortRequested
    ) {
      await pi.abortTask(record.id, BACKGROUND_CONTEXT);
    }
  }
}

// A write admitted while a stopped run is still live stays queued after that run ends, so the stopped runs must end
// first.
async function settleStoppedWork(pi: Harness, root: Conversation) {
  const live = (await pi.inspect(BACKGROUND_CONTEXT)).tasks.filter(
    ({ record }) => record.conversationId === root.id && !record.background,
  );
  const blocked = live.filter(({ state }) => state.kind === "blocked");

  if (blocked.length) {
    throw new Error(
      `Pi cannot finish stopped work in the chat (tasks ${blocked.map(({ record }) => record.id).join(", ")})`,
    );
  }

  if (live.length) {
    await root.waitForIdle(BACKGROUND_CONTEXT);
  }
}

export async function liveWorkOutsideRoot(pi: Harness) {
  const conversations = new Set<number>();

  for (const { record } of (await pi.inspect(BACKGROUND_CONTEXT)).tasks) {
    if (
      record.conversationId !== ROOT_CONVERSATION_ID &&
      !record.abortRequested
    ) {
      conversations.add(record.conversationId);
    }
  }

  return [...conversations];
}

export function needsExport(log: ChatLog) {
  const store = chatLogStore(log);

  return store.hasUnexported() || store.meta(MARKERS_PENDING) === "1";
}

export async function exportToPi(
  log: ChatLog,
  pi: Harness,
  model: { provider: string; model: string },
): Promise<{ exported: number }> {
  if (!needsExport(log)) {
    return { exported: 0 };
  }
  const store = chatLogStore(log);
  const root = await pi.root(BACKGROUND_CONTEXT);
  await stopPiWork(
    pi,
    await pi.inspect(BACKGROUND_CONTEXT),
    root.id,
    () => false,
  );
  await settleStoppedWork(pi, root);
  let exported = 0;

  for (const { id, record } of store.unexported()) {
    const submission = await root.submit(
      {
        type: "write",
        requestId: exportRequest(id),
        entry: {
          kind: record.kind,
          ...(record.data !== undefined && { data: record.data }),
          ...(record.model !== undefined && { model: record.model }),
        },
      },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);

    if (settled.status !== "done") {
      throw new Error(
        `Pi refused chat log entry ${id}: ${settled.reason ?? "unknown"}`,
      );
    }
    store.transaction(() => {
      store.markExported(id, settled.entry);
      store.setMeta(MARKERS_PENDING, "1");
    });
    exported++;
  }

  for (const requestId of unsettledAxonTurns(store)) {
    await markAxonUnknown(root, `axon:${requestId}`, model);
  }
  store.setMeta(MARKERS_PENDING, "0");

  return { exported };
}

const requestIdOf = (entry: EntryRecord) =>
  Predicate.hasProperty(entry.data, "requestId") &&
  typeof entry.data.requestId === "string"
    ? entry.data.requestId
    : undefined;

function unsettledAxonTurns(store: ChatLogStore) {
  const inputs: Array<string> = [];
  const replied = new Set<string>();

  store.scan((entry) => {
    const requestId = requestIdOf(entry);

    if (!requestId) {
      return;
    }

    if (entry.kind === AXON_REPLY_ENTRY) {
      replied.add(requestId);
    } else if (
      entry.kind === MESSAGE_ENTRY &&
      Predicate.hasProperty(entry.data, "engine") &&
      entry.data.engine === "axon"
    ) {
      inputs.push(requestId);
    }
  });

  return inputs.filter((requestId) => !replied.has(requestId));
}
