import { queryOptions, useQuery } from "@tanstack/react-query";
import type { z } from "@hono/zod-openapi";
import type { codingJobsResponse } from "@crumble/server/contract/api-responses";
import { agentPath } from "@/features/bots/api";
import type { JobKind } from "@crumble/server/contract/tools";
import { api, queryClient } from "@/lib/api";

export type JobRef = { kind: JobKind; name: string };

export type Job = z.infer<typeof codingJobsResponse>["jobs"][number];

export const jobsQuery = (id: string, kind: JobKind) =>
  queryOptions({
    queryKey: ["jobs", id, kind],
    queryFn: async ({ signal }) =>
      (
        await api(
          kind === "coding" ? "codingJobs" : "desktopJobs",
          `${agentPath(id)}/${kind}-jobs`,
          { signal },
        )
      ).jobs,
    staleTime: 3000,
    refetchInterval: kind === "coding" ? 3000 : false,
  });

export const useJobs = (id: string, kind: JobKind) =>
  useQuery(jobsQuery(id, kind));

export const invalidateJobs = (id: string, kind: JobKind) =>
  queryClient.invalidateQueries({ queryKey: jobsQuery(id, kind).queryKey });

export const jobPath = <K extends JobKind>(id: string, kind: K, name: string) =>
  `${agentPath(id)}/${kind}-jobs/${encodeURIComponent(name)}` as const;
