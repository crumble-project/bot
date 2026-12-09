import type { PreparedInput } from "../bots/runtime";
import { InvalidInput } from "../shared/errors";
import { MESSAGE_PREVIEW_CHARS } from "../shared/limits";
import type { TranscriptMessage } from "../transcript/transcript";

const REPLY_NEIGHBOURS = 2;
const TARGET_CHARS = 6000;
const NEIGHBOUR_CHARS = 1500;
const MAX_QUOTED_JSON = 12_000;

type Quote = { id: string; role: string; content: string };

function trimQuoted(quoted: Array<Quote>) {
  while (JSON.stringify(quoted).length > MAX_QUOTED_JSON) {
    const longest = quoted.reduce((a, b) =>
      b.content.length > a.content.length ? b : a,
    );

    if (longest.content.length <= 80) {
      break;
    }
    longest.content = longest.content.slice(0, longest.content.length - 200);
  }
}

export function replyInput(
  nearby: Array<TranscriptMessage>,
  replyTo: string,
  content: string,
): PreparedInput {
  const rows = nearby.filter(
    (message) => message.role === "user" || message.role === "assistant",
  );
  const at = rows.findIndex((message) => message.entryId === replyTo);
  const target = rows[at];

  if (!target) {
    throw new InvalidInput({ message: "Reply target not found" });
  }

  const quoted = rows
    .slice(Math.max(0, at - REPLY_NEIGHBOURS), at + REPLY_NEIGHBOURS + 1)
    .map((message) => ({
      id: message.entryId,
      role: message.role,
      content: message.content.slice(
        0,
        message === target ? TARGET_CHARS : NEIGHBOUR_CHARS,
      ),
    }));

  trimQuoted(quoted);

  return {
    modelContent: `<reply_context>\n${JSON.stringify(quoted)}\n</reply_context>\n\n${content}`,
    data: {
      text: content,
      replyTo,
      replyPreview: target.content.slice(0, MESSAGE_PREVIEW_CHARS),
      contextEntryIds: [...new Set(quoted.map((item) => item.id))],
    },
  };
}
