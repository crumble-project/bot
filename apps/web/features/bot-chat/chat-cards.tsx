import { botRequestResult } from "@/features/bot-requests/bot-request-card";
import { desktopScreenshotResult } from "@/features/bot-desktop/desktop-screenshot";
import { credentialRequestResult } from "@/features/credentials/credential-request";
import { loginRequestResult } from "@/features/logins/login-request";
import type { Message } from "@/features/chat/api";
import { displayResult } from "@/features/chat/display";
import { sendFileResult } from "@/features/chat/send-file";
import type { MessageCard, CardChat } from "@/features/chat/message-card";
import { hasContent, hasText } from "@/features/chat/transcript";

const TOOL_RESULTS: Array<MessageCard> = [
  displayResult,
  sendFileResult,
  desktopScreenshotResult,
  credentialRequestResult,
  loginRequestResult,
  botRequestResult,
];

const JOB_ORIGINS: ReadonlySet<string | undefined> = new Set([
  "coding",
  "desktop",
]);

function cardOf(message: Message) {
  for (const parse of TOOL_RESULTS) {
    const card = parse(message);

    if (card) {
      return card;
    }
  }

  return null;
}

export function shownInChat(message: Message) {
  switch (message.role) {
    case "user":
      return hasContent(message) && !JOB_ORIGINS.has(message.origin?.kind);
    case "assistant":
      return hasText(message);
    case "toolResult":
      return cardOf(message) !== null;
    case "event":
      return message.content.trim() !== "";
    default:
      return false;
  }
}

export function ToolResultRow({
  message,
  chat,
}: {
  message: Message;
  chat: CardChat;
}) {
  return cardOf(message)?.(chat) ?? null;
}
