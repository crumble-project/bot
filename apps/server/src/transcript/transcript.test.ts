import { describe, expect, test } from "bun:test";
import { latestMessagePreview } from "./transcript";

describe("transcript previews", () => {
  test("chooses the latest visible text and skips structural output", () => {
    expect(
      latestMessagePreview([
        {
          id: "1",
          entryId: "a:1",
          role: "assistant",
          content: "Tool call: search",
        },
        {
          id: "2",
          entryId: "a:2",
          role: "assistant",
          content: "Earlier answer",
        },
        { id: "3", entryId: "a:3", role: "assistant", content: "Thinking" },
        {
          id: "4",
          entryId: "a:4",
          role: "user",
          content: "",
          files: [
            {
              id: "file-id",
              name: "brief.pdf",
              mimeType: "application/pdf",
              size: 12,
            },
          ],
        },
      ]),
    ).toBe("File: brief.pdf");
    expect(
      latestMessagePreview([
        {
          id: "1",
          entryId: "a:1",
          role: "assistant",
          content: "Tool call: search",
        },
        { id: "2", entryId: "a:2", role: "assistant", content: "Answer" },
      ]),
    ).toBe("Answer");
    expect(
      latestMessagePreview([
        { id: "1", entryId: "a:1", role: "user", content: "Build it" },
        {
          id: "2",
          entryId: "a:2",
          role: "toolResult",
          content: "Started demo.",
          toolName: "coding",
          toolDetails: {
            name: "demo",
            status: "working",
            conversationId: "a:3",
          },
        },
      ]),
    ).toBe("Coding job demo");
  });
});
