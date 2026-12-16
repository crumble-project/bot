import type { Context } from "@earendil-works/chord/context";
import type {
  ContextView,
  ConversationId,
  Cursor,
  EntryQuery,
  EntryRecord,
  Page,
  SettledSubmissionRecord,
  SubmissionId,
} from "@earendil-works/pi-durable";

export type ChatWrite = {
  type: "write";
  requestId: string;
  entry: Pick<EntryRecord, "kind" | "data" | "model">;
};

export type ChatWritten = {
  readonly id: SubmissionId;
  wait(context: Context): Promise<SettledSubmissionRecord>;
};

// The part of a conversation that reading a chat and running a turn on Axon
// need. A Pi conversation has it, and so has the Crumble chat log.
export interface ChatEntries {
  readonly id: ConversationId;
  entries(
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  context(context: Context): Promise<ContextView>;
  submit(write: ChatWrite, context: Context): Promise<ChatWritten>;
}
