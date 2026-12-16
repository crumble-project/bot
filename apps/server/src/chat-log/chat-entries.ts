import type { Context } from "@earendil-works/chord/context";
import type {
  ContextTail,
  ContextView,
  ConversationId,
  Cursor,
  EntryId,
  EntryQuery,
  EntryRecord,
  Page,
  SettledWrite,
  SubmissionId,
} from "./records";

export type ChatWrite = {
  type: "write";
  requestId: string;
  entry: Pick<EntryRecord, "kind" | "data" | "model">;
};

export type ChatWritten = {
  readonly id: SubmissionId;
  wait(context: Context): Promise<SettledWrite>;
};

// The part of a bot's chat log that reading the chat and running a turn on
// Axon need.
export interface ChatEntries {
  readonly id: ConversationId;
  entries(
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  context(context: Context): Promise<ContextView>;
  // What context() holds after the entry, read without the entries before it.
  // Undefined when a compaction marker after the entry may change which
  // entries the context holds: read context() then.
  contextAfter(
    after: EntryId,
    context: Context,
  ): Promise<ContextTail | undefined>;
  submit(write: ChatWrite, context: Context): Promise<ChatWritten>;
}
