import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { JsonValue, Context } from "@earendil-works/chord";
import { z } from "zod";
import { MAX_MESSAGE_CHARS } from "../shared/limits";
import type { Agent } from "../contract/agents";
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
      model: string;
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
export function stationTools(
  agentId: string,
  io: StationToolIO,
  chatModel: Pick<Agent, "provider" | "model">,
) {
  const tool = defineTool({
    name: "coding_job",
    description:
      "Start, inspect, stop a coding job, or answer its question as its reporter. Start requires an explicit GitHub owner/repo. Omit ref to use the repository's default branch; name a branch only when the owner asked for a specific one. Crumble uses your bot's configured chat model, which must be served through Soma. Send only the bounded task prompt. Job IDs come from start; question IDs come from status. Answer with text.",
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
      const modelError =
        "No coding job started: choose a Soma chat model in this bot's settings. Coding jobs require the bot's exact model to be available through Soma.";
      if (chatModel.provider !== SOMA_PROVIDER) {
        throw new Error(modelError);
      }
      try {
        await api.models.refresh({
          providers: [SOMA_PROVIDER],
          ...(context.abortSignal && { signal: context.abortSignal }),
        });
      } catch {
        context.abortSignal?.throwIfAborted();
        throw new Error(
          "No coding job started: Crumble could not check the bot's model through Soma. Check the Soma connection in Settings > Providers and try again.",
        );
      }
      const models = api.models.getModels(SOMA_PROVIDER);
      if (
        !models.some(
          (m) => m.provider === SOMA_PROVIDER && m.id === chatModel.model,
        )
      ) {
        throw new Error(modelError);
      }
      const reporter = await io.reporter(api, caller);
      context.abortSignal?.throwIfAborted();
      return output(
        await io.start(
          {
            ...parsed,
            model: chatModel.model,
            id: stationJobId(agentId, caller.taskId),
            reporter,
          },
          caller,
        ),
      );
    },
  });
  return defineExtension({ name: "station-coding-jobs", tools: [tool] });
}
