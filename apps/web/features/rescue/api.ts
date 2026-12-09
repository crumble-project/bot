import { queryOptions } from "@tanstack/react-query";
import type {
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueExecution,
  RescueLiveTask,
  RescueTask,
} from "@crumble/server/contract/rescue";
import {
  MAX_RESCUE_CONNECTION_LABEL_LENGTH,
  MAX_RESCUE_INSTRUCTION_CHARS,
} from "@crumble/server/contract/rescue";
import { api, queryClient } from "@/lib/api";

export { MAX_RESCUE_INSTRUCTION_CHARS };

export type {
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueExecution,
  RescueLiveTask,
  RescueTask,
};

export const rescueTaskPath = (id: string) =>
  `/v1/rescue-tasks/${encodeURIComponent(id)}` as const;

export const rescueConnectionPath = (id: string) =>
  `/v1/rescue-connection/${encodeURIComponent(id)}` as const;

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

export const rescueConnectionQuery = queryOptions({
  queryKey: ["rescue-connection"],
  queryFn: ({ signal }) =>
    api("getRescueConnection", "/v1/rescue-connection", { signal }),
});

export const rescueTasksQuery = queryOptions({
  queryKey: ["rescue-tasks"],
  queryFn: ({ signal }) =>
    api("listRescueTasks", "/v1/rescue-tasks", { signal }),
});

export const invalidateRescueConnection = () =>
  queryClient.invalidateQueries({ queryKey: rescueConnectionQuery.queryKey });

export const invalidateRescueTasks = () =>
  queryClient.invalidateQueries({ queryKey: rescueTasksQuery.queryKey });

export const invalidateRescue = () =>
  Promise.all([invalidateRescueConnection(), invalidateRescueTasks()]);
