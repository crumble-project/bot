import { z } from "zod";

const stationDeliveryKey = z.union([
  z.tuple([z.string().min(1), z.string().min(1), z.literal("terminal")]),
  z.tuple([
    z.string().min(1),
    z.string().min(1),
    z.literal("question"),
    z.string().min(1),
  ]),
]);

export type NoticeKind = "credential" | "login" | "files";

export const scheduleRequest = (scheduleId: string, due: string) =>
  `schedule:${scheduleId}:${due}`;

export const scriptRequest = (scheduleId: string, runId: string) =>
  `script:${scheduleId}:${runId}`;

export const eventRequest = (eventId: string, scheduleId: string) =>
  `event:${eventId}:${scheduleId}`;

export const delegationRequest = (sourceAgentId: string, taskId: string) =>
  `delegate:${sourceAgentId}:${taskId}`;

export const jobQuestionRequest = (assigneeId: string, questionId: string) =>
  `job-question:${assigneeId}:${questionId}`;

export const noticeRequest = (kind: NoticeKind, name: string, id: string) =>
  `${kind}:${name}:${id}`;

export const botRequestRequest = (botRequestId: string) =>
  `bot-request:${botRequestId}`;

export const gatewayRequest = (adapterId: string, id: string) =>
  `gateway:${adapterId}:${id}`;

export const botMessageRequest = (executionId: string, status: string) =>
  `bot-message:${executionId}:${status}`;

export const reviewRequest = (executionId: string) => `review:${executionId}`;

export const rescueRequest = (taskId: string, detail: string) =>
  `rescue:${taskId}:${detail}`;

export const jobReportRequest = (jobKind: string, taskId: number) =>
  `${jobKind}-report:${taskId}`;

export type ParsedRequest =
  | {
      kind: "station";
      jobId: string;
      delivery: "terminal" | "question";
      questionId?: string;
    }
  | { kind: "schedule"; scheduleId: string; due: string }
  | { kind: "script"; scheduleId: string; runId: string }
  | { kind: "event"; eventId: string; scheduleId: string }
  | { kind: "delegate"; sourceAgentId: string; taskId: string }
  | { kind: "job-question"; assigneeId: string; questionId: string }
  | { kind: "notice"; notice: NoticeKind; name: string; id: string }
  | { kind: "bot-request"; botRequestId: string }
  | { kind: "gateway"; adapterId: string; id: string }
  | { kind: "review"; executionId: string }
  | { kind: "rescue"; taskId: string; detail: string }
  | { kind: "other" };

export function askingBot(request: ParsedRequest) {
  if (request.kind === "delegate") {
    return request.sourceAgentId;
  }

  if (request.kind === "job-question") {
    return request.assigneeId;
  }

  return;
}

type PrefixParser = (subject: string, detail: string) => ParsedRequest;

const noticeOf =
  (notice: NoticeKind): PrefixParser =>
  (name, id) => ({
    kind: "notice",
    notice,
    name,
    id,
  });

const PREFIXES = new Map<string, PrefixParser>([
  ["schedule", (scheduleId, due) => ({ kind: "schedule", scheduleId, due })],
  ["script", (scheduleId, runId) => ({ kind: "script", scheduleId, runId })],
  [
    "event",
    (eventId, scheduleId) =>
      scheduleId ? { kind: "event", eventId, scheduleId } : { kind: "other" },
  ],
  [
    "delegate",
    (sourceAgentId, taskId) => ({ kind: "delegate", sourceAgentId, taskId }),
  ],
  [
    "job-question",
    (assigneeId, questionId) => ({
      kind: "job-question",
      assigneeId,
      questionId,
    }),
  ],
  ["files", noticeOf("files")],
  ["credential", noticeOf("credential")],
  ["login", noticeOf("login")],
  ["bot-request", (botRequestId) => ({ kind: "bot-request", botRequestId })],
  ["gateway", (adapterId, id) => ({ kind: "gateway", adapterId, id })],
  ["review", (executionId) => ({ kind: "review", executionId })],
  [
    "rescue",
    (taskId, detail) =>
      detail ? { kind: "rescue", taskId, detail } : { kind: "other" },
  ],
]);

export function parseRequestId(requestId: string): ParsedRequest {
  if (requestId.startsWith("[")) {
    try {
      const parsed = stationDeliveryKey.safeParse(JSON.parse(requestId));
      if (parsed.success) {
        const [, jobId, delivery, questionId] = parsed.data;
        return {
          kind: "station",
          jobId,
          delivery,
          ...(questionId && { questionId }),
        };
      }
    } catch {
      return { kind: "other" };
    }
    return { kind: "other" };
  }
  const [prefix, subject, ...rest] = requestId.split(":");
  const detail = rest.join(":");

  if (!subject || !prefix) {
    return { kind: "other" };
  }

  return PREFIXES.get(prefix)?.(subject, detail) ?? { kind: "other" };
}
