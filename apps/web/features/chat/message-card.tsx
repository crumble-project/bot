import type { ComponentType, ReactNode } from "react";
import type { Message } from "./api";

export type CardChat = {
  botId: string;
  botName: string;
  attachmentPath: (entryId: string, index: number) => string;
};

export type MessageCard = (
  message: Message,
) => ((chat: CardChat) => ReactNode) | null;

export const messageCard =
  <T,>(
    parse: (message: Message) => T | null,
    Card: ComponentType<{ result: T; chat: CardChat }>,
  ): MessageCard =>
  (message) => {
    const result = parse(message);

    return result === null
      ? null
      : (chat) => <Card result={result} chat={chat} />;
  };
