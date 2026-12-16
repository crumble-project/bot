import { Predicate } from "effect";
import type { z } from "zod";
import type { chatSnapshotResponse } from "../contract/api-responses";
import {
  HISTORY_READ_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "../contract/tools";
import type { TranscriptMessage } from "../transcript/transcript";

export type Working = z.infer<typeof chatSnapshotResponse>["working"];

const searching = new Set([
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
  HISTORY_SEARCH_TOOL_NAME,
  HISTORY_READ_TOOL_NAME,
]);

type ToolCall = { name?: string | undefined; arguments: unknown };

const isMemoryEdit = (call: ToolCall) =>
  (call.name === "write_file" || call.name === "edit_file") &&
  Predicate.hasProperty(call.arguments, "path") &&
  call.arguments.path === "MEMORY.md";

function callsWorking(calls: ReadonlyArray<ToolCall>): Working {
  if (calls.some((call) => searching.has(call.name ?? ""))) {
    return "searching";
  }

  if (calls.some(isMemoryEdit)) {
    return "remembering";
  }

  return calls.length ? "tinkering" : "thinking";
}

export type ToolActivity = { name: string; args: unknown };

export function activityWorking(activity: {
  text: string;
  tools: ReadonlyArray<ToolActivity>;
  struggling: boolean;
}): Working {
  if (activity.text.trim()) {
    return "writing";
  }

  if (activity.struggling) {
    return "struggling";
  }

  return callsWorking(
    activity.tools.map((tool) => ({ name: tool.name, arguments: tool.args })),
  );
}

export function workingOf(
  status: "idle" | "running" | "failed",
  partial: string,
  messages: Array<TranscriptMessage>,
): Working {
  if (status === "failed") {
    return "failed";
  }

  if (status !== "running") {
    return "idle";
  }

  if (partial.trim()) {
    return "writing";
  }
  const last = messages.at(-1);

  if (last?.role === "toolResult" && last.isError) {
    return "struggling";
  }

  const calls =
    last?.role === "assistant"
      ? (last.blocks ?? []).filter((block) => block.type === "toolCall")
      : [];

  return callsWorking(calls);
}
