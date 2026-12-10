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
  ConversationId,
  EntryId,
  Harness,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { BotNeeds } from "../bot-ports/bot-needs";
import { AgentRepository } from "../bot-store/agent-repository";
import { Bots } from "../bots/bots";
import { BotRuntime } from "../bots/runtime";
import { logged } from "../shared/app-errors";
import {
  CODING_TOOL_NAME,
  SKILL_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "../contract/tools";
import { JOB_KINDS } from "../shared/job-kinds";
import { MAX_MESSAGE_CHARS } from "../shared/limits";
import { jobReportRequest } from "../shared/request-ids";
import { BotWorkspaces } from "../workspaces/workspace";
import { WORKSPACE_PATH } from "../../workspace-image/guest";

const JOB_NAME = "^[a-z0-9][a-z0-9-]{0,39}$";

const JOB_TOOLS = new Set([
  ...(CodingTools.tools ?? []).map((tool) => tool.name),
  SKILL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
]);

const DESCRIPTION = [
  `Run coding jobs: background agents with their own read, write, edit, and bash in your workspace (${WORKSPACE_PATH}).`,
  "Do coding work yourself with those tools. Start a job only for work that runs beside you: several tasks at once, or a task that would block this chat for long.",
  "Actions: start (name: lowercase letters, digits, and hyphens; message: the whole task, since the job sees your standing instructions, memory, and skills but not this chat), send (name, message; followUp: true queues it after the current answer instead of steering), stop (name: aborts its current work), status (name, or all jobs without one).",
  "Jobs keep working after your turn ends. Each answer arrives later as a message from the job; then tell the owner the outcome. Do not wait or poll for it.",
].join(" ");

const jobInstructions = (name: string) =>
  [
    `You are the coding job "${name}" of the bot described above, not the bot itself. Do the task you are given with your read, write, edit, and bash tools in ${WORKSPACE_PATH}, a persistent workspace the bot and its earlier jobs also use.`,
    "You cannot ask anyone a question. Work from the task, the repository's own instructions, and your skills. When only the owner can decide something, finish what does not depend on it and say what you need in your report.",
    "Verify your work by running it. Finish with a short report: what you did, what you verified, and what is left.",
  ].join(" ");

type Job = { conversationId: ConversationId; reported: Array<EntryId> };

const CodingJobs = defineDoc<{ jobs: Record<string, Job> }>({
  kind: "crumble.coding-jobs",
  version: 1,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ jobs: {} }),
});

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

const Anchor = defineTask<null, { phase: "done" }, null>({
  name: "crumble.coding-job-anchor",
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

export type JobHost = {
  report: (name: string, text: string, taskId: number) => Promise<void>;
  settled: () => void;
};

export function codingJobs({ report, settled }: JobHost) {
  const Reporter = defineTask<ReporterInput, ReporterState, null>({
    name: "crumble.coding-job-reporter",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (reporter, runtime, context) => {
        const { name, conversationId, message, followUp } = reporter.input;
        const job = await runtime.conversation(conversationId, context);

        if (!job) {
          throw new Error(`Coding job ${name} has no conversation`);
        }

        const submission = await job.submit(
          {
            type: "input",
            content: message,
            whenBusy: followUp ? "followUp" : "steer",
            requestId: `coding-job:${reporter.id}`,
          },
          context,
        );
        const settled = await submission.wait(context);

        await runtime.commit(async (tx) => {
          if (settled.status === "unanswered") {
            return reportNext(
              settled.reason === "aborted"
                ? undefined
                : `[coding job ${name} failed: ${settled.reason}]`,
            );
          }

          if (settled.type !== "input") {
            return reportNext();
          }
          const state = jobOf((await tx.doc(CodingJobs)).jobs, name);

          if (!state || state.reported.includes(settled.answer)) {
            return reportNext();
          }
          state.reported.push(settled.answer);
          const answer = (await tx.entry(AssistantEntry, settled.answer))
            ?.model?.[0];

          return reportNext(`[coding job ${name} reported]\n${textOf(answer)}`);
        }, context);
      },
      report: async (reporter, runtime, context) => {
        const text =
          reporter.state.checkpoint.phase === "report"
            ? reporter.state.checkpoint.report
            : undefined;

        if (text !== undefined) {
          await report(reporter.input.name, text, Number(reporter.id));
        }
        settled();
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
    name: CODING_TOOL_NAME,
    description: DESCRIPTION,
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
      const jobs = (await api.snapshot(CodingJobs, context))?.jobs ?? {};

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

        return reply(lines.length ? lines.join("\n") : "No coding jobs.");
      }

      if (name === undefined || !new RegExp(JOB_NAME).test(name)) {
        return reply(
          `${action} needs a name of lowercase letters, digits, and hyphens.`,
        );
      }
      const existing = jobOf(jobs, name);

      if (action !== "start" && !existing) {
        return reply(`No coding job named ${name}.`);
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
      const tools = [
        ...new Map(
          [...agent.tools, ...agent.callable].map((each) => [each.name, each]),
        ).values(),
      ].filter((each) => JOB_TOOLS.has(each.name));

      const result = await api.commit(async (tx) => {
        const state = await tx.doc(CodingJobs);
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
            instructions: [agent.instructions, jobInstructions(name)]
              .filter(Boolean)
              .join("\n\n"),
          });
          state.jobs[name] = { conversationId: job.id, reported: [] };
        }
        const target = jobOf(state.jobs, name);

        if (!target) {
          return `No coding job named ${name}.`;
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
    name: JOB_KINDS.coding.extension,
    tasks: [Anchor, Reporter],
    tools: [tool],
  });
}

export async function listCodingJobs(harness: Harness) {
  const jobs =
    (await harness.snapshot(CodingJobs, BACKGROUND_CONTEXT))?.jobs ?? {};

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

export const codingJobTools = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!(yield* BotWorkspaces)) {
      return;
    }
    const bots = yield* Bots;
    const runtime = yield* BotRuntime;
    const agents = yield* AgentRepository;
    const needs = yield* BotNeeds;

    const working = Effect.fnUntraced(function* (agentId: string) {
      const agent = yield* agents.get(agentId);

      if (!agent?.enabled) {
        return false;
      }
      const jobs = yield* Effect.promise(() => runtime.jobs(agent));

      return jobs.some((job) => job.status === "working");
    });

    yield* needs.provide((agentId) =>
      working(agentId).pipe(
        Effect.map((found) => (found ? ("working" as const) : undefined)),
        Effect.catchCause(() => Effect.succeed(undefined)),
      ),
    );

    yield* (yield* BotExtensions).register(ExtensionPosition.jobs, (agent) => [
      codingJobs({
        report: (name, text, taskId) =>
          Effect.runPromise(
            bots.notice(
              agent.id,
              text,
              jobReportRequest(JOB_KINDS.coding.kind, name, taskId),
            ),
          ).then(() => {}),
        settled: () => Effect.runSync(needs.changed(agent.id)),
      }),
    ]);

    yield* Effect.forEach(
      yield* agents.list,
      (agent) => working(agent.id).pipe(logged("Resuming coding jobs failed")),
      { discard: true },
    ).pipe(Effect.forkScoped);
  }),
);
