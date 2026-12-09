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
import {
  MAX_RESCUE_CONNECTION_LABEL_LENGTH,
  MAX_RESCUE_INSTRUCTION_CHARS,
} from "@crumble/server/contract/rescue";
import { api, call, queryClient, send } from "@/lib/api";

export { MAX_RESCUE_INSTRUCTION_CHARS };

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

export function issueRescueConnectionToken(
  label?: string,
): Promise<RescueConnectionToken> {
  return call(
    "issueRescueConnectionToken",
    "/v1/rescue-connection/token",
    "POST",
    label === undefined ? undefined : { label },
  );
}

export function revokeRescueConnection(): Promise<void> {
  return send<"revokeRescueConnection">("/v1/rescue-connection", "DELETE");
}

export function revokeOneRescueConnection(id: string): Promise<void> {
  return send<"revokeOneRescueConnection">(
    `/v1/rescue-connection/${encodeURIComponent(id)}`,
    "DELETE",
  );
}

export type RescueConnectRequest = {
  port: number;
  state: string;
  label: string;
};

const MAX_RESCUE_CONNECT_STATE_LENGTH = 256;

export function rescueConnectRequest(
  search: string,
): RescueConnectRequest | null {
  const params = new URLSearchParams(search);
  const connect = params.get("connect") ?? "";
  const state = params.get("state") ?? "";
  const port = /^[1-9]\d{3,4}$/u.test(connect) ? Number(connect) : 0;

  if (
    port < 1024 ||
    port > 65_535 ||
    !state ||
    state.length > MAX_RESCUE_CONNECT_STATE_LENGTH
  ) {
    return null;
  }

  return {
    port,
    state,
    label: (params.get("label") ?? "")
      .trim()
      .slice(0, MAX_RESCUE_CONNECTION_LABEL_LENGTH),
  };
}

export const rescueConnectTarget = (port: number) =>
  `http://127.0.0.1:${port}/` as const;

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
  instruction?: string,
): Promise<RescueDelegated> {
  const trimmed = instruction?.trim();

  return call("delegateRescueTask", `${rescueTaskPath(id)}/delegate`, "POST", {
    botId,
    expectedEpoch,
    ...(trimmed && { instruction: trimmed }),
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
