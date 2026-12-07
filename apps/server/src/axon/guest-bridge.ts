import path from "node:path";
import { Effect } from "effect";
import type { Workspaces } from "../workspaces/workspace";
import { FILE_CHANGING_GUEST_TOOLS } from "./rpc-client";
import type {
  RpcCoreEventNotification,
  RpcGuestConfig,
  RpcNotification,
  RpcToolCallBlock,
  RpcToolEndData,
  RpcToolStartData,
  RpcWorkspaceHooks,
} from "./rpc-client";
import {
  GUEST_SHELL_ENV_FILE,
  buildGuestShellEnv,
  formatGuestShellEnv,
} from "./shell-env";

export const DEFAULT_WORKSPACE_BRIDGE_PATH = path.resolve(
  import.meta.dir,
  "../workspaces/workspace-bridge.ts",
);

export type GuestBridgeCommandOptions = {
  axonBin?: string | undefined;
  bridgeCommand?: ReadonlyArray<string> | undefined;
  relaySocketPath?: string | undefined;
  bridgeScriptPath?: string | undefined;
  daemonArgs?: ReadonlyArray<string> | undefined;
  shellEnvPath?: string | undefined;
  cwd?: string | undefined;
};

export type WorkspaceShellEnvWriter = (
  filePath: string,
  content: string,
  mode: number,
) => Promise<void> | void;

export type SyncWorkspaceShellEnvOptions = {
  filePath?: string | undefined;
  mode?: number | undefined;
  extraEnv?: Record<string, string | undefined> | undefined;
  rejectForbidden?: boolean | undefined;
};

export type SyncWorkspaceShellEnvResult = {
  path: string;
  keys: Array<string>;
  stripped: Array<string>;
  content: string;
};

export type WorkspaceToolHookTarget = Pick<Workspaces, "keepAwake" | "sync">;

export type WorkspaceToolHooksOptions = {
  onSyncError?: ((error: unknown) => void) | undefined;
};

export type ToolStartEventInput =
  | RpcToolStartData
  | Extract<RpcCoreEventNotification, { kind: "tool_start" }>;

export type ToolEndEventInput =
  | RpcToolEndData
  | Extract<RpcCoreEventNotification, { kind: "tool_end" }>;

export type WorkspaceToolHooks = {
  onToolStart: (event: ToolStartEventInput) => void;
  onToolEnd: (event: ToolEndEventInput) => void;
  onOperationFinished: () => void;
  handleNotification: (notification: RpcNotification) => void;
  waitForPendingSyncs: () => Promise<void>;
  activeHoldCount: () => number;
  toRpcWorkspaceHooks: () => RpcWorkspaceHooks;
};

function assertValidArgValue(value: string, label: string): void {
  if (!value || /[\0\r\n]/.test(value)) {
    throw new Error(
      `${label} must be a non-empty string without control chars`,
    );
  }
}

function resolveTargetCommand(
  options: GuestBridgeCommandOptions,
): Array<string> {
  if (options.bridgeCommand !== undefined) {
    if (
      options.bridgeCommand.length === 0 ||
      options.bridgeCommand.some((arg) => arg.length === 0)
    ) {
      throw new Error("bridgeCommand must be a non-empty argv array");
    }
    return [...options.bridgeCommand];
  }

  if (options.relaySocketPath !== undefined) {
    assertValidArgValue(options.relaySocketPath, "relaySocketPath");
    const bridgeScriptPath =
      options.bridgeScriptPath ?? DEFAULT_WORKSPACE_BRIDGE_PATH;
    assertValidArgValue(bridgeScriptPath, "bridgeScriptPath");
    return [
      process.execPath,
      bridgeScriptPath,
      options.relaySocketPath,
      ...(options.daemonArgs ?? []),
    ];
  }

  const axonBin = options.axonBin ?? "axon";
  assertValidArgValue(axonBin, "axonBin");
  return [axonBin, "guest"];
}

export function buildGuestBridgeCommand(
  options: GuestBridgeCommandOptions = {},
): Array<string> {
  const shellEnvPath = options.shellEnvPath ?? GUEST_SHELL_ENV_FILE;
  assertValidArgValue(shellEnvPath, "shellEnvPath");

  const targetCommand = resolveTargetCommand(options);
  const envCommand = [
    "/usr/bin/env",
    `BASH_ENV=${shellEnvPath}`,
    ...targetCommand,
  ];

  if (options.cwd !== undefined) {
    assertValidArgValue(options.cwd, "cwd");
    return [
      "/bin/sh",
      "-c",
      'cd "$1" && shift && exec "$@"',
      "_",
      options.cwd,
      ...envCommand,
    ];
  }

  return envCommand;
}

export function buildGuestConfig(
  options: GuestBridgeCommandOptions = {},
): RpcGuestConfig {
  return { command: buildGuestBridgeCommand(options) };
}

export async function syncWorkspaceShellEnv(
  writeFile: WorkspaceShellEnvWriter,
  credentialsEnv: Record<string, string | undefined> = {},
  proxyEnv: Record<string, string | undefined> = {},
  options: SyncWorkspaceShellEnvOptions = {},
): Promise<SyncWorkspaceShellEnvResult> {
  const targetPath = options.filePath ?? GUEST_SHELL_ENV_FILE;
  assertValidArgValue(targetPath, "filePath");

  const mode = options.mode ?? 0o600;
  const built = buildGuestShellEnv({
    credentialsEnv,
    proxyEnv,
    ...(options.extraEnv !== undefined && { extraEnv: options.extraEnv }),
  });

  if (options.rejectForbidden && built.stripped.length > 0) {
    throw new Error(
      `Forbidden environment variables for guest: ${built.stripped.join(", ")}`,
    );
  }

  const formatted = formatGuestShellEnv(built.env);
  await writeFile(targetPath, formatted.content, mode);

  return {
    path: targetPath,
    keys: formatted.keys,
    stripped: built.stripped,
    content: formatted.content,
  };
}

type ExtractedToolCall = {
  call: RpcToolCallBlock | null;
  isRoot: boolean;
};

function extractToolCall(
  input: ToolStartEventInput | ToolEndEventInput,
): ExtractedToolCall {
  if ("type" in input) {
    return { call: input.data.call, isRoot: input.source === "root" };
  }
  return { call: input.call, isRoot: true };
}

export function createWorkspaceToolHooks(
  workspaces: WorkspaceToolHookTarget,
  agentId: string,
  options: WorkspaceToolHooksOptions = {},
): WorkspaceToolHooks {
  const activeHolds = new Map<string, () => void>();
  const pendingSyncs = new Set<Promise<void>>();

  const releaseHold = (callId: string): void => {
    const release = activeHolds.get(callId);
    if (!release) {
      return;
    }
    activeHolds.delete(callId);
    try {
      release();
    } catch {}
  };

  const onToolStart = (event: ToolStartEventInput): void => {
    const { call, isRoot } = extractToolCall(event);
    if (!isRoot || !call?.call_id) {
      return;
    }
    releaseHold(call.call_id);
    activeHolds.set(call.call_id, workspaces.keepAwake(agentId));
  };

  const onToolEnd = (event: ToolEndEventInput): void => {
    const { call, isRoot } = extractToolCall(event);
    if (!isRoot) {
      return;
    }
    if (call?.call_id) {
      releaseHold(call.call_id);
    }
    if (call && FILE_CHANGING_GUEST_TOOLS.has(call.name)) {
      const syncTask = Promise.resolve()
        .then(() => Effect.runPromise(workspaces.sync(agentId)))
        .catch((error: unknown) => {
          options.onSyncError?.(error);
        });
      pendingSyncs.add(syncTask);
      void syncTask.finally(() => {
        pendingSyncs.delete(syncTask);
      });
    }
  };

  const onOperationFinished = (): void => {
    const releases = [...activeHolds.values()];
    activeHolds.clear();
    for (const release of releases) {
      try {
        release();
      } catch {}
    }
  };

  const handleNotification = (notification: RpcNotification): void => {
    if (notification.type === "operation_finished") {
      onOperationFinished();
      return;
    }
    if (notification.type === "event" && notification.source === "root") {
      if (notification.kind === "tool_start") {
        onToolStart(notification);
      } else if (notification.kind === "tool_end") {
        onToolEnd(notification);
      }
    }
  };

  const waitForPendingSyncs = async (): Promise<void> => {
    while (pendingSyncs.size > 0) {
      await Promise.allSettled(pendingSyncs);
    }
  };

  return {
    onToolStart,
    onToolEnd,
    onOperationFinished,
    handleNotification,
    waitForPendingSyncs,
    activeHoldCount: () => activeHolds.size,
    toRpcWorkspaceHooks: () => ({
      keepAwake: () => workspaces.keepAwake(agentId),
      sync: () => Effect.runPromise(workspaces.sync(agentId)),
      ...(options.onSyncError !== undefined && {
        onSyncError: options.onSyncError,
      }),
    }),
  };
}
