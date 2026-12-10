import { Type } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  LiveDoc,
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
} from "@earendil-works/pi-durable";
import type {
  Agent,
  ConversationId,
  EntryId,
  Harness,
  ModelRef,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { errorText } from "../shared/errors";
import { JOB_KINDS } from "../shared/job-kinds";
import type { JobKindName } from "../shared/job-kinds";
import { MAX_MESSAGE_CHARS } from "../shared/limits";

const JOB_NAME = "^[a-z0-9][a-z0-9-]{0,39}$";

export type JobSpec = {
  kind: JobKindName;
  description: string;
  instructions: (name: string) => string;
  tools: (agent: Agent) => ReadonlyArray<ToolRegistration>;
  model?: ModelRef | undefined;
  exclusive?: boolean;
};

export type JobHost = {
  report: (name: string, text: string, taskId: number) => Promise<void>;
  settled: () => void;
  working?: () => Promise<() => void>;
};

type Job = { conversationId: ConversationId; reported: Array<EntryId> };

type JobsDoc = { jobs: Record<string, Job> };

const jobsDoc = (kind: JobKindName) =>
  defineDoc<JobsDoc>({
    kind: `crumble.${kind}-jobs`,
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ jobs: {} }),
  });

const JOB_DOCS = {
  coding: jobsDoc("coding"),
  desktop: jobsDoc("desktop"),
} satisfies Record<JobKindName, ReturnType<typeof jobsDoc>>;

const jobOf = (jobs: Readonly<Record<string, Job>>, name: string) =>
  Object.hasOwn(jobs, name) ? jobs[name] : undefined;

const textOf = (message: Message | undefined) =>
  message?.role === "assistant"
    ? message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("")
    : "";

const reply = (text: string, card?: string) => ({
  output: [{ type: "text" as const, text }],
  ...(card !== undefined && { details: { name: card } }),
});

const reportNext = (text?: string) =>
  ({
    status: "running",
    checkpoint: {
      phase: "report",
      ...(text !== undefined && { report: text }),
    },
  }) as const;

const anchorTask = (kind: JobKindName) =>
  defineTask<null, { phase: "done" }, null>({
    name: `crumble.${kind}-job-anchor`,
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: (_anchor, runtime, context) =>
        runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: null },
          }),
          context,
        ),
    },
    abort: (_anchor, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  });

type ReporterInput = {
  name: string;
  conversationId: ConversationId;
  message: string;
  followUp: boolean;
};

type ReporterState =
  | { phase: "deliver" }
  | { phase: "report"; report?: string };

export function defineJobs(spec: JobSpec, host: JobHost) {
  const { kind } = spec;
  const label = JOB_KINDS[kind].label;
  const Jobs = JOB_DOCS[kind];
  const Anchor = anchorTask(kind);

  const Reporter = defineTask<ReporterInput, ReporterState, null>({
    name: `crumble.${kind}-job-reporter`,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const { name, conversationId, message, followUp } = reporter.input;
        const job = await runtime.conversation(conversationId, context);

        if (!job) {
          throw new Error(`The ${label} ${name} has no conversation`);
        }

        let release: (() => void) | undefined;

        try {
          release = await host.working?.();
        } catch (error) {
          await runtime.commit(
            () =>
              reportNext(
                `[${label} ${name} could not start: ${errorText(error)}]`,
              ),
            context,
          );

          return;
        }
        const settled = await job
          .submit(
            {
              type: "input",
              content: message,
              whenBusy: followUp ? "followUp" : "steer",
              requestId: `${kind}-job:${reporter.id}`,
            },
            context,
          )
          .then((submission) => submission.wait(context))
          .finally(() => release?.());

        await runtime.commit(async (tx) => {
          if (settled.status === "unanswered") {
            return reportNext(
              settled.reason === "aborted"
                ? undefined
                : `[${label} ${name} failed: ${settled.reason}]`,
            );
          }

          if (settled.type !== "input") {
            return reportNext();
          }
          const state = jobOf((await tx.doc(Jobs)).jobs, name);

          if (!state || state.reported.includes(settled.answer)) {
            return reportNext();
          }
          state.reported.push(settled.answer);
          const answer = (await tx.entry(AssistantEntry, settled.answer))
            ?.model?.[0];

          return reportNext(`[${label} ${name} reported]\n${textOf(answer)}`);
        }, context);
      },
      report: async (reporter, runtime, context) => {
        const text =
          reporter.state.checkpoint.phase === "report"
            ? reporter.state.checkpoint.report
            : undefined;

        if (text !== undefined) {
          await host.report(reporter.input.name, text, Number(reporter.id));
        }
        host.settled();
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: null },
          }),
          context,
        );
      },
    },
    abort: (_reporter, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  });

  const tool = defineTool({
    name: JOB_KINDS[kind].toolName,
    description: spec.description,
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("start"),
        Type.Literal("send"),
        Type.Literal("stop"),
        Type.Literal("status"),
      ]),
      name: Type.Optional(Type.String({ pattern: JOB_NAME })),
      message: Type.Optional(
        Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }),
      ),
      followUp: Type.Optional(Type.Boolean()),
    }),
    replay: "unsafe",
    execute: async ({ action, name, message, followUp }, api, context) => {
      const jobs = (await api.snapshot(Jobs, context))?.jobs ?? {};

      if (action === "status") {
        const names = name === undefined ? Object.keys(jobs) : [name];
        const lines: Array<string> = [];

        for (const each of names) {
          const found = jobOf(jobs, each);

          if (found) {
            const live = await api.snapshot(
              LiveDoc,
              found.conversationId,
              context,
            );
            lines.push(`${each}: ${live?.run ? "working" : "idle"}`);
          }
        }

        return reply(lines.length ? lines.join("\n") : `No ${label}s.`);
      }

      if (name === undefined || !new RegExp(JOB_NAME).test(name)) {
        return reply(
          `${action} needs a name of lowercase letters, digits, and hyphens.`,
        );
      }
      const existing = jobOf(jobs, name);

      if (action !== "start" && !existing) {
        return reply(`No ${label} named ${name}.`);
      }

      if (action === "stop") {
        if (existing) {
          const job = await api.conversation(existing.conversationId, context);
          await job?.abort(context);
        }

        return reply(`Stopped ${name}.`);
      }

      if (message === undefined) {
        return reply(`${action} needs a message.`);
      }
      const agent = await api.agent(context);
      const tools = spec.tools(agent);

      if (spec.exclusive) {
        for (const [other, job] of Object.entries(jobs)) {
          const live = await api.snapshot(LiveDoc, job.conversationId, context);

          if (other !== name && live?.run) {
            return reply(
              `Only one ${label} works at a time, and ${other} is working. Wait for its report or stop it.`,
            );
          }
        }
      }

      const result = await api.commit(async (tx) => {
        const state = await tx.doc(Jobs);
        const background = {
          ownership: { kind: "conversation" },
          background: true,
        } as const;

        if (action === "start") {
          if (jobOf(state.jobs, name)) {
            return `${name} already exists; use send.`;
          }
          const anchor = await tx.createTask(Anchor, null, background);
          const job = await tx.createConversation({
            ownership: { kind: "task", taskId: anchor },
          });
          await configure(tx, job.id, {
            tools,
            modelTools: tools,
            ...(spec.model && { model: spec.model }),
            instructions: [agent.instructions, spec.instructions(name)]
              .filter(Boolean)
              .join("\n\n"),
          });
          state.jobs[name] = { conversationId: job.id, reported: [] };
        }
        const target = jobOf(state.jobs, name);

        if (!target) {
          return `No ${label} named ${name}.`;
        }
        await tx.createTask(
          Reporter,
          {
            name,
            conversationId: target.conversationId,
            message,
            followUp: action === "send" && followUp === true,
          },
          background,
        );

        return action === "send" ? `Sent to ${name}.` : `Started ${name}.`;
      }, context);

      return reply(result, name);
    },
  });

  return defineExtension({
    name: JOB_KINDS[kind].extension,
    tasks: [Anchor, Reporter],
    tools: [tool],
  });
}

export async function listJobs(harness: Harness, kind: JobKindName) {
  const jobs =
    (await harness.snapshot(JOB_DOCS[kind], BACKGROUND_CONTEXT))?.jobs ?? {};

  return Promise.all(
    Object.entries(jobs).map(async ([name, job]) => {
      const live = await harness.snapshot(
        LiveDoc,
        job.conversationId,
        BACKGROUND_CONTEXT,
      );

      return {
        name,
        conversationId: job.conversationId,
        status: live?.run ? ("working" as const) : ("idle" as const),
      };
    }),
  );
}

export const agentTools = (agent: Agent, names: ReadonlySet<string>) =>
  [
    ...new Map(
      [...agent.tools, ...agent.callable].map((tool) => [tool.name, tool]),
    ).values(),
  ].filter((tool) => names.has(tool.name));
