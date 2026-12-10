import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { JOB_FAILURE_EVENT } from "@crumble/server/contract/tools";
import type { Message } from "@/features/chat/api";
import type { CardChat } from "@/features/chat/message-card";
import { jobFailureEvent, jobResult, withStationStarts } from "./job-card";
import { stationTranscript } from "@crumble/server/transcript/station-test-fixture";

const failure: Message = {
  id: "a:1:0",
  entryId: "a:1",
  role: "event",
  kind: JOB_FAILURE_EVENT,
  content: "coding job builder failed: The model is down",
  replyReferences: [],
  origin: { kind: "coding", name: "builder" },
};

const chat: CardChat = {
  botId: "bot",
  botName: "Ada",
  attachmentPath: () => "",
  jobStatus: () => {},
  onOpenJob: () => {},
};

test("a Station delivery attaches its clickable PR to the start card without an owner bubble", async () => {
  const { id, messages } = await stationTranscript();
  const delivery: Message = {
    ...failure,
    role: "user",
    kind: "crumble.message",
    requestId: JSON.stringify(["owner", id, "terminal"]),
    origin: { kind: "owner" },
    content: "Parser fixed\nhttps://github.com/acme/parser/pull/42",
  };
  const projected = withStationStarts([...messages, delivery]);
  expect(
    projected.find((message) => message.id === delivery.id),
  ).toBeUndefined();
  const cards = projected.flatMap((message) => jobResult(message) ?? []);
  expect(cards).toHaveLength(1);
  const markup = renderToStaticMarkup(cards[0]!(chat));
  expect(markup).toContain("Parser fixed");
  expect(markup).toContain('href="https://github.com/acme/parser/pull/42"');
});

test("a reporter without the start card keeps an attributed standalone result", () => {
  const delivery: Message = {
    ...failure,
    role: "user",
    kind: "crumble.message",
    requestId: JSON.stringify(["owner", "job", "terminal"]),
    origin: { kind: "owner" },
    content: "Parser fixed",
  };
  const [projected] = withStationStarts([delivery]);
  expect(projected?.role).toBe("event");
  expect(projected?.origin).toEqual({ kind: "coding", name: "job" });
  expect(projected?.content).toBe("Parser fixed");
});

test("an unmatched Station receipt does not invent a start card", async () => {
  const { messages } = await stationTranscript();
  const results = messages.filter((message) => message.role === "toolResult");
  expect(results.length).toBeGreaterThan(0);
  expect(withStationStarts(results).map(jobResult)).toEqual(
    results.map(() => null),
  );
});

test("failed or malformed Station starts do not render job cards", async () => {
  const { messages } = await stationTranscript();
  for (const change of [
    { isError: true },
    { content: "not JSON" },
    { content: '{"status":"running"}' },
  ]) {
    const projected = withStationStarts(
      messages.map((message) =>
        message.role === "toolResult" ? { ...message, ...change } : message,
      ),
    );
    expect(projected.flatMap((message) => jobResult(message) ?? [])).toEqual(
      [],
    );
  }
});

test("an old working result is unavailable without a live job", () => {
  const card = jobResult({
    ...failure,
    role: "toolResult",
    kind: undefined,
    toolName: "coding",
    toolDetails: { name: "builder", status: "working" },
  })!;

  const markup = renderToStaticMarkup(card(chat));

  expect(markup).toContain("Unavailable");
  expect(markup).not.toContain("Working");
});

test("a failed job's event shows its reason", () => {
  const card = jobFailureEvent(failure)!;

  expect(renderToStaticMarkup(card(chat))).toContain(
    "coding job builder failed: The model is down",
  );
});

test("the card is only for a job's failure event", () => {
  expect(jobFailureEvent({ ...failure, kind: "reset" })).toBeNull();
  expect(
    jobFailureEvent({ ...failure, origin: { kind: "bot", name: "Ada" } }),
  ).toBeNull();
});
