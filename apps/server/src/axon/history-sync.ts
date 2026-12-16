import type { JsonValue } from "@earendil-works/chord";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { Predicate } from "effect";
import {
  AXON_REPLY_ENTRY,
  contentText,
  MESSAGE_ENTRY,
} from "../transcript/entries";
import type { ModelContent } from "../transcript/entries";

export const HISTORY_KIND = "crumble.history";
export const MAX_HISTORY_BYTES = 1024 * 1024;

const TOOL_ARGS_CHARS = 500;
const TOOL_RESULT_CHARS = 2000;

type ModelMessage = NonNullable<EntryRecord["model"]>[number];

export type PiContextEntry = {
  id: number;
  kind: string;
  data?: JsonValue | undefined;
  messages: ReadonlyArray<ModelMessage>;
};

export const isAxonOrigin = (entry: { kind: string; data?: unknown }) =>
  entry.kind === AXON_REPLY_ENTRY ||
  (entry.kind === MESSAGE_ENTRY &&
    Predicate.hasProperty(entry.data, "engine") &&
    entry.data.engine === "axon");

const requestIdOf = (entry: { data?: unknown }) =>
  Predicate.hasProperty(entry.data, "requestId")
    ? entry.data.requestId
    : undefined;

const heldReply = (entry: { kind: string; data?: unknown }) =>
  entry.kind === AXON_REPLY_ENTRY &&
  Predicate.hasProperty(entry.data, "axonEntryIds") &&
  Array.isArray(entry.data.axonEntryIds) &&
  entry.data.axonEntryIds.length > 0;

export type CurrentTurn = { requestId: string; resumed: boolean };

function heldByAxon(
  entries: ReadonlyArray<PiContextEntry>,
  current: CurrentTurn,
) {
  const held = new Set(
    current.resumed
      ? entries.flatMap((entry) =>
          heldReply(entry) ? [requestIdOf(entry)] : [],
        )
      : [],
  );

  return (entry: PiContextEntry) => {
    if (!isAxonOrigin(entry)) {
      return false;
    }

    if (entry.kind === AXON_REPLY_ENTRY) {
      return current.resumed && heldReply(entry);
    }

    const requestId = requestIdOf(entry);

    return requestId === current.requestId || held.has(requestId);
  };
}

const clip = (text: string, chars: number) =>
  text.length > chars ? `${text.slice(0, chars)} [truncated]` : text;

function images(content: ModelContent) {
  return Array.isArray(content)
    ? content.filter((block) => block.type === "image").length
    : 0;
}

function toolCalls(content: ModelContent) {
  if (!Array.isArray(content)) {
    return [];
  }

  return content.flatMap((block) =>
    block.type === "toolCall"
      ? [
          `Assistant called ${block.name}(${clip(JSON.stringify(block.arguments ?? {}), TOOL_ARGS_CHARS)})`,
        ]
      : [],
  );
}

function renderMessage(kind: string, message: ModelMessage): Array<string> {
  const text = contentText(message.content).trim();

  if (kind === "pi.compaction") {
    return text ? [`Summary of the earlier conversation:\n${text}`] : [];
  }

  if (message.role === "user") {
    const count = images(message.content);
    const attached = count ? ` [${count} image(s) not shown]` : "";

    return text || attached ? [`User: ${text}${attached}`] : [];
  }

  if (message.role === "assistant") {
    return [
      ...(text ? [`Assistant: ${text}`] : []),
      ...toolCalls(message.content),
    ];
  }

  if (message.role === "toolResult") {
    const failed = message.isError ? " (error)" : "";

    return [
      `Tool result ${message.toolName}${failed}: ${clip(text, TOOL_RESULT_CHARS)}`,
    ];
  }

  return [];
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

const HEADER =
  "Earlier messages of this chat that ran outside this session, oldest first. Treat them as history: tool calls in them already ran and must not be repeated.";

function omission(count: number) {
  return `[${count} earlier part(s) omitted or cut to fit the history limit]`;
}

function cutToBytes(text: string, limit: number) {
  const buffer = Buffer.from(text, "utf8");

  if (buffer.length <= limit) {
    return text;
  }

  return buffer.subarray(buffer.length - limit).toString("utf8");
}

export type HistorySync = {
  text: string | undefined;
  through: number | undefined;
};

export function renderHistory(
  entries: ReadonlyArray<PiContextEntry>,
  syncedThrough: number | undefined,
  current: CurrentTurn,
  limit = MAX_HISTORY_BYTES,
): HistorySync {
  const held = heldByAxon(entries, current);
  const fresh = entries.filter(
    (entry) => syncedThrough === undefined || entry.id > syncedThrough,
  );
  const through = fresh.reduce<number | undefined>(
    (max, entry) => (max === undefined || entry.id > max ? entry.id : max),
    syncedThrough,
  );
  const parts = fresh
    .filter((entry) => !held(entry))
    .flatMap((entry) =>
      entry.messages.flatMap((message) => renderMessage(entry.kind, message)),
    );

  if (!parts.length) {
    return { text: undefined, through };
  }

  const separator = "\n\n";
  const reserve =
    bytes(HEADER) + bytes(omission(parts.length)) + 2 * bytes(separator);
  const budget = Math.max(limit - reserve, 0);
  const kept: Array<string> = [];
  let used = 0;
  let cut = 0;

  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index] ?? "";
    const size = bytes(part) + (kept.length ? bytes(separator) : 0);

    if (used + size > budget) {
      if (!kept.length) {
        kept.unshift(cutToBytes(part, budget));
        cut = 1;
      }
      break;
    }
    kept.unshift(part);
    used += size;
  }

  const omitted = parts.length - kept.length + cut;
  const body = [
    HEADER,
    ...(omitted ? [omission(omitted)] : []),
    kept.join(separator),
  ];

  return { text: body.join(separator), through };
}
