import { expect, test } from "bun:test";
import {
  MAX_HISTORY_BYTES,
  renderHistory,
  unconfirmedAxonInputs,
} from "./history-sync";
import type { ChatContextEntry } from "./history-sync";

const user = (id: number, text: string, data?: ChatContextEntry["data"]) => ({
  id,
  kind: "crumble.message",
  data,
  messages: [{ role: "user" as const, content: text, timestamp: 0 }],
});

const assistant = (id: number, text: string): ChatContextEntry => ({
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
): ChatContextEntry => ({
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
  const synced = renderHistory(
    axonEra,
    { after: 1 },
    { requestId: "r3", resumed: true },
  );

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
  const synced = renderHistory(
    axonEra,
    { after: undefined },
    {
      requestId: "r3",
      resumed: false,
    },
  );

  expect(synced.text).toContain("User: already synced");
  expect(synced.text).toContain("User: answered on Axon");
  expect(synced.text).toContain("Assistant: Axon reply");
  expect(synced.text).toContain("User: queued and stopped");
  expect(synced.text).not.toContain("current turn");
});

test("advances the watermark without text when only the current input is new", () => {
  expect(
    renderHistory(
      [axonInput(7, "from Axon", "r7")],
      { after: 6 },
      {
        requestId: "r7",
        resumed: true,
      },
    ),
  ).toEqual({ text: undefined, through: 7 });
});

// A crash after Axon took a steer but before its reply was saved: the steer
// has no reply in Pi, yet the resumed session already holds it.
const crashed = [
  axonInput(10, "Where is the tea?", "r1"),
  axonInput(11, "Steered in", "r2"),
  user(12, "Written by Pi"),
  axonInput(13, "Never reached Axon", "r3"),
];

test("names the Axon inputs without a reply that a resumed session may hold", () => {
  expect(
    unconfirmedAxonInputs(
      crashed,
      { after: 10 },
      { requestId: "r1", resumed: true },
    ),
  ).toEqual([
    { id: 11, requestId: "r2" },
    { id: 13, requestId: "r3" },
  ]);
  expect(
    unconfirmedAxonInputs(
      crashed,
      { after: undefined },
      { requestId: "r1", resumed: false },
    ),
  ).toEqual([]);
});

test("leaves out an input Axon holds and keeps the rest", () => {
  const synced = renderHistory(
    crashed,
    { after: 10 },
    { requestId: "r1", resumed: true, inAxon: new Set(["r2"]) },
  );

  expect(synced.through).toBe(13);
  expect(synced.text).not.toContain("Steered in");
  expect(synced.text).toContain("User: Written by Pi");
  expect(synced.text).toContain("User: Never reached Axon");
});

test("a fresh session gets every input, whatever an old session held", () => {
  const synced = renderHistory(
    crashed,
    { after: undefined },
    { requestId: "r1", resumed: false, inAxon: new Set(["r2"]) },
  );

  expect(synced.text).toContain("User: Steered in");
});

test("renders only the entries up to a bound", () => {
  const synced = renderHistory(crashed, { after: 10, upTo: 12 }, anyTurn);

  expect(synced.through).toBe(12);
  expect(synced.text).toContain("Written by Pi");
  expect(synced.text).not.toContain("Never reached Axon");
});

const axonTool = (id: number, text: string, requestId: string) => ({
  ...assistant(id, text),
  kind: "crumble.axon-tool",
  data: { requestId },
});

test("a tool entry is held or shown with the turn that owns it", () => {
  const entries = [
    ...axonEra,
    axonTool(9, "ran for answered", "r1"),
    axonTool(10, "ran for stopped", "r2"),
    axonTool(11, "ran for current", "r3"),
    axonTool(12, "ran for steered", "r4"),
  ];
  const resumed = renderHistory(
    entries,
    { after: 1 },
    { requestId: "r3", resumed: true, inAxon: new Set(["r4"]) },
  );

  expect(resumed.text).not.toContain("ran for answered");
  expect(resumed.text).toContain("ran for stopped");
  expect(resumed.text).not.toContain("ran for current");
  expect(resumed.text).not.toContain("ran for steered");

  const fresh = renderHistory(
    entries,
    { after: undefined },
    { requestId: "r3", resumed: false },
  );

  expect(fresh.text).toContain("ran for answered");
  expect(fresh.text).toContain("ran for steered");
  expect(fresh.text).not.toContain("ran for current");
  expect(
    unconfirmedAxonInputs(
      entries,
      { after: 8 },
      {
        requestId: "r3",
        resumed: true,
      },
    ),
  ).toEqual([]);
});

const anyTurn = { requestId: "none", resumed: false };

test("keeps the newest history within the byte limit and says what it cut", () => {
  const entries = Array.from({ length: 50 }, (_, index) =>
    user(index + 1, `message ${index} ${"x".repeat(100)}`),
  );

  const synced = renderHistory(entries, { after: undefined }, anyTurn, 2000);

  expect(Buffer.byteLength(synced.text ?? "")).toBeLessThanOrEqual(2000);
  expect(synced.text).toContain("message 49");
  expect(synced.text).not.toContain("message 0 ");
  expect(synced.text).toMatch(/\[\d+ earlier part\(s\) omitted/);
});

test("cuts a single oversized message from its start", () => {
  const synced = renderHistory(
    [user(1, `start ${"y".repeat(5000)} end`)],
    { after: undefined },
    anyTurn,
    1000,
  );

  expect(Buffer.byteLength(synced.text ?? "")).toBeLessThanOrEqual(1000);
  expect(synced.text).toContain("end");
  expect(synced.text).toContain("omitted or cut");
});

test("a cut through multi-byte characters stays within 1 MiB and starts on a whole character", () => {
  const synced = renderHistory(
    [user(1, "older"), user(2, "\u{1F600}".repeat(270_000))],
    { after: undefined },
    anyTurn,
  );
  const text = synced.text ?? "";

  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_HISTORY_BYTES);
  expect(text).not.toContain("�");
  expect(text.endsWith("\u{1F600}")).toBe(true);
  expect(text).toContain("[2 earlier part(s) omitted or cut");
});
