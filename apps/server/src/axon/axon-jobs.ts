import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Agent } from "../contract/agents";
import type { JobQuestion, TurnWork } from "../jobs/jobs";
import { formatEntryId } from "../shared/entry-ids";
import { JOB_KINDS, jobKindTitle } from "../shared/job-kinds";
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
});

const jobStoreSchema = z.object({
  nextConversationNum: z.number().int().min(2),
  jobs: z.record(z.string(), jobRecordSchema),
});

export type AxonJobRecord = z.infer<typeof jobRecordSchema>;
type JobStore = z.infer<typeof jobStoreSchema>;

export type AxonJobRunner = {
  runTurn: (
    agent: Agent,
    conversationId: string,
    message: string,
  ) => Promise<{ status: "done" | "unanswered"; replies: Array<string> }>;
  abort: (agent: Agent, conversationId: string) => Promise<void>;
  onFinished?: (event: {
    agent: Agent;
    kind: JobKindName;
    name: string;
    report: string;
  }) => Promise<void>;
};

const jobKey = (kind: JobKindName, name: string) => `${kind}:${name}`;

export class AxonJobManager {
  private readonly rootDir: string;
  private readonly turns = new Map<string, TurnWork>();
  private readonly exclusiveQueues = new Map<string, Promise<void>>();

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  private storePath(agentId: string): string {
    return path.join(this.rootDir, `${agentId}-jobs.json`);
  }

  private load(agentId: string): JobStore {
    const file = this.storePath(agentId);
    if (!existsSync(file)) {
      return { nextConversationNum: 2, jobs: {} };
    }
    const parsed = jobStoreSchema.safeParse(
      JSON.parse(readFileSync(file, "utf8")),
    );
    return parsed.success ? parsed.data : { nextConversationNum: 2, jobs: {} };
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
    return Object.values(this.load(agentId).jobs).filter(
      (job) => job.kind === kind,
    );
  }

  find(
    agentId: string,
    kind: JobKindName,
    name: string,
  ): AxonJobRecord | undefined {
    return this.load(agentId).jobs[jobKey(kind, name)];
  }

  jobNeed(agentId: string): "question" | "working" | undefined {
    const all = Object.values(this.load(agentId).jobs);
    if (all.some((job) => job.question !== undefined)) {
      return "question";
    }
    if (all.some((job) => job.status === "working")) {
      return "working";
    }
    return undefined;
  }

  turnWork(agentId: string, submissionId: string): TurnWork | undefined {
    return this.turns.get(`${agentId}:${submissionId}`);
  }

  askQuestion(
    agentId: string,
    kind: JobKindName,
    name: string,
    question: JobQuestion,
  ): void {
    const store = this.load(agentId);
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
    const store = this.load(agent.id);
    const record = store.jobs[jobKey(kind, answer.name)];
    if (!record?.question || record.question.id !== answer.questionId) {
      return false;
    }
    delete record.question;
    record.status = "working";
    this.save(agent.id, store);

    const text = answer.by ? `[${answer.by}] ${answer.text}` : answer.text;
    this.scheduleTurn(agent, kind, record, text, undefined, runner);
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
  ): Promise<string> {
    const facts = JOB_KINDS[kind];

    if (args.action === "status") {
      const jobs = args.name
        ? [this.find(agent.id, kind, args.name)].filter(
            (job): job is AxonJobRecord => job !== undefined,
          )
        : this.list(agent.id, kind);
      if (!jobs.length) {
        return args.name
          ? `No ${facts.label} named ${args.name}.`
          : `No ${facts.label}s.`;
      }
      return jobs
        .map(
          (job) =>
            `${job.name}: ${job.status}${job.question ? ` (waiting for the owner's answer to: ${job.question.text})` : ""}`,
        )
        .join("\n");
    }

    if (!args.name) {
      return `${args.action} needs a name.`;
    }

    const store = this.load(agent.id);
    const key = jobKey(kind, args.name);
    const existing = store.jobs[key];

    if (args.action === "stop") {
      if (!existing) {
        return `No ${facts.label} named ${args.name}.`;
      }
      await runner.abort(agent, existing.conversationId);
      existing.status = "idle";
      this.save(agent.id, store);
      return `Stopped ${args.name}.`;
    }

    if (!args.message) {
      return `${args.action} needs a message.`;
    }

    if (args.action === "start") {
      if (existing) {
        return `${args.name} already exists; use send.`;
      }
      const conversationId = formatEntryId(agent.id, store.nextConversationNum);
      store.nextConversationNum += 1;
      const record: AxonJobRecord = {
        kind,
        name: args.name,
        conversationId,
        status: "working",
        model:
          kind === "desktop" && agent.desktopModel
            ? agent.desktopModel
            : { provider: agent.provider, model: agent.model },
      };
      store.jobs[key] = record;
      this.save(agent.id, store);
      this.scheduleTurn(
        agent,
        kind,
        record,
        args.message,
        submissionId,
        runner,
      );
      return `Started ${args.name}.`;
    }

    if (!existing) {
      return `No ${facts.label} named ${args.name}.`;
    }
    delete existing.question;
    existing.status = "working";
    this.save(agent.id, store);
    this.scheduleTurn(
      agent,
      kind,
      existing,
      args.message,
      submissionId,
      runner,
    );
    return `Sent to ${args.name}.`;
  }

  private scheduleTurn(
    agent: Agent,
    kind: JobKindName,
    record: AxonJobRecord,
    message: string,
    submissionId: string | undefined,
    runner: AxonJobRunner,
  ): void {
    const turnKey = submissionId ? `${agent.id}:${submissionId}` : undefined;
    if (turnKey) {
      const current = this.turns.get(turnKey) ?? { open: false, reports: [] };
      current.open = true;
      this.turns.set(turnKey, current);
    }

    const run = async () => {
      try {
        const result = await runner.runTurn(
          agent,
          record.conversationId,
          message,
        );
        const latest = this.load(agent.id);
        const stored = latest.jobs[jobKey(kind, record.name)];
        if (stored) {
          stored.status = "idle";
          this.save(agent.id, latest);
        }
        const report = result.replies.join("\n\n").trim();
        if (turnKey) {
          const work = this.turns.get(turnKey);
          if (work) {
            work.open = false;
            if (report) {
              work.reports.push(report);
            }
          }
        }
        if (report && !stored?.question) {
          await runner.onFinished?.({
            agent,
            kind,
            name: record.name,
            report: `${jobKindTitle(JOB_KINDS[kind])} "${record.name}":\n${report}`,
          });
        }
      } catch (error) {
        const latest = this.load(agent.id);
        const stored = latest.jobs[jobKey(kind, record.name)];
        if (stored) {
          stored.status = "idle";
          this.save(agent.id, latest);
        }
        if (turnKey) {
          const work = this.turns.get(turnKey);
          if (work) {
            work.open = false;
            work.error = String(error);
          }
        }
      }
    };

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
}
