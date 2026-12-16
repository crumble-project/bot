import { expect, test } from "bun:test";
import { renderHistory } from "./history-sync";
import type { PiContextEntry } from "./history-sync";

const user = (id: number, text: string, data?: PiContextEntry["data"]) => ({
  id,
  kind: "crumble.message",
  data,
  messages: [{ role: "user" as const, content: text, timestamp: 0 }],
});

const assistant = (id: number, text: string): PiContextEntry => ({
  id,
  kind: "pi.assistant",
  messages: [
    {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "faux",
      provider: "faux",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 0,
    },
  ],
});

const axonInput = (id: number, text: string, requestId: string) =>
  user(id, text, { engine: "axon", requestId });

const axonReply = (
  id: number,
  text: string,
  requestId: string,
  axonEntryIds: Array<string>,
): PiContextEntry => ({
  id,
  kind: "crumble.axon-reply",
  data: { requestId, axonEntryIds },
  messages: assistant(id, text).messages,
});

const axonEra = [
  user(1, "already synced"),
  user(2, "Where is the tea?"),
  assistant(3, "In the cupboard."),
  axonInput(4, "answered on Axon", "r1"),
  axonReply(5, "Axon reply", "r1", ["e1", "e2"]),
  axonInput(6, "queued and stopped", "r2"),
  axonReply(7, "Stopped marker", "r2", []),
  axonInput(8, "current turn", "r3"),
];

test("a resumed session gets Pi entries and the Axon entries it doesn't hold", () => {
  const synced = renderHistory(axonEra, 1, { requestId: "r3", resumed: true });

  expect(synced.through).toBe(8);
  expect(synced.text).toContain("User: Where is the tea?");
  expect(synced.text).toContain("Assistant: In the cupboard.");
  expect(synced.text).toContain("User: queued and stopped");
  expect(synced.text).toContain("Assistant: Stopped marker");
  expect(synced.text).not.toContain("already synced");
  expect(synced.text).not.toContain("answered on Axon");
  expect(synced.text).not.toContain("Axon reply");
  expect(synced.text).not.toContain("current turn");
});

test("a fresh session gets Axon-era turns too, except the current input", () => {
  const synced = renderHistory(axonEra, undefined, {
    requestId: "r3",
    resumed: false,
  });

  expect(synced.text).toContain("User: already synced");
  expect(synced.text).toContain("User: answered on Axon");
  expect(synced.text).toContain("Assistant: Axon reply");
  expect(synced.text).toContain("User: queued and stopped");
  expect(synced.text).not.toContain("current turn");
});

test("advances the watermark without text when only the current input is new", () => {
  expect(
    renderHistory([axonInput(7, "from Axon", "r7")], 6, {
      requestId: "r7",
      resumed: true,
    }),
  ).toEqual({ text: undefined, through: 7 });
});

const anyTurn = { requestId: "none", resumed: false };

test("keeps the newest history within the byte limit and says what it cut", () => {
  const entries = Array.from({ length: 50 }, (_, index) =>
    user(index + 1, `message ${index} ${"x".repeat(100)}`),
  );

  const synced = renderHistory(entries, undefined, anyTurn, 2000);

  expect(Buffer.byteLength(synced.text ?? "")).toBeLessThanOrEqual(2000);
  expect(synced.text).toContain("message 49");
  expect(synced.text).not.toContain("message 0 ");
  expect(synced.text).toMatch(/\[\d+ earlier part\(s\) omitted/);
});

test("cuts a single oversized message from its start", () => {
  const synced = renderHistory(
    [user(1, `start ${"y".repeat(5000)} end`)],
    undefined,
    anyTurn,
    1000,
  );

  expect(Buffer.byteLength(synced.text ?? "")).toBeLessThanOrEqual(1000);
  expect(synced.text).toContain("end");
  expect(synced.text).toContain("omitted or cut");
});
