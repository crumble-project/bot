import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Message } from "@/features/chat/api";
import type { CardChat } from "@/features/chat/message-card";
import { jobsQuery } from "./api";
import type { Job } from "./api";
import { jobQuestionEvent } from "./job-question";

const message: Message = {
  id: "question:1",
  entryId: "question:1",
  role: "event",
  kind: "job-question",
  content: "Which approach?",
  replyReferences: [],
  jobQuestion: { id: "q1", kind: "coding", job: "builder" },
};

const chat: CardChat = {
  botId: "bot",
  botName: "Ada",
  attachmentPath: () => "",
  jobStatus: () => undefined,
  onOpenJob: () => {},
};

function render(jobs: Array<Job>) {
  const client = new QueryClient();
  client.setQueryData(jobsQuery("bot", "coding").queryKey, jobs);
  const card = jobQuestionEvent(message)!;

  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>{card(chat)}</QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

test("an old question is unavailable when its job no longer exists", () => {
  const markup = render([]);

  expect(markup).toContain("Unavailable");
  expect(markup).not.toContain("Answered");
  expect(markup).not.toContain("<form");
});

test("a live waiting job retains its answer controls", () => {
  const markup = render([
    {
      name: "builder",
      conversationId: "coding:builder",
      status: "idle",
      question: {
        id: "q1",
        text: "Which approach?",
        askedAt: 1,
        options: ["First", "Second"],
      },
    },
  ]);

  expect(markup).toContain("<form");
  expect(markup).toContain("First");
  expect(markup).toContain("Second");
  expect(markup).toContain('aria-label="Answer"');
  expect(markup).not.toContain("Answered");
});
