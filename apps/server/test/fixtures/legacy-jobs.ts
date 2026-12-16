import { Type } from "@earendil-works/pi-ai";
import {
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
} from "@earendil-works/pi-durable";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";

export type LegacyKind = "coding" | "desktop";

export const legacyJobsDoc = (kind: LegacyKind) =>
  defineDoc<{
    jobs: Record<
      string,
      { conversationId: ConversationId; reported: Array<EntryId> }
    >;
  }>({
    kind: `crumble.${kind}-jobs`,
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ jobs: {} }),
  });

const completed = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;

const aborted = {
  status: "terminal",
  outcome: { status: "aborted" },
} as const;

export function legacyJobs(kind: LegacyKind) {
  const Jobs = legacyJobsDoc(kind);

  const Anchor = defineTask<null, { phase: "done" }, null>({
    name: `crumble.${kind}-job-anchor`,
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: (_task, runtime, context) =>
        runtime.commit(() => completed, context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => aborted, context),
  });

  const Reporter = defineTask<
    { conversationId: ConversationId; message: string; followUp: boolean },
    { phase: "deliver" } | { phase: "report" },
    null
  >({
    name: `crumble.${kind}-job-reporter`,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const job = await runtime.conversation(
          task.input.conversationId,
          context,
        );
        if (!job) {
          throw new Error("The job has no conversation");
        }
        const submission = await job.submit(
          {
            type: "input",
            content: task.input.message,
            whenBusy: task.input.followUp ? "followUp" : "steer",
            requestId: `${kind}-job:${task.id}`,
          },
          context,
        );
        await submission.wait(context);
        await runtime.commit(
          () => ({ status: "running", checkpoint: { phase: "report" } }),
          context,
        );
      },
      report: (_task, runtime, context) =>
        runtime.commit(() => completed, context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => aborted, context),
  });

  const tool = defineTool({
    name: kind,
    description: `Run ${kind} jobs.`,
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("send")]),
      name: Type.String(),
      message: Type.String(),
      followUp: Type.Optional(Type.Boolean()),
    }),
    replay: "unsafe",
    execute: async ({ action, name, message, followUp }, api, context) => {
      const result = await api.commit(async (tx) => {
        const state = await tx.doc(Jobs);
        const background = {
          ownership: { kind: "conversation" },
          background: true,
        } as const;

        if (action === "start") {
          const anchor = await tx.createTask(Anchor, null, background);
          const job = await tx.createConversation({
            ownership: { kind: "task", taskId: anchor },
          });
          await configure(tx, job.id, {
            instructions: `You are the ${kind} job "${name}".`,
          });
          state.jobs[name] = { conversationId: job.id, reported: [] };
        }
        const target = state.jobs[name];

        if (!target) {
          return `No job named ${name}.`;
        }
        await tx.createTask(
          Reporter,
          {
            conversationId: target.conversationId,
            message,
            followUp: followUp === true,
          },
          background,
        );

        return action === "send" ? `Sent to ${name}.` : `Started ${name}.`;
      }, context);

      return { output: [{ type: "text" as const, text: result }] };
    },
  });

  return defineExtension({
    name: `${kind}-job`,
    tasks: [Anchor, Reporter],
    tools: [tool],
  });
}
