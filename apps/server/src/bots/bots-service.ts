import { Effect } from "effect";
import { unavailableJob } from "../jobs/station-api";
import type { StationJobApi } from "../jobs/station-api";
import type { JobKindName } from "../shared/job-kinds";
import type { JobAnswerInput } from "./bots-submissions";
import type { PageOptions } from "../transcript/transcript";
import type { Bots } from "./bots";
import { botsAdmission } from "./bots-admission";
import { botsAnnouncements } from "./bots-announcements";
import { botsChat } from "./bots-chat";
import type { BotsContext } from "./bots-context";
import { botsLifecycle } from "./bots-lifecycle";
import { botsLookup } from "./bots-lookup";
import { botsNotifications } from "./bots-notifications";
import { botsMonitor } from "./bots-outcomes";
import { botsReads } from "./bots-reads";
import { botsStatus } from "./bots-status";
import { botsSubmissions } from "./bots-submissions";

export const botsService = (
  context: BotsContext,
  station?: StationJobApi,
): Bots["Service"] => {
  const lookup = botsLookup(context);
  const reads = botsReads(context, lookup);
  const status = botsStatus(context, { snapshot: reads.snapshot });
  const notifications = botsNotifications(context, status);

  const announcements = botsAnnouncements(context, {
    notifications,
    snapshot: reads.snapshot,
    origin: reads.origin,
  });

  const chat = botsChat(context, {
    lookup,
    snapshot: reads.snapshot,
    notifications,
    announcements,
  });

  const { admit } = botsAdmission(context, {
    lookup,
    origin: reads.origin,
    notifications,
    monitor: botsMonitor(context, { notifications, announcements }),
  });

  const submissions = botsSubmissions(context, {
    lookup,
    chat: chat.chat,
    notifications,
    announcements,
    admit,
  });

  const lifecycle = botsLifecycle(context, {
    lookup,
    chat: chat.chat,
    notifications,
    admit,
  });

  return {
    agent: lookup.agent,
    conversation: lookup.conversation,
    subscribe: notifications.subscribe,
    onActivity: notifications.onActivity,
    changed: notifications.changed,
    onSettled: notifications.onSettled,
    onBotStatus: status.onBotStatus,
    requestStatuses: status.requestStatuses,
    agentPreviews: Effect.gen(function* () {
      return yield* Effect.forEach(
        yield* reads.agentPreviews,
        (preview) =>
          Effect.map(status.statusOf(preview.agent.id), (current) => ({
            ...preview,
            status: current,
          })),
        { concurrency: "unbounded" },
      );
    }),
    usage: reads.usage,
    announceJobAnswer: notifications.announceJobAnswer,
    announce: notifications.emit,
    snapshot: reads.snapshot,
    chat: chat.chat,
    recordBotMessage: chat.recordBotMessage,
    chatSnapshot: chat.chatSnapshot,
    history: reads.history,
    jobs: Effect.fn("Bots.jobs")(function* (
      agentId: string,
      kind: JobKindName,
    ) {
      yield* lookup.agent(agentId);
      return kind === "coding" && station ? yield* station.list(agentId) : [];
    }),
    jobHistory: Effect.fn("Bots.jobHistory")(function* (
      agentId: string,
      kind: JobKindName,
      name: string,
      options: PageOptions,
    ) {
      yield* lookup.agent(agentId);
      if (kind !== "coding" || !station) {
        return yield* reads.jobHistory(agentId, kind, name, options);
      }
      const page = yield* station.history(agentId, name, options);
      return { ...page, messages: [] };
    }),
    attachment: reads.attachment,
    watch: reads.watch,
    answerJob: Effect.fn("Bots.answerJob")(function* (
      agentId: string,
      kind: string,
      answer: JobAnswerInput,
    ) {
      yield* lookup.agent(agentId);
      return yield* kind === "coding" && station
        ? station.answer(agentId, answer)
        : unavailableJob();
    }),
    cancelJob: Effect.fn("Bots.cancelJob")(function* (
      agentId: string,
      name: string,
    ) {
      yield* lookup.agent(agentId);
      return yield* station ? station.cancel(agentId, name) : unavailableJob();
    }),
    sendChat: submissions.sendChat,
    notice: submissions.notice,
    send: submissions.send,
    dispatch: submissions.dispatch,
    recover: lifecycle.recover,
    compact: lifecycle.compact,
    abortChat: lifecycle.abortChat,
    abort: lifecycle.abort,
    stopAgent: lifecycle.stopAgent,
    deleteAgent: lifecycle.deleteAgent,
  };
};
