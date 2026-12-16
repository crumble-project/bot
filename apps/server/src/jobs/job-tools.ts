import { defineExtension } from "@earendil-works/pi-durable";
import { Effect, Layer, Option } from "effect";
import { beginDesktopTurn, computerUseTool } from "../bot-desktop/computer-use";
import type { ControlGate } from "../bot-desktop/computer-use";
import { DesktopControl } from "../bot-desktop/desktop-control";
import { desktopFillsAccess } from "../bot-desktop/desktop-fill-repository";
import type { DesktopFillRepository } from "../bot-desktop/desktop-fill-repository";
import { desktopJobs } from "../bot-desktop/desktop-jobs";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { BotNeeds } from "../bot-ports/bot-needs";
import { AgentRepository } from "../bot-store/agent-repository";
import { Bots } from "../bots/bots";
import { BotRuntime } from "../bots/runtime";
import type { Agent } from "../contract/agents";
import { logged } from "../shared/app-errors";
import { JOB_KINDS } from "../shared/job-kinds";
import type { JobKindName } from "../shared/job-kinds";
import { jobReportRequest } from "../shared/request-ids";
import { formatEntryId } from "../shared/entry-ids";
import { runnerOf } from "../shared/runner";
import { BotWorkspaces } from "../workspaces/workspace";
import { codingJobs } from "./coding-jobs";
import { defineJobs } from "./jobs";
import type { JobHost } from "./jobs";

const DESKTOP_TOOLS = "desktop-job-tools";
const OWNER_WAIT = "10 minutes";

export const jobTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const workspaces = yield* BotWorkspaces;

    if (!workspaces) {
      return;
    }
    const bots = yield* Bots;
    const runtime = yield* BotRuntime;
    const agents = yield* AgentRepository;
    const needs = yield* BotNeeds;
    const control = yield* DesktopControl;
    const context = yield* Effect.context<DesktopFillRepository>();
    const kinds = Object.values(JOB_KINDS).map((each) => each.kind);
    // Axon builds a new toolset each turn; the gate keeps what control state
    // the conversation last acted on, so a hand-back between turns still counts.
    const gates = new Map<string, ControlGate>();

    const gateFor = (agentId: string, conversationId: string) => {
      const key = `${agentId}:${conversationId}`;
      let gate = gates.get(key);

      if (!gate) {
        gate = {
          untilBot: (piContext) =>
            Effect.runPromise(
              control
                .untilBot(agentId)
                .pipe(
                  Effect.timeoutOption(OWNER_WAIT),
                  Effect.map(Option.getOrUndefined),
                ),
              { signal: piContext.abortSignal },
            ),
        };
        gates.set(key, gate);
      }

      return gate;
    };

    const working = Effect.fnUntraced(function* (agentId: string) {
      const agent = yield* agents.get(agentId);

      if (!agent) {
        return false;
      }

      for (const kind of kinds) {
        const jobs = yield* Effect.promise(() => runtime.jobs(agent, kind));

        if (jobs.some((job) => job.status === "working")) {
          return true;
        }
      }

      return false;
    });

    yield* needs.provide((agentId) =>
      working(agentId).pipe(
        Effect.map((found) => (found ? ("working" as const) : undefined)),
        Effect.catchCause(() => Effect.succeed(undefined)),
      ),
    );

    const host = (agent: Agent, kind: JobKindName): JobHost => ({
      report: (name, text, taskId) =>
        Effect.runPromise(
          bots.notice(agent.id, text, jobReportRequest(kind, name, taskId)),
        ).then(() => {}),
      settled: () => Effect.runSync(needs.changed(agent.id)),
    });

    const desktop = (agent: Agent) => {
      const computerUse = computerUseTool({
        gateFor: (conversationId) => gateFor(agent.id, conversationId),
        fills: desktopFillsAccess(runnerOf(context), agent.id),
        begin: (conversationId, piContext) =>
          beginDesktopTurn(
            {
              jobs: () => runtime.jobs(agent, "desktop"),
              keepAwake: () => workspaces.keepAwake(agent.id),
              start: (startContext) =>
                Effect.runPromise(workspaces.startDesktop(agent.id), {
                  signal: startContext.abortSignal,
                }),
            },
            formatEntryId(agent.id, Number(conversationId)),
            piContext,
          ),
      });

      return [
        defineExtension({ name: DESKTOP_TOOLS, tools: [computerUse] }),
        defineJobs(desktopJobs(agent, computerUse), {
          ...host(agent, "desktop"),
          working: async () => {
            const release = workspaces.keepAwake(agent.id);

            try {
              await Effect.runPromise(workspaces.startDesktop(agent.id));
            } catch (error) {
              release();
              throw error;
            }

            return release;
          },
        }),
      ];
    };

    yield* (yield* BotExtensions).register(ExtensionPosition.jobs, (agent) => [
      defineJobs(codingJobs, host(agent, "coding")),
      ...(workspaces.desktop ? desktop(agent) : []),
    ]);

    yield* Effect.forEach(
      yield* agents.list,
      (agent) => working(agent.id).pipe(logged("Resuming jobs failed")),
      { discard: true },
    ).pipe(Effect.forkScoped);
  }),
);
