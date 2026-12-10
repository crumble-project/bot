import type { Working } from "./working";
import type { BotStatus } from "../contract/bot-status";
import type { BotStatusChange } from "./bots-status";
import { Context, Effect, Layer } from "effect";
import type { JobAnswer } from "../jobs/job-types";
import { StationJobs } from "../jobs/station-api";
import type { StationJob, StationJobPage } from "../jobs/station-api";
import type { JobKindName } from "../shared/job-kinds";
import type { Agent } from "../contract/agents";
import type { Execution } from "../shared/domain";
import type { Conversation } from "../bot-store/conversation-repository";
import type { ReplyActivity } from "../contract/reply-event";
import type { AppError } from "../shared/errors";
import { accessOf } from "../shared/runner";
import type { Access, Runner } from "../shared/runner";
import { botsContext } from "./bots-context";
import { botsService } from "./bots-service";
import type {
  AgentRuntimeService,
  RuntimeSnapshot,
  RuntimeWatch,
  SnapshotOptions,
} from "./runtime";
import type { JobAnswerInput, SendOptions } from "./bots-submissions";
import type {
  BotMessageEvent,
  PageOptions,
  TranscriptMessage,
} from "../transcript/transcript";
import type { ReplyReference } from "../contract/push";
import type { usageSummary } from "./usage-summary";

export type ChatPreviewActivity = {
  type: "chat-preview";
  agentId: string;
  agentName: string;
  lastMessage: string;
};

export type PinsActivity = {
  type: "pins";
  pinnedConversations: Array<string>;
};

export type Activity = ReplyActivity | ChatPreviewActivity | PinsActivity;

type ReferencedMessage = TranscriptMessage & {
  replyReferences: Array<ReplyReference>;
};

export type ChatSnapshot = Omit<RuntimeSnapshot, "messages"> & {
  messages: Array<ReferencedMessage>;
  working: Working;
  agentId: string;
  conversation: Conversation;
  error: string | null;
};

type Page<K extends keyof AgentRuntimeService> =
  AgentRuntimeService[K] extends (...args: Array<never>) => Promise<infer A>
    ? A extends { messages: Array<TranscriptMessage> }
      ? Omit<A, "messages"> & { messages: Array<ReferencedMessage> }
      : A
    : never;

export class Bots extends Context.Service<
  Bots,
  {
    readonly agent: (id: string) => Effect.Effect<Agent, AppError>;
    readonly conversation: (
      id: string,
    ) => Effect.Effect<{ conversation: Conversation; agent: Agent }, AppError>;
    readonly subscribe: (
      conversationId: string,
      callback: () => void,
    ) => () => void;
    readonly onActivity: (callback: (event: Activity) => void) => () => void;
    readonly changed: (conversationId: string) => Effect.Effect<void>;
    readonly onSettled: (
      callback: (execution: Execution) => void | Promise<void>,
    ) => () => void;
    readonly onBotStatus: (
      callback: (event: BotStatusChange) => void,
    ) => () => void;
    readonly requestStatuses: Effect.Effect<void>;
    readonly agentPreviews: Effect.Effect<
      Array<{ agent: Agent; lastMessage: string; status: BotStatus }>
    >;
    readonly usage: Effect.Effect<ReturnType<typeof usageSummary>, AppError>;
    readonly announceJobAnswer: (
      answer: JobAnswer,
    ) => Effect.Effect<void, AppError>;
    readonly announce: (
      event: ReplyActivity | PinsActivity,
    ) => Effect.Effect<void>;
    readonly snapshot: (
      conversationId: string,
      options?: SnapshotOptions,
    ) => Effect.Effect<ChatSnapshot, AppError>;
    readonly chat: (agentId: string) => Effect.Effect<Conversation, AppError>;
    readonly recordBotMessage: (
      agentId: string,
      event: BotMessageEvent,
      requestId: string,
    ) => Effect.Effect<void, AppError>;
    readonly chatSnapshot: (
      agentId: string,
      options?: { limit?: number | undefined },
    ) => Effect.Effect<ChatSnapshot, AppError>;
    readonly history: (
      agentId: string,
      options: PageOptions,
    ) => Effect.Effect<Page<"history">, AppError>;
    readonly jobs: (
      agentId: string,
      kind: JobKindName,
    ) => Effect.Effect<Array<StationJob>, AppError>;
    readonly jobHistory: (
      agentId: string,
      kind: JobKindName,
      name: string,
      options: PageOptions,
    ) => Effect.Effect<StationJobPage, AppError>;
    readonly cancelJob: (
      agentId: string,
      name: string,
    ) => Effect.Effect<void, AppError>;
    readonly answerJob: (
      agentId: string,
      kind: string,
      answer: JobAnswerInput,
    ) => Effect.Effect<void, AppError>;
    readonly attachment: (
      agentId: string,
      entryId: string,
      index: number,
    ) => Effect.Effect<Page<"attachment">, AppError>;
    readonly watch: (
      agentId: string,
      conversationId: string,
      callback: RuntimeWatch,
      options: SnapshotOptions,
    ) => Effect.Effect<() => Promise<void>, AppError>;
    readonly sendChat: (
      agentId: string,
      content: string,
      requestId: string,
      replyTo?: string,
      files?: Array<string>,
      timezone?: string,
    ) => Effect.Effect<Execution, AppError>;
    readonly notice: (
      agentId: string,
      content: string,
      requestId: string,
    ) => Effect.Effect<Execution, AppError>;
    readonly send: (
      conversationId: string,
      content: string,
      requestId: string,
      options?: SendOptions,
    ) => Effect.Effect<Execution, AppError>;
    readonly dispatch: (
      agentId: string,
      prompt: string,
      requestId: string,
      scheduleId: string,
    ) => Effect.Effect<Execution, AppError>;
    readonly recover: Effect.Effect<void>;
    readonly compact: (agentId: string) => Effect.Effect<string, AppError>;
    readonly abortChat: (agentId: string) => Effect.Effect<void, AppError>;
    readonly abort: (conversationId: string) => Effect.Effect<void, AppError>;
    readonly stopAgent: (agentId: string) => Effect.Effect<void, AppError>;
    readonly deleteAgent: (id: string) => Effect.Effect<void, AppError>;
  }
>()("crumble/bots/Bots") {
  static readonly layer = Layer.effect(
    Bots,
    Effect.gen(function* () {
      const context = yield* botsContext;
      const bots = botsService(context, yield* StationJobs);

      yield* context.notices.handle((agentId, text, requestId) =>
        bots.notice(agentId, text, requestId),
      );

      return Bots.of(bots);
    }),
  );
}

const SYNC_BOTS = ["agent", "conversation", "announce"] as const;

export type BotsAccess = Access<Bots["Service"], (typeof SYNC_BOTS)[number]>;

export const botsAccess = (runner: Runner<Bots>): BotsAccess =>
  accessOf(
    runner.runSync(Effect.flatMap(Bots, Effect.succeed)),
    runner,
    SYNC_BOTS,
  );
