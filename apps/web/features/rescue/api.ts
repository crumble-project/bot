import { queryOptions } from "@tanstack/react-query";
import type {
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueContinuedInWorkspace,
  RescueControlTaken,
  RescueDelegated,
  RescueDriver,
  RescueExecution,
  RescueLiveTask,
  RescueSaveState,
  RescueTask,
  RescueTaskState,
} from "@crumble/server/contract/rescue";
import { api, call, queryClient, send } from "@/lib/api";

export type {
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueContinuedInWorkspace,
  RescueControlTaken,
  RescueDelegated,
  RescueDriver,
  RescueExecution,
  RescueLiveTask,
  RescueSaveState,
  RescueTask,
  RescueTaskState,
};

export const rescueTaskPath = (id: string) =>
  `/v1/rescue-tasks/${encodeURIComponent(id)}` as const;

export function getRescueConnection(
  signal?: AbortSignal,
): Promise<RescueConnectionStatusView> {
  return api(
    "getRescueConnection",
    "/v1/rescue-connection",
    signal ? { signal } : undefined,
  );
}

export function issueRescueConnectionToken(): Promise<RescueConnectionToken> {
  return call(
    "issueRescueConnectionToken",
    "/v1/rescue-connection/token",
    "POST",
  );
}

export function revokeRescueConnection(): Promise<void> {
  return send<"revokeRescueConnection">("/v1/rescue-connection", "DELETE");
}

export function listRescueTasks(
  signal?: AbortSignal,
): Promise<{ tasks: Array<RescueTask> }> {
  return api(
    "listRescueTasks",
    "/v1/rescue-tasks",
    signal ? { signal } : undefined,
  );
}

export function getRescueTaskLive(
  id: string,
  signal?: AbortSignal,
): Promise<RescueLiveTask> {
  return api(
    "getRescueTaskLive",
    `${rescueTaskPath(id)}/live`,
    signal ? { signal } : undefined,
  );
}

export function delegateRescueTask(
  id: string,
  botId: string,
  expectedEpoch: number,
): Promise<RescueDelegated> {
  return call("delegateRescueTask", `${rescueTaskPath(id)}/delegate`, "POST", {
    botId,
    expectedEpoch,
  });
}

export function takeControlRescueTask(
  id: string,
  expectedEpoch: number,
): Promise<RescueControlTaken> {
  return call(
    "takeControlRescueTask",
    `${rescueTaskPath(id)}/take-control`,
    "POST",
    { expectedEpoch },
  );
}

export function continueRescueTaskInWorkspace(
  id: string,
  botId: string,
): Promise<RescueContinuedInWorkspace> {
  return call(
    "continueRescueTaskInWorkspace",
    `${rescueTaskPath(id)}/continue-in-workspace`,
    "POST",
    { botId },
  );
}

export const rescueConnectionQuery = queryOptions({
  queryKey: ["rescue-connection"],
  queryFn: ({ signal }) => getRescueConnection(signal),
});

export const rescueTasksQuery = queryOptions({
  queryKey: ["rescue-tasks"],
  queryFn: ({ signal }) => listRescueTasks(signal),
});

export const invalidateRescueConnection = () =>
  queryClient.invalidateQueries({ queryKey: rescueConnectionQuery.queryKey });

export const invalidateRescueTasks = () =>
  queryClient.invalidateQueries({ queryKey: rescueTasksQuery.queryKey });

export const invalidateRescue = () =>
  Promise.all([invalidateRescueConnection(), invalidateRescueTasks()]);
