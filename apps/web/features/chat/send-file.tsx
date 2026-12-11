import { Message, MessageContent } from "@/components/ui/message";
import { Reply } from "@/components/markdown";
import { agentPath } from "@/features/bots/api";
import { sendFileDetails } from "@crumble/server/contract/tool-details";
import { SEND_FILE_TOOL } from "@crumble/server/contract/tools";
import { messageCard } from "./message-card";
import { toolDetailsOf } from "./tool-details";
import { Attachments } from "./transcript";

export const sendFileResult = messageCard(
  (message) => toolDetailsOf(message, sendFileDetails, SEND_FILE_TOOL),
  ({ result, chat }) => (
    <Message align="start">
      <MessageContent>
        <Attachments
          message={{ files: [result] }}
          filePath={(id) =>
            `${agentPath(chat.botId)}/files/${encodeURIComponent(id)}`
          }
          align="start"
        />
        {result.caption && <Reply source={result.caption} />}
      </MessageContent>
    </Message>
  ),
);
