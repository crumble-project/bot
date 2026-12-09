import type { JsonValue } from "@earendil-works/chord";
import { z } from "zod";
import type { MessageFile } from "../files/message-files";
import { formatMessageId } from "../shared/entry-ids";
import { JOB_KINDS, jobKindTitle } from "../shared/job-kinds";
import {
  ASSISTANT_ENTRY,
  jobQuestionData,
  MESSAGE_ENTRY,
  USER_ENTRY,
} from "./entries";
import type { MessageOrigin } from "./entries";
import { isBotOrigin } from "./origins";
import { isToolResult, jobCardName, reactionOf } from "./tool-results";
import {
  DESKTOP_SCREENSHOT_TOOL_NAME,
  REQUEST_CREDENTIAL_TOOL_NAME,
  REQUEST_LOGIN_TOOL_NAME,
} from "../contract/tools";
import type { WaitingFor } from "../contract/reply-event";
import type {
  BotCommunication,
  transcriptBlock,
} from "../contract/api-responses";
import { MESSAGE_PREVIEW_CHARS } from "../shared/limits";

const textBlock = z.object({ type: z.literal("text"), text: z.string() });

const toolBlock = z.object({
  type: z.unknown().optional(),
  id: z.unknown().optional(),
  name: z.unknown().optional(),
  arguments: z.unknown().optional(),
  toolCallId: z.unknown().optional(),
  content: z.unknown().optional(),
  isError: z.unknown().optional(),
});

export type BotMessageEvent = {
  content: string;
  communication: BotCommunication;
};

export type TranscriptMessage = {
  id: string;
  entryId: string;
  order?: number;
  requestId?: string | undefined;
  role: string;
  content: string;
  blocks?: Array<z.infer<typeof transcriptBlock>>;
  stopReason?: string;
  timestamp?: number | undefined;
  kind?: string;
  replyTo?: string;
  replyPreview?: string;
  origin?: MessageOrigin;
  communication?: BotCommunication;
  jobQuestion?: {
    id: string;
    kind: string;
    job: string;
    options?: Array<string>;
    multiple?: boolean;
  };
  files?: Array<MessageFile>;
  toolCallId?: string;
  toolName?: string | undefined;
  isError?: boolean | undefined;
  toolDetails?: unknown;
  presentation?: {
    text: string;
    citations: Array<{ href: string; title: string; site: string }>;
  };
};

export type TranscriptPage = {
  messages: Array<TranscriptMessage>;
  hasMore: boolean;
  oldestEntryId: string | null;
};

function hasTextBlock(message: TranscriptMessage) {
  return Array.isArray(message.blocks)
    ? message.blocks.some((block) => textBlock.safeParse(block).success)
    : Boolean(message.content.trim());
}

function eventLabel(message: TranscriptMessage): string {
  const reaction = reactionOf(message);

  if (reaction) {
    return `Reacted ${reaction}`;
  }

  for (const kind of Object.values(JOB_KINDS)) {
    const job = jobCardName(kind.toolName, message);

    if (job) {
      return `${jobKindTitle(kind)} ${job}`;
    }
  }

  return isToolResult(message, DESKTOP_SCREENSHOT_TOOL_NAME)
    ? "Desktop screenshot"
    : "";
}

function conversationPreview(message: TranscriptMessage): string {
  if (message.role !== "user" && message.role !== "assistant") {
    return "";
  }
  const text = message.content.trim();

  if (text && hasTextBlock(message)) {
    return text.slice(0, MESSAGE_PREVIEW_CHARS);
  }
  const file = message.files?.[0];

  if (!file) {
    return "";
  }

  return "deleted" in file ? "File deleted" : `File: ${file.name}`;
}

function previewOf(message: TranscriptMessage): string {
  const botText =
    message.kind === "bot-message"
      ? message.content.trim().slice(0, MESSAGE_PREVIEW_CHARS)
      : "";

  return botText || eventLabel(message) || conversationPreview(message);
}

export function latestMessagePreview(
  messages: Array<TranscriptMessage>,
): string {
  for (const message of [...messages].reverse()) {
    const preview = previewOf(message);

    if (preview) {
      return preview;
    }
  }

  return "";
}

const OWNER_REQUEST_TOOLS = new Map<string | undefined, WaitingFor>([
  [REQUEST_CREDENTIAL_TOOL_NAME, "credential"],
  [REQUEST_LOGIN_TOOL_NAME, "login"],
]);

export function latestReply(messages: Array<TranscriptMessage>) {
  const input = messages.findLastIndex((message) => message.role === "user");
  const output = messages.slice(input + 1);

  const waiting = output.findLast(
    (message) => !message.isError && OWNER_REQUEST_TOOLS.has(message.toolName),
  );

  return {
    reply: output.findLast(
      (message) => message.role === "assistant" && hasTextBlock(message),
    ),
    reaction: output.map(reactionOf).findLast(Boolean),
    waitingFor: waiting && OWNER_REQUEST_TOOLS.get(waiting.toolName),
    waiting,
  };
}

export const isOwnerInput = (message: TranscriptMessage) =>
  message.kind === MESSAGE_ENTRY &&
  message.role === "user" &&
  !isBotOrigin(message.origin);

export const isConversational = (message: TranscriptMessage) =>
  (message.kind === ASSISTANT_ENTRY && message.role === "assistant") ||
  (message.kind === USER_ENTRY &&
    message.role === "user" &&
    !isBotOrigin(message.origin));

const blocksOf = (message: TranscriptMessage) =>
  z.array(z.unknown()).safeParse(message.blocks).data;

export function textOf(message: TranscriptMessage): string | null {
  const blocks = blocksOf(message);

  if (blocks) {
    return blocks
      .flatMap((block) => {
        const parsed = textBlock.safeParse(block);

        return parsed.success ? [parsed.data.text] : [];
      })
      .join("\n");
  }

  if (message.role !== "user") {
    return null;
  }

  return z.string().safeParse(message.blocks).data ?? null;
}

export type ToolBlock =
  | {
      type: "toolCall";
      index: number;
      id: string | undefined;
      name: string | undefined;
      arguments: JsonValue | undefined;
    }
  | {
      type: "toolResult";
      index: number;
      toolCallId: string | undefined;
      content: JsonValue | undefined;
      isError: boolean | undefined;
    };

export function toolBlocks(message: TranscriptMessage): Array<ToolBlock> {
  return (blocksOf(message) ?? []).flatMap((raw, index): Array<ToolBlock> => {
    const block = toolBlock.safeParse(raw).data;

    if (block?.type === "toolCall") {
      return [
        {
          type: "toolCall",
          index,
          id: z.string().safeParse(block.id).data,
          name: z.string().safeParse(block.name).data,
          arguments: z.json().safeParse(block.arguments).data,
        },
      ];
    }

    if (block?.type === "toolResult") {
      return [
        {
          type: "toolResult",
          index,
          toolCallId: z.string().safeParse(block.toolCallId).data,
          content: z.json().safeParse(block.content).data,
          isError: z.boolean().safeParse(block.isError).data,
        },
      ];
    }

    return [];
  });
}

export const toolCalls = (message: TranscriptMessage) =>
  toolBlocks(message).filter((block) => block.type === "toolCall");

export function jobQuestionMessages(
  entryId: string,
  data: unknown,
): Array<TranscriptMessage> {
  const parsed = jobQuestionData.safeParse(data);

  if (!parsed.success) {
    return [];
  }
  const { id, kind, job, text, timestamp, options, multiple } = parsed.data;

  return [
    {
      id: formatMessageId(entryId, 0),
      entryId,
      role: "event",
      kind: "job-question",
      content: text,
      timestamp,
      jobQuestion: {
        id,
        kind,
        job,
        ...(options && { options }),
        ...(multiple && { multiple }),
      },
    },
  ];
}

export type PageOptions = {
  before?: string | undefined;
  limit?: number | undefined;
};
