import { z } from "@hono/zod-openapi";
import { WAITING_FOR } from "../shared/domain";

export const REPLY_ORIGIN = {
  bot: "bot",
} as const;

export const replyEvent = z
  .object({
    type: z.literal("reply"),
    eventId: z.string(),
    agentId: z.string(),
    agentName: z.string(),
    entryId: z.string().nullable(),
    origin: z.string().openapi({
      description:
        "What the bot answered: owner (a message from the owner), task (a scheduled task), script (a script task's result), or bot (another bot's request). Clients may receive other values later.",
    }),
    preview: z.string(),
    createdAt: z.string(),
    executionId: z.string().optional(),
    waitingFor: z.enum(WAITING_FOR).optional().openapi({
      description:
        "Set when the bot waits for the owner's answer: approval (an action held by an intent check, or a call request), credential, or login (a request the owner saves or declines). Clients may receive other values later.",
    }),
  })
  .openapi("ReplyEvent");

export type ReplyEvent = z.infer<typeof replyEvent>;

export type WaitingFor = (typeof WAITING_FOR)[number];

export type ReplyActivity = {
  type: "reply";
  executionId: string;
  agentId: string;
  agentName: string;
  entryId: string | null;
  origin: string;
  preview: string;
  createdAt: string;
  waitingFor?: WaitingFor;
};

export function canonicalReplyEvent(
  activity: Omit<ReplyActivity, "type">,
): ReplyEvent {
  return {
    ...(activity.waitingFor && { waitingFor: activity.waitingFor }),
    type: "reply",
    eventId: activity.executionId,
    agentId: activity.agentId,
    agentName: activity.agentName,
    entryId: activity.entryId,
    origin: activity.origin,
    preview: activity.preview,
    createdAt: activity.createdAt,
  };
}
