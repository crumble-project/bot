import { z } from "zod";
import { Reply } from "@/components/markdown";
import { parseRequestId } from "@crumble/server/shared/request-ids";
import { Spinner } from "@/components/ui/spinner";
import { JOB_KINDS } from "./kinds";
import type { JobRef } from "./api";
import {
  JOB_FAILURE_EVENT,
  JOB_KIND_NAMES,
  isJobKind,
} from "@crumble/server/contract/tools";
import { jobDetails } from "@crumble/server/contract/tool-details";
import type { Message } from "@/features/chat/api";
import { toolDetailsOf } from "@/features/chat/tool-details";
import { messageCard } from "@/features/chat/message-card";
import type { CardChat } from "@/features/chat/message-card";

export function withStationStarts(messages: Array<Message>): Array<Message> {
  const starts = new Set(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? (message.blocks ?? []).flatMap((block) =>
            block.type === "toolCall" &&
            block.name === "coding_job" &&
            block.arguments?.["action"] === "start"
              ? [block.id]
              : [],
          )
        : [],
    ),
  );
  const projected = messages.map((message) => {
    if (
      message.role !== "toolResult" ||
      message.toolName !== "coding_job" ||
      message.isError ||
      !message.toolCallId ||
      !starts.has(message.toolCallId)
    ) {
      return message;
    }
    try {
      const receipt: unknown = JSON.parse(message.content);
      if (
        typeof receipt === "object" &&
        receipt !== null &&
        "id" in receipt &&
        typeof receipt.id === "string" &&
        receipt.id &&
        "status" in receipt &&
        typeof receipt.status === "string"
      ) {
        return { ...message, toolDetails: { name: receipt.id } };
      }
    } catch {
      return message;
    }
    return message;
  });
  const cards = new Map<string, number>();
  projected.forEach((message, index) => {
    if (message.role === "toolResult" && message.toolName === "coding_job") {
      const job = jobOf(message);
      if (job) {
        cards.set(job.name, index);
      }
    }
  });
  const attached = new Set<string>();
  for (const message of projected) {
    if (message.role !== "user") {
      continue;
    }
    const request = parseRequestId(message.requestId ?? "");
    if (request.kind !== "station") {
      continue;
    }
    const index = cards.get(request.jobId);
    if (index === undefined) {
      continue;
    }
    const card = projected[index];
    if (!card) {
      continue;
    }
    const previous = jobOf(card)?.report;
    projected[index] = {
      ...card,
      toolDetails: {
        name: request.jobId,
        report: [previous, message.content].filter(Boolean).join("\n\n"),
      },
    };
    attached.add(message.id);
  }
  return projected.flatMap((message) => {
    if (attached.has(message.id)) {
      return [];
    }
    const request = parseRequestId(message.requestId ?? "");
    return message.role === "user" && request.kind === "station"
      ? [
          {
            ...message,
            role: "event",
            kind: "station-result",
            origin: { kind: "coding", name: request.jobId },
          },
        ]
      : [message];
  });
}

const reportDetails = jobDetails.extend({ report: z.string().optional() });

export function jobOf(message: Message) {
  const kind =
    message.toolName === "coding_job"
      ? "coding"
      : JOB_KIND_NAMES.find(
          (each) => JOB_KINDS[each].tool === message.toolName,
        );

  const details =
    kind &&
    toolDetailsOf(message, reportDetails, JOB_KINDS[kind].tool, "coding_job");

  return kind && details
    ? {
        kind,
        name: details.name,
        status: details.status,
        report: details.report,
      }
    : null;
}

export function JobStatus({ status }: { status: string | undefined }) {
  if (status === undefined) {
    return <span className="text-xs text-muted-foreground">Unavailable</span>;
  }

  return status === "working" ? (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      <Spinner className="size-3" />
      Working
    </span>
  ) : (
    <span className="text-xs text-muted-foreground">
      {status === "question"
        ? "Needs an answer"
        : status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

function JobCard({
  job,
  chat,
}: {
  job: JobRef & { status?: string | undefined };
  chat: CardChat;
}) {
  const { icon: Icon, label } = JOB_KINDS[job.kind];
  const status = chat.jobStatus(job);

  return (
    <button
      type="button"
      className="flex w-full max-w-sm items-center gap-3 rounded-xl border p-3 text-left hover:bg-muted/50"
      onClick={() => chat.onOpenJob(job)}
    >
      <Icon className="size-4 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium">{job.name}</span>
        <span className="text-xs text-muted-foreground">{label}</span>
      </span>
      <JobStatus status={status} />
    </button>
  );
}

function StationReport({ text }: { text: string }) {
  return <Reply source={text} />;
}

export const stationReportEvent = messageCard(
  (message) =>
    message.kind === "station-result"
      ? { text: message.content, name: message.origin?.name }
      : null,
  ({ result }) => (
    <div>
      <p className="text-xs text-muted-foreground">
        Coding job · {result.name}
      </p>
      <StationReport text={result.text} />
    </div>
  ),
);

export const jobResult = messageCard(jobOf, ({ result, chat }) => (
  <div>
    <JobCard job={result} chat={chat} />
    {result.report && <StationReport text={result.report} />}
  </div>
));

function failureOf({ kind, origin, content }: Message) {
  return kind === JOB_FAILURE_EVENT && isJobKind(origin?.kind) && origin?.name
    ? { job: { kind: origin.kind, name: origin.name }, text: content }
    : null;
}

export const jobFailureEvent = messageCard(failureOf, ({ result, chat }) => {
  const { icon: Icon } = JOB_KINDS[result.job.kind];

  return (
    <button
      type="button"
      className="flex w-full max-w-sm items-center gap-3 rounded-xl border p-3 text-left hover:bg-muted/50"
      onClick={() => chat.onOpenJob(result.job)}
    >
      <Icon className="size-4 shrink-0 text-destructive" />
      <span className="min-w-0 flex-1 text-sm first-letter:uppercase">
        {result.text}
      </span>
    </button>
  );
});
