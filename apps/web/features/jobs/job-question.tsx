import { IconMessageQuestion } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { SettledCard } from "@/components/request-card";
import { messageCard } from "@/features/chat/message-card";
import { JobQuestionAnswer } from "./job-question-answer";
import { jobsQuery } from "./api";
import type { Job } from "./api";

function JobQuestionCard({
  botId,
  question,
  text,
}: {
  botId: string;
  question: { id: string; job: string };
  text: string;
}) {
  const waitingIn = (jobs: Array<Job>) =>
    jobs.find((job) => job.question?.id === question.id)?.question;

  const { data, isPending } = useQuery(jobsQuery(botId, "coding"));
  const current = data?.find((job) => job.name === question.job);
  const waiting = data && waitingIn(data);

  if (waiting) {
    return (
      <JobQuestionAnswer botId={botId} job={question.job} question={waiting} />
    );
  }

  return (
    <SettledCard
      icon={IconMessageQuestion}
      title={text}
      outcome={isPending ? "Loading…" : current ? "Answered" : "Unavailable"}
    />
  );
}

export const jobQuestionEvent = messageCard(
  ({ kind, jobQuestion, content }) =>
    kind === "job-question" && jobQuestion
      ? { question: jobQuestion, text: content }
      : null,
  ({ result, chat }) => <JobQuestionCard botId={chat.botId} {...result} />,
);
