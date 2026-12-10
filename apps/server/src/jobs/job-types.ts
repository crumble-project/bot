import type { z } from "zod";
import type {
  codingJobsResponse,
  jobHistoryResponse,
} from "../contract/api-responses";

export type Job = z.infer<typeof codingJobsResponse>["jobs"][number];

export type JobPage = z.infer<typeof jobHistoryResponse>;

export type JobAnswer = {
  agentId: string;
  kind: string;
  name: string;
  entryId: string;
  preview: string;
  eventId: string;
};
