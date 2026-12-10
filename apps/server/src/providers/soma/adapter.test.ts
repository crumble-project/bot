import { normalizeContext } from "@earendil-works/pi-ai";
import { expect, test } from "bun:test";
import { startScriptedSomaServer } from "../../../test/support/scripted-soma";
import { somaStreams } from "./adapter";

test("omits an empty legacy assistant reply between user messages sent to Soma", async () => {
  let sent: unknown;
  using soma = startScriptedSomaServer({
    token: "token",
    replies: [{ blocks: [{ type: "text", text: "ok" }] }],
    onStream: ({ messages }) => {
      sent = messages;
    },
  });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const streams = somaStreams({ holdsConversation: () => false });
  await streams
    .streamSimple(
      {
        api: "soma",
        provider: "soma",
        id: "local/m",
        name: "m",
        baseUrl: soma.url,
        input: ["text"],
        reasoning: false,
        contextWindow: 1000,
        maxTokens: 100,
        cost,
      },
      normalizeContext({
        messages: [
          { role: "user", content: "first", timestamp: 1 },
          {
            role: "assistant",
            api: "openai-responses",
            provider: "openai",
            model: "old",
            content: [
              {
                type: "thinking",
                thinking: "",
                thinkingSignature: '{"id":"rs_old"}',
              },
              { type: "text", text: "" },
            ],
            timestamp: 2,
            stopReason: "stop",
            usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
          },
          { role: "user", content: "next", timestamp: 3 },
        ],
      }),
      { apiKey: "token" },
    )
    .result();
  expect(sent).toEqual([
    { role: "user", blocks: [{ type: "text", text: "first" }] },
    { role: "user", blocks: [{ type: "text", text: "next" }] },
  ]);
});
