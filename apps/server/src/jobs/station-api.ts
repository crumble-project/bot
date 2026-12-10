import { Context, Effect } from "effect";
import type { z } from "zod";
import type {
  codingJobsResponse,
  jobHistoryResponse,
} from "../contract/api-responses";
import type { JobAnswerInput } from "../bots/bots-submissions";
import type { PageOptions } from "../transcript/transcript";
import type { AppError } from "../shared/errors";
import { Unavailable } from "../shared/errors";

export type StationJob = z.infer<typeof codingJobsResponse>["jobs"][number];
export type StationJobPage = z.infer<typeof jobHistoryResponse>;

export interface StationJobApi {
  list(agentId: string): Effect.Effect<Array<StationJob>, AppError>;
  history(
    agentId: string,
    name: string,
    options: PageOptions,
  ): Effect.Effect<Omit<StationJobPage, "messages">, AppError>;
  answer(
    agentId: string,
    answer: JobAnswerInput,
  ): Effect.Effect<void, AppError>;
  cancel(agentId: string, name: string): Effect.Effect<void, AppError>;
}

export const StationJobs = Context.Reference<StationJobApi | undefined>(
  "crumble/jobs/StationJobs",
  { defaultValue: () => undefined },
);

export const unavailableJob = () =>
  Effect.fail(new Unavailable({ message: "Job execution is unavailable" }));
