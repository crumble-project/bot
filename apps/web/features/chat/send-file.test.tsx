import { expect, test } from "bun:test";
import { shownInChat } from "@/features/bot-chat/chat-cards";
import type { Message } from "./api";
import { SEND_FILE_TOOL } from "@crumble/server/contract/tools";
import { sendFileResult } from "./send-file";

const details = {
  id: "file/1",
  name: "photo.png",
  mimeType: "image/png",
  size: 5,
  caption: "Here is the photo.",
};

const sent: Message = {
  id: "sent:1",
  entryId: "sent:1",
  role: "toolResult",
  toolName: SEND_FILE_TOOL,
  content: "File sent.",
  toolDetails: details,
};

test("only successful send_file results with flat file details appear in chat", () => {
  expect(shownInChat(sent)).toBe(true);
  expect(shownInChat({ ...sent, isError: true })).toBe(false);
  expect(shownInChat({ ...sent, toolName: "read" })).toBe(false);
  expect(sendFileResult({ ...sent, role: "assistant" })).toBeNull();
  for (const toolDetails of [
    undefined,
    { file: sent.toolDetails },
    { id: "file" },
    { ...details, size: -1 },
  ]) {
    expect(shownInChat({ ...sent, toolDetails })).toBe(false);
  }
});
