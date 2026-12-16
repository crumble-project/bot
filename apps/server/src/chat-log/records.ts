import type { JsonValue } from "@earendil-works/chord";
import type { Message } from "@earendil-works/pi-ai";

// The record shapes of a bot's chat log. They keep the field names of the
// chat files Crumble wrote before, so the transcript reads old and new entries
// alike.

declare const idBrand: unique symbol;

export type Id<Kind extends string> = number & { readonly [idBrand]: Kind };
export type ConversationId = Id<"conversation">;
export type EntryId = Id<"entry">;
export type SubmissionId = Id<"submission">;

export type JsonObject = { [key: string]: JsonValue };

// Opaque continuation of a scan, round-tripped by callers.
export type Cursor = Readonly<Record<string, JsonValue>>;

export type ScanOrder = "ascending" | "descending";

export type Page<T, C> = {
  readonly items: ReadonlyArray<T>;
  readonly next?: C;
};

// Inclusive ID bounds of a scan; `order` defaults to descending.
export type EntryQuery = {
  readonly conversationId: ConversationId;
  readonly minEntryId?: EntryId;
  readonly maxEntryId?: EntryId;
  readonly order?: ScanOrder;
};

// Overrides one earlier entry's contribution to the model context.
export type ContextEdit = { readonly target: EntryId } & (
  | { readonly action: "omit"; readonly messages?: never }
  | { readonly action: "replace"; readonly messages: ReadonlyArray<Message> }
);

export type EntryRecord = {
  readonly id: EntryId;
  readonly conversationId: ConversationId;
  readonly kind: string;
  // Messages the entry adds to the model context.
  readonly model?: ReadonlyArray<Message>;
  readonly data?: JsonValue;
  // First entry of the context this entry starts (a compaction marker).
  readonly head?: EntryId;
  readonly edits?: ReadonlyArray<ContextEdit>;
};

export type EntryDraft = Omit<EntryRecord, "id" | "conversationId" | "head">;

export type ContextView = {
  readonly head: EntryRecord | undefined;
  readonly entries: ReadonlyArray<EntryRecord>;
  readonly contributions: ReadonlyArray<ReadonlyArray<Message>>;
  readonly messages: ReadonlyArray<Message>;
};

// The entries of a context view after a given entry, with their
// contributions.
export type ContextTail = Pick<ContextView, "entries" | "contributions">;

// A saved write: `entry` is the entry it appended, or the one an earlier
// write with the same request ID appended.
export type SettledWrite = {
  readonly id: SubmissionId;
  readonly conversationId: ConversationId;
  readonly requestId: string;
  readonly type: "write";
  readonly status: "done";
  readonly entry: EntryId;
};
