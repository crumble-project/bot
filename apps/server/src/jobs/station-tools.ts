import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { JsonValue, Context } from "@earendil-works/chord";
import { z } from "zod";
import { MAX_MESSAGE_CHARS } from "../shared/limits";
import { SOMA_PROVIDER } from "../providers/soma/adapter";
import type { StationAnswerInput } from "./station-client";
const text = z.string().trim().min(1);
const repositoryPart = text.regex(/^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/);
const input = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("start"),
    owner: repositoryPart,
    repo: repositoryPart,
    prompt: text.max(MAX_MESSAGE_CHARS),
    model: text,
    ref: text.optional(),
  }),
  z.strictObject({ action: z.literal("status"), id: text }),
  z.strictObject({ action: z.literal("stop"), id: text }),
  z.strictObject({
    action: z.literal("answer"),
    id: text,
    question_id: text,
    text,
  }),
]);
export type StationToolInput = z.infer<typeof input>;
export type StationToolCaller = {
  agentId: string;
  taskId: string;
  conversationId: string;
  context: Context;
};
export type StationReporter = { agentId: string; executionId: string };
export type StationToolIO = {
  reporter: (
    api: ToolExecutionApi,
    caller: StationToolCaller,
  ) => Promise<StationReporter | undefined>;
  start: (
    input: Extract<StationToolInput, { action: "start" }> & {
      id: string;
      reporter: StationReporter | undefined;
    },
    caller: StationToolCaller,
  ) => Promise<JsonValue>;
  status: (id: string, caller: StationToolCaller) => Promise<JsonValue>;
  stop: (id: string, caller: StationToolCaller) => Promise<JsonValue>;
  answer: (
    input: StationAnswerInput & { action: "answer"; id: string },
    caller: StationToolCaller,
  ) => Promise<JsonValue>;
};
export const stationJobId = (agentId: string, taskId: string) =>
  createHash("sha256")
    .update(JSON.stringify([agentId, taskId]))
    .digest("hex");
const output = (value: JsonValue) => ({
  output: [{ type: "text" as const, text: JSON.stringify(value) }],
});
export function stationTools(agentId: string, io: StationToolIO) {
  const tool = defineTool({
    name: "coding_job",
    description:
      "Start, inspect, stop a coding job, or answer its question as its reporter. Start requires an explicit GitHub owner/repo and exact canonical Soma model ID from discovered models, never an alias. Send only the bounded task prompt. Job IDs come from start; question IDs come from status. Answer with text.",
    parameters: Type.Unsafe<StationToolInput>(z.toJSONSchema(input)),
    replay: "safe",
    execute: async (args, api, context) => {
      context.abortSignal?.throwIfAborted();
      const parsed = input.parse(args);
      const caller = {
        agentId,
        taskId: String(api.taskId),
        conversationId: String(api.conversationId),
        context,
      };
      if (parsed.action !== "start") {
        return output(
          await (parsed.action === "answer"
            ? io.answer(parsed, caller)
            : io[parsed.action](parsed.id, caller)),
        );
      }
      await api.models.refresh({
        providers: [SOMA_PROVIDER],
        ...(context.abortSignal && { signal: context.abortSignal }),
      });
      const models = api.models.getModels(SOMA_PROVIDER);
      if (
        !models.some(
          (m) => m.provider === SOMA_PROVIDER && m.id === parsed.model,
        )
      ) {
        throw new Error(
          "Choose an exact canonical Soma model ID from discovered models",
        );
      }
      const reporter = await io.reporter(api, caller);
      context.abortSignal?.throwIfAborted();
      return output(
        await io.start(
          { ...parsed, id: stationJobId(agentId, caller.taskId), reporter },
          caller,
        ),
      );
    },
  });
  return defineExtension({ name: "station-coding-jobs", tools: [tool] });
}
