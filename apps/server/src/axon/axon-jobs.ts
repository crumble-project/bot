import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { UsageState } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { Agent } from "../contract/agents";
import type { JobAsked, JobQuestion, TurnWork } from "../jobs/job-types";
import { formatEntryId } from "../shared/entry-ids";
import { JOB_KINDS } from "../shared/job-kinds";
import type { JobKindName } from "../shared/job-kinds";
import { syncPath } from "../shared/atomic-fs";

const jobQuestionSchema = z.object({
  id: z.string(),
  text: z.string(),
  options: z.array(z.string()).optional(),
  multiple: z.boolean().optional(),
  askedAt: z.number(),
});

const jobRecordSchema = z.object({
  kind: z.enum(["coding", "desktop"]),
  name: z.string(),
  conversationId: z.string(),
  status: z.enum(["working", "idle"]),
  model: z.object({ provider: z.string(), model: z.string() }).optional(),
  question: jobQuestionSchema.optional(),
  chat: z.string().optional(),
  turn: z.string().optional(),
  pending: z.string().optional(),
  usage: z
    .custom<UsageState>((value) => typeof value === "object" && value !== null)
    .optional(),
});

const turnWorkSchema = z.object({
  open: z.boolean(),
  reports: z.array(z.string()),
  error: z.string().optional(),
});

const jobStoreSchema = z.object({
  nextConversationNum: z.number().int().min(2),
  jobs: z.record(z.string(), jobRecordSchema),
  turns: z.record(z.string(), turnWorkSchema).default({}),
});

export type AxonJobRecord = z.infer<typeof jobRecordSchema>;
export type AxonJobCard = {
  name: string;
  status: "working";
  conversationId: string;
};
type JobStore = z.infer<typeof jobStoreSchema>;

const emptyStore = (): JobStore => ({
  nextConversationNum: 2,
  jobs: {},
  turns: {},
});

export type AxonTurnResult = {
  status: "done" | "unanswered";
  reason?: "aborted" | "error";
  detail?: string;
  replies: Array<string>;
  usage?: UsageState;
};

export type AxonJobRunner = {
  runTurn: (
    agent: Agent,
    conversationId: string,
    message: string,
  ) => Promise<AxonTurnResult>;
  abort: (agent: Agent, conversationId: string) => Promise<void>;
  excerpt: (agent: Agent) => Promise<string>;
  report: (report: {
    agent: Agent;
    kind: JobKindName;
    name: string;
    content: string;
    shown: string;
    failure?: string;
    onSubmitted: (submissionId: string) => void;
  }) => Promise<void>;
};

export type AxonJobEvents = {
  changed: (agentId: string) => void;
  asked: (agent: Agent, asked: JobAsked) => Promise<void>;
};

export type AxonToolResult = { text: string; started?: AxonJobCard };

type Interrupted = { kind: JobKindName; name: string; message: string };

const jobKey = (kind: JobKindName, name: string) => `${kind}:${name}`;

export class AxonJobManager {
  private readonly rootDir: string;
  private readonly exclusiveQueues = new Map<string, Promise<void>>();
  private readonly stops = new Map<string, number>();
  private readonly reconciled = new Set<string>();
  private readonly interrupted = new Map<string, Array<Interrupted>>();
  private readonly events: AxonJobEvents;
  private closed = false;

  constructor(rootDir: string, events: AxonJobEvents) {
    this.rootDir = rootDir;
    this.events = events;
  }

  close(): void {
    this.closed = true;
  }

  private storePath(agentId: string): string {
    return path.join(this.rootDir, `${agentId}-jobs.json`);
  }

  private load(agentId: string): JobStore {
    const file = this.storePath(agentId);
    if (!existsSync(file)) {
      return emptyStore();
    }
    const parsed = jobStoreSchema.safeParse(
      JSON.parse(readFileSync(file, "utf8")),
    );
    return parsed.success ? parsed.data : emptyStore();
  }

  private open(agentId: string): JobStore {
    const store = this.load(agentId);
    if (this.reconciled.has(agentId)) {
      return store;
    }
    this.reconciled.add(agentId);
    this.reconcile(agentId, store);
    return store;
  }

  private reconcile(agentId: string, store: JobStore): void {
    const jobs = Object.values(store.jobs);
    const resumable: Array<Interrupted> = [];
    let stale = false;
    for (const job of jobs) {
      if (job.status !== "working") {
        continue;
      }
      if (job.pending === undefined) {
        job.status = "idle";
        stale = true;
      } else {
        resumable.push({
          kind: job.kind,
          name: job.name,
          message: job.pending,
        });
      }
    }
    for (const [id, work] of Object.entries(store.turns)) {
      const waiting = jobs.some(
        (job) =>
          job.turn === id &&
          (job.pending !== undefined || job.question !== undefined),
      );
      if (!work.open || !waiting) {
        delete store.turns[id];
        stale = true;
      }
    }
    this.interrupted.set(agentId, resumable);
    if (stale) {
      this.save(agentId, store);
    }
  }

  private save(agentId: string, store: JobStore): void {
    mkdirSync(this.rootDir, { recursive: true });
    const file = this.storePath(agentId);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    syncPath(temp);
    renameSync(temp, file);
    syncPath(this.rootDir, true);
  }

  list(agentId: string, kind: JobKindName): Array<AxonJobRecord> {
    return Object.values(this.open(agentId).jobs).filter(
      (job) => job.kind === kind,
    );
  }

  find(
    agentId: string,
    kind: JobKindName,
    name: string,
  ): AxonJobRecord | undefined {
    return this.open(agentId).jobs[jobKey(kind, name)];
  }

  byConversation(
    agentId: string,
    conversationId: string,
  ): AxonJobRecord | undefined {
    return Object.values(this.open(agentId).jobs).find(
      (job) => job.conversationId === conversationId,
    );
  }

  jobNeed(agentId: string): "question" | "working" | undefined {
    const all = Object.values(this.open(agentId).jobs);
    if (all.some((job) => job.question !== undefined)) {
      return "question";
    }
    if (all.some((job) => job.status === "working")) {
      return "working";
    }
    return undefined;
  }

  turnWork(agentId: string, submissionId: string): TurnWork | undefined {
    const work = this.open(agentId).turns[submissionId];
    return (
      work && {
        open: work.open,
        reports: [...work.reports],
        ...(work.error !== undefined && { error: work.error }),
      }
    );
  }

  resume(agent: Agent, runner: AxonJobRunner): void {
    this.open(agent.id);
    const jobs = this.interrupted.get(agent.id) ?? [];
    this.interrupted.delete(agent.id);
    for (const job of jobs) {
      this.schedule(agent, job.kind, job.name, job.message, runner);
    }
  }

  askQuestion(
    agentId: string,
    kind: JobKindName,
    name: string,
    question: JobQuestion,
  ): void {
    const store = this.open(agentId);
    const record = store.jobs[jobKey(kind, name)];
    if (!record) {
      return;
    }
    record.question = question;
    record.status = "idle";
    this.save(agentId, store);
  }

  async answerJob(
    agent: Agent,
    kind: JobKindName,
    answer: { name: string; questionId: string; text: string; by?: string },
    runner: AxonJobRunner,
  ): Promise<boolean> {
    const store = this.open(agent.id);
    const record = store.jobs[jobKey(kind, answer.name)];
    if (!record?.question || record.question.id !== answer.questionId) {
      return false;
    }
    delete record.question;
    const message = `${answer.by ?? "The owner"} answered your question: ${answer.text}`;
    this.assign(store, record, message, undefined);
    this.save(agent.id, store);

    this.events.changed(agent.id);
    this.schedule(agent, kind, record.name, message, runner);
    return true;
  }

  async executeTool(
    agent: Agent,
    kind: JobKindName,
    args: {
      action: "start" | "send" | "stop" | "status";
      name?: string;
      message?: string;
    },
    submissionId: string | undefined,
    runner: AxonJobRunner,
  ): Promise<AxonToolResult> {
    const facts = JOB_KINDS[kind];

    if (args.action === "status") {
      const jobs = args.name
        ? [this.find(agent.id, kind, args.name)].filter(
            (job): job is AxonJobRecord => job !== undefined,
          )
        : this.list(agent.id, kind);
      if (!jobs.length) {
        return {
          text: args.name
            ? `No ${facts.label} named ${args.name}.`
            : `No ${facts.label}s.`,
        };
      }
      const text = jobs
        .map(
          (job) =>
            `${job.name}: ${job.status}${job.question ? ` (waiting for the owner's answer to: ${job.question.text})` : ""}`,
        )
        .join("\n");
      return { text };
    }

    if (!args.name) {
      return { text: `${args.action} needs a name.` };
    }

    const chat =
      args.action === "start" ? (await runner.excerpt(agent)).trim() : "";
    const store = this.open(agent.id);
    const key = jobKey(kind, args.name);
    const existing = store.jobs[key];

    if (args.action === "stop") {
      if (!existing) {
        return { text: `No ${facts.label} named ${args.name}.` };
      }
      const scope = `${agent.id}:${key}`;
      this.stops.set(scope, (this.stops.get(scope) ?? 0) + 1);
      delete existing.pending;
      existing.status = "idle";
      this.closeTurn(
        store,
        existing.turn,
        `${facts.label} ${args.name} was stopped`,
      );
      this.save(agent.id, store);
      this.events.changed(agent.id);
      await runner.abort(agent, existing.conversationId);
      return { text: `Stopped ${args.name}.` };
    }

    if (!args.message) {
      return { text: `${args.action} needs a message.` };
    }

    if (args.action === "start") {
      if (existing) {
        return { text: `${args.name} already exists; use send.` };
      }
      const conversationId = formatEntryId(agent.id, store.nextConversationNum);
      store.nextConversationNum += 1;
      const record: AxonJobRecord = {
        kind,
        name: args.name,
        conversationId,
        status: "working",
        ...(chat && { chat }),
        model:
          kind === "desktop" && agent.desktopModel
            ? agent.desktopModel
            : { provider: agent.provider, model: agent.model },
      };
      store.jobs[key] = record;
      this.assign(store, record, args.message, submissionId);
      this.save(agent.id, store);
      this.events.changed(agent.id);
      this.schedule(agent, kind, args.name, args.message, runner);
      return {
        text: `Started ${args.name}.`,
        started: { name: args.name, status: "working", conversationId },
      };
    }

    if (!existing) {
      return { text: `No ${facts.label} named ${args.name}.` };
    }
    if (existing.question) {
      delete existing.question;
      this.closeTurn(store, existing.turn);
    }
    this.assign(store, existing, args.message, submissionId);
    this.save(agent.id, store);
    this.events.changed(agent.id);
    this.schedule(agent, kind, args.name, args.message, runner);
    return { text: `Sent to ${args.name}.` };
  }

  private assign(
    store: JobStore,
    record: AxonJobRecord,
    message: string,
    submissionId: string | undefined,
  ): void {
    record.status = "working";
    record.pending = message;
    if (submissionId) {
      record.turn = submissionId;
    }
    if (record.turn) {
      const work = store.turns[record.turn];
      store.turns[record.turn] = {
        open: true,
        reports: work?.reports ?? [],
        ...(work?.error !== undefined && { error: work.error }),
      };
    }
  }

  private closeTurn(
    store: JobStore,
    turn: string | undefined,
    error?: string,
  ): void {
    const work = turn ? store.turns[turn] : undefined;
    if (!turn || !work) {
      return;
    }
    const waiting = Object.values(store.jobs).some(
      (job) =>
        job.turn === turn &&
        (job.pending !== undefined || job.question !== undefined),
    );
    work.open = waiting;
    if (error && !work.error) {
      work.error = error;
    }
  }

  private update(agentId: string, change: (store: JobStore) => void): JobStore {
    const store = this.open(agentId);
    change(store);
    this.save(agentId, store);
    return store;
  }

  private settle(
    agentId: string,
    kind: JobKindName,
    name: string,
    message: string,
    options: { usage?: UsageState | undefined; working?: boolean } = {},
  ): AxonJobRecord | undefined {
    const store = this.update(agentId, (latest) => {
      const stored = latest.jobs[jobKey(kind, name)];
      if (!stored) {
        return;
      }
      if (stored.pending === message) {
        delete stored.pending;
      }
      if (options.usage) {
        stored.usage = options.usage;
      }
      stored.status =
        options.working || stored.pending !== undefined ? "working" : "idle";
    });
    return store.jobs[jobKey(kind, name)];
  }

  private schedule(
    agent: Agent,
    kind: JobKindName,
    name: string,
    message: string,
    runner: AxonJobRunner,
  ): void {
    const scope = `${agent.id}:${jobKey(kind, name)}`;
    const stops = this.stops.get(scope) ?? 0;
    const run = () => this.runTurn(agent, kind, name, message, runner, stops);

    if ("exclusive" in JOB_KINDS[kind] && JOB_KINDS[kind].exclusive) {
      const lockKey = `${agent.id}:${kind}`;
      const previous = this.exclusiveQueues.get(lockKey) ?? Promise.resolve();
      const next = previous.then(run, run);
      this.exclusiveQueues.set(lockKey, next);
      void next.finally(() => {
        if (this.exclusiveQueues.get(lockKey) === next) {
          this.exclusiveQueues.delete(lockKey);
        }
      });
    } else {
      void run();
    }
  }

  private async runTurn(
    agent: Agent,
    kind: JobKindName,
    name: string,
    message: string,
    runner: AxonJobRunner,
    stops: number,
  ): Promise<void> {
    const scope = `${agent.id}:${jobKey(kind, name)}`;
    const record = this.find(agent.id, kind, name);
    if (this.closed || !record || (this.stops.get(scope) ?? 0) !== stops) {
      return;
    }

    const label = JOB_KINDS[kind].label;
    let turn = record.turn;
    let error: string | undefined;
    try {
      const result = await runner.runTurn(
        agent,
        record.conversationId,
        message,
      );
      if (this.closed) {
        return;
      }
      const asked = this.find(agent.id, kind, name)?.question !== undefined;
      const aborted =
        result.status === "unanswered" && result.reason === "aborted";
      const stored = this.settle(agent.id, kind, name, message, {
        usage: result.usage,
        working: !asked && !aborted,
      });
      turn = stored?.turn ?? turn;
      this.events.changed(agent.id);

      if (stored?.question) {
        await this.events
          .asked(agent, {
            agentId: agent.id,
            kind,
            label,
            name,
            question: {
              id: stored.question.id,
              text: stored.question.text,
              askedAt: stored.question.askedAt,
              ...(stored.question.options && {
                options: stored.question.options,
              }),
              ...(stored.question.multiple && { multiple: true }),
            },
            turn: turn ? [turn] : [],
          })
          .catch(() => {});
        return;
      }

      if (aborted) {
        error = `${label} ${name} was stopped`;
      } else {
        const failure =
          result.status === "unanswered"
            ? `${label} ${name} failed: ${result.detail ?? "error"}`
            : undefined;
        const text = result.replies.join("\n\n").trim();
        const frame = failure ? `[${failure}]` : `[${label} ${name} finished]`;
        await runner.report({
          agent,
          kind,
          name,
          content: failure || !text ? frame : `${frame} ${text}`,
          shown: failure ?? text,
          ...(failure && { failure }),
          onSubmitted: (id) => {
            this.update(agent.id, (latest) => {
              const work = turn ? latest.turns[turn] : undefined;
              work?.reports.push(id);
            });
            this.settle(agent.id, kind, name, message);
            this.events.changed(agent.id);
          },
        });
        error = failure;
      }
    } catch (error_) {
      error = String(error_);
    }
    if (this.closed) {
      return;
    }
    this.settle(agent.id, kind, name, message);
    this.events.changed(agent.id);
    this.update(agent.id, (latest) => this.closeTurn(latest, turn, error));
  }
}
