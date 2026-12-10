import { Effect, Layer, Schedule, Schema } from "effect";
import { BotExtensions } from "../bot-ports/bot-extensions";
import { BotNotices } from "../bot-ports/bot-notices";
import { ExecutionRepository } from "../bot-store/execution-repository";
import { StationJobs } from "../jobs/station-api";
import { makeStationBackend } from "../jobs/station-backend";
import { StationClient } from "../jobs/station-client";
import { StationGit } from "../jobs/station-git";
import { stationStore } from "../jobs/station-store";
import { stationTools } from "../jobs/station-tools";
import { logged } from "../shared/app-errors";
import { stationReporter } from "../bot-messaging/bot-messaging";

const decodeReporter = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      agentId: Schema.String,
      executionId: Schema.String,
    }),
  ),
);

export const stationLayer = (owner: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const url = process.env["CRUMBLE_STATION_URL"];
      const token = process.env["CRUMBLE_STATION_TOKEN"];
      if (!url || !token) {
        return Layer.empty;
      }
      const store = yield* stationStore;
      const git = yield* StationGit;
      const notices = yield* BotNotices;
      const executions = yield* ExecutionRepository;
      const backend = makeStationBackend({
        owner,
        store,
        git,
        client: new StationClient(url, token),
        deliver: async (mapping, delivery, text) => {
          const agentId = mapping.reporter
            ? decodeReporter(mapping.reporter).agentId
            : mapping.agentId;
          await Effect.runPromise(notices.notice(agentId, text, delivery.key));
          const execution = await Effect.runPromise(
            executions.findByRequest(agentId, delivery.key),
          );
          if (!execution?.submissionId) {
            throw new Error("Station delivery has no durable Pi receipt");
          }
          return execution.submissionId;
        },
      });
      const reporter = yield* stationReporter;
      yield* (yield* BotExtensions).register(82, (agent) =>
        agent.enabled
          ? [stationTools(agent.id, { ...backend.io, reporter }, agent)]
          : [],
      );
      yield* backend.poll.pipe(
        logged("Polling Station failed"),
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.forkScoped,
      );
      return Layer.succeed(StationJobs, backend.api);
    }),
  ).pipe(Layer.provide(StationGit.layer));
