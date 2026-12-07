import { existsSync } from "node:fs";
import path from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { parseEntryId } from "../shared/entry-ids";
import { AbortTracker } from "./abort-tracker";
import { buildGuestConfig, createWorkspaceToolHooks } from "./guest-bridge";
import type {
  GuestBridgeCommandOptions,
  WorkspaceToolHookTarget,
  WorkspaceToolHooks,
} from "./guest-bridge";
import { filterTrustedMcpServers } from "./mcp-guard";
import type { McpServerInput } from "./mcp-guard";
import { AxonRpcClient } from "./rpc-client";
import type {
  RpcAppendEntryParams,
  RpcAppendEntryResult,
  RpcClientToolCallNotification,
  RpcClientToolResultPayload,
  RpcCoreEventNotification,
  RpcExitInfo,
  RpcFollowUpParams,
  RpcGuestConfig,
  RpcHelloResult,
  RpcHistoryPageParams,
  RpcHistoryPageResult,
  RpcHostConfig,
  RpcHostSection,
  RpcModelsResult,
  RpcNotification,
  RpcOperationFinishedNotification,
  RpcOperationResult,
  RpcOutgoingFrame,
  RpcPromptParams,
  RpcPromptResult,
  RpcQueueResult,
  RpcScriptReply,
  RpcSetModelResult,
  RpcSetReadOnlyResult,
  RpcSetThinkingResult,
  RpcSomaConfig,
  RpcStartupConfig,
  RpcState,
  RpcSteerParams,
  RpcToolDeclaration,
  SetMcpServersResult,
} from "./rpc-client";
import { listConversations, readEntries } from "./sqlite-archive";
import type {
  ArchivedConversation,
  ArchivedEntriesPage,
  ReadArchivedEntriesOptions,
} from "./sqlite-archive";
import { prepareConversationStorage } from "./storage";

export const HOST_CORE_BUILTINS = ["codemode", "context_recall"] as const;

export const GUEST_WORKSPACE_BUILTINS = [
  "read",
  "write",
  "edit",
  "bash",
] as const;

export function defaultBuiltinsForGuest(hasGuest: boolean): Array<string> {
  return hasGuest
    ? [...HOST_CORE_BUILTINS, ...GUEST_WORKSPACE_BUILTINS]
    : [...HOST_CORE_BUILTINS];
}

export type AxonModelBackend =
  | {
      kind: "soma";
      soma: RpcSomaConfig;
      models: ReadonlyArray<string>;
      defaultModel: string;
      defaultThinking: string;
    }
  | {
      kind: "scripted";
      replies: ReadonlyArray<RpcScriptReply>;
    };

export type AxonClientToolHandler = (
  args: JsonValue,
  context: {
    call: RpcClientToolCallNotification;
    signal: AbortSignal;
  },
) => Promise<RpcClientToolResultPayload> | RpcClientToolResultPayload;

export type AxonClientTool = RpcToolDeclaration & {
  execute: AxonClientToolHandler;
};

export type AxonGuestInput = RpcGuestConfig | GuestBridgeCommandOptions;

export type LegacyHistoryReadOptions = ReadArchivedEntriesOptions & {
  legacyConversationId?: number | undefined;
};

export type AxonConversationSessionOptions = {
  conversationId: string;
  agentId: string;
  storageDir: string;
  cwd: string;
  backend: AxonModelBackend;
  host: RpcHostConfig;
  axonBin?: string | undefined;
  resume?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  readOnly?: boolean | undefined;
  args?: ReadonlyArray<string> | undefined;
  env?: Record<string, string | undefined> | undefined;
  coding?: boolean | undefined;
  guest?: AxonGuestInput | undefined;
  workspaces?: WorkspaceToolHookTarget | undefined;
  onSyncError?: ((error: unknown) => void) | undefined;
  builtins?: ReadonlyArray<string> | undefined;
  clientTools?: ReadonlyArray<AxonClientTool> | undefined;
  tools?: ReadonlyArray<RpcToolDeclaration> | undefined;
  onClientToolCall?:
    | ((
        call: RpcClientToolCallNotification,
        signal: AbortSignal,
      ) => Promise<RpcClientToolResultPayload> | RpcClientToolResultPayload)
    | undefined;
  mcpServers?: ReadonlyArray<McpServerInput> | undefined;
  trustedMcpUrls?: ReadonlyArray<string> | undefined;
  abortTracker?: AbortTracker | undefined;
  abortTrackerDir?: string | undefined;
  autoContinue?: boolean | undefined;
  agentsDir?: string | undefined;
  legacySqlitePath?: string | undefined;
  onEvent?: ((notification: RpcNotification) => void) | undefined;
  onOutgoingFrame?: ((frame: RpcOutgoingFrame) => void) | undefined;
  shutdownTimeoutMs?: number | undefined;
  helloTimeoutMs?: number | undefined;
  helloSignal?: AbortSignal | undefined;
};

export type UpdateSessionToolsParams = {
  builtins?: ReadonlyArray<string> | undefined;
  tools?: ReadonlyArray<RpcToolDeclaration | AxonClientTool> | undefined;
};

function isRpcGuestConfig(value: AxonGuestInput): value is RpcGuestConfig {
  return "command" in value;
}

function isAxonClientTool(
  tool: RpcToolDeclaration | AxonClientTool,
): tool is AxonClientTool {
  return "execute" in tool && typeof tool.execute === "function";
}

function toToolDeclaration(
  tool: RpcToolDeclaration | AxonClientTool,
): RpcToolDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    read_only: tool.read_only,
  };
}

function resolveGuestConfig(
  options: AxonConversationSessionOptions,
): RpcGuestConfig | undefined {
  if (options.guest !== undefined) {
    if (isRpcGuestConfig(options.guest)) {
      if (
        options.guest.command.length === 0 ||
        options.guest.command.some((part) => part.length === 0)
      ) {
        throw new Error("guest.command must be a non-empty argv array");
      }
      return { command: [...options.guest.command] };
    }
    return buildGuestConfig({
      ...options.guest,
      axonBin: options.guest.axonBin ?? options.axonBin,
    });
  }

  if (options.coding) {
    return buildGuestConfig({ axonBin: options.axonBin });
  }

  return undefined;
}

function resolveLegacyArchivePath(
  agentId: string,
  agentsDir?: string,
  legacySqlitePath?: string,
): string | undefined {
  if (legacySqlitePath !== undefined) {
    return path.resolve(legacySqlitePath);
  }
  if (agentsDir === undefined) {
    return undefined;
  }
  if (
    !agentId ||
    agentId.includes("/") ||
    agentId.includes("\\") ||
    agentId.includes("..") ||
    agentId.includes("\0")
  ) {
    throw new Error(`Invalid agentId for legacy archive path: ${agentId}`);
  }
  const baseDir = path.resolve(agentsDir);
  const resolved = path.resolve(baseDir, `${agentId}.sqlite`);
  if (path.dirname(resolved) !== baseDir) {
    throw new Error(`Legacy archive path escapes agentsDir: ${resolved}`);
  }
  return resolved;
}

function buildStartupConfig(
  options: AxonConversationSessionOptions,
  guestConfig: RpcGuestConfig | undefined,
): RpcStartupConfig {
  const base: RpcStartupConfig = {
    storage_dir: options.storageDir,
    host: {
      system: options.host.system,
      ...(options.host.sections !== undefined && {
        sections: [...options.host.sections],
      }),
    },
    ...(guestConfig !== undefined && { guest: guestConfig }),
  };

  if (options.backend.kind === "soma") {
    return {
      ...base,
      soma: options.backend.soma,
      models: [...options.backend.models],
      default_model: options.backend.defaultModel,
      default_thinking: options.backend.defaultThinking,
    };
  }

  return {
    ...base,
    scripted_model: {
      replies: [...options.backend.replies],
    },
  };
}

export class AxonConversationSession {
  readonly conversationId: string;
  readonly agentId: string;
  readonly storageDir: string;
  readonly hasGuest: boolean;
  readonly legacyArchivePath: string | undefined;

  private readonly client: AxonRpcClient;
  private readonly abortTracker: AbortTracker;
  private readonly toolHooks: WorkspaceToolHooks | undefined;
  private readonly trustedMcpUrls: ReadonlyArray<string>;
  private readonly toolHandlers = new Map<string, AxonClientToolHandler>();
  private readonly helloResultValue: RpcHelloResult;
  private readonly unsubscribeNotification: () => void;

  private currentBuiltins: Array<string>;
  private currentDeclarations: Array<RpcToolDeclaration>;
  private mcpResultValue: SetMcpServersResult | undefined;
  private resumedOperationValue: RpcOperationResult | null = null;
  private shutdownPromise: Promise<RpcExitInfo> | undefined;

  private constructor(params: {
    conversationId: string;
    agentId: string;
    storageDir: string;
    hasGuest: boolean;
    legacyArchivePath: string | undefined;
    client: AxonRpcClient;
    abortTracker: AbortTracker;
    toolHooks: WorkspaceToolHooks | undefined;
    trustedMcpUrls: ReadonlyArray<string>;
    toolHandlers: Map<string, AxonClientToolHandler>;
    helloResult: RpcHelloResult;
    unsubscribeNotification: () => void;
    builtins: Array<string>;
    declarations: Array<RpcToolDeclaration>;
  }) {
    this.conversationId = params.conversationId;
    this.agentId = params.agentId;
    this.storageDir = params.storageDir;
    this.hasGuest = params.hasGuest;
    this.legacyArchivePath = params.legacyArchivePath;
    this.client = params.client;
    this.abortTracker = params.abortTracker;
    this.toolHooks = params.toolHooks;
    this.trustedMcpUrls = params.trustedMcpUrls;
    for (const [name, handler] of params.toolHandlers) {
      this.toolHandlers.set(name, handler);
    }
    this.helloResultValue = params.helloResult;
    this.unsubscribeNotification = params.unsubscribeNotification;
    this.currentBuiltins = params.builtins;
    this.currentDeclarations = params.declarations;
  }

  static async open(
    options: AxonConversationSessionOptions,
  ): Promise<AxonConversationSession> {
    if (!options.conversationId) {
      throw new Error("conversationId must not be empty");
    }
    if (!options.agentId) {
      throw new Error("agentId must not be empty");
    }

    const legacyArchivePath = resolveLegacyArchivePath(
      options.agentId,
      options.agentsDir,
      options.legacySqlitePath,
    );
    const guestConfig = resolveGuestConfig(options);
    const hasGuest = guestConfig !== undefined;

    await prepareConversationStorage(options.storageDir);

    const abortTracker =
      options.abortTracker ??
      new AbortTracker(options.abortTrackerDir ?? options.storageDir);

    const toolHooks = options.workspaces
      ? createWorkspaceToolHooks(
          options.workspaces,
          options.agentId,
          options.onSyncError !== undefined
            ? { onSyncError: options.onSyncError }
            : {},
        )
      : undefined;

    const toolHandlers = new Map<string, AxonClientToolHandler>();
    const initialDeclarations: Array<RpcToolDeclaration> = [];
    for (const tool of options.clientTools ?? []) {
      toolHandlers.set(tool.name, tool.execute);
      initialDeclarations.push(toToolDeclaration(tool));
    }
    for (const tool of options.tools ?? []) {
      initialDeclarations.push(toToolDeclaration(tool));
    }

    const trustedMcpUrls = [...(options.trustedMcpUrls ?? [])];

    const client = AxonRpcClient.spawn({
      axonBin: options.axonBin,
      cwd: options.cwd,
      resume: options.resume,
      model: options.model,
      effort: options.effort,
      readOnly: options.readOnly,
      args: options.args,
      env: options.env,
      trustedMcpUrls,
      conversationId: options.conversationId,
      abortTracker,
      onOutgoingFrame: options.onOutgoingFrame,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      onClientToolCall: async (call, signal) => {
        const handler = toolHandlers.get(call.name);
        if (handler) {
          return handler(call.arguments, { call, signal });
        }
        if (options.onClientToolCall) {
          return options.onClientToolCall(call, signal);
        }
        return {
          content: [
            {
              type: "text",
              text: `Unknown client tool: ${call.name}`,
            },
          ],
          is_error: true,
        };
      },
    });

    const unsubscribeNotification = client.onNotification((notification) => {
      toolHooks?.handleNotification(notification);
      options.onEvent?.(notification);
    });

    void client.waitForExit().finally(() => {
      toolHooks?.onOperationFinished();
    });

    try {
      const helloResult = await client.hello(
        {
          version: 1,
          config: buildStartupConfig(options, guestConfig),
        },
        {
          timeoutMs: options.helloTimeoutMs,
          signal: options.helloSignal,
        },
      );

      const initialBuiltins = options.builtins
        ? [...options.builtins]
        : defaultBuiltinsForGuest(hasGuest);

      const session = new AxonConversationSession({
        conversationId: options.conversationId,
        agentId: options.agentId,
        storageDir: options.storageDir,
        hasGuest,
        legacyArchivePath,
        client,
        abortTracker,
        toolHooks,
        trustedMcpUrls,
        toolHandlers,
        helloResult,
        unsubscribeNotification,
        builtins: initialBuiltins,
        declarations: initialDeclarations,
      });

      await session.setTools({
        builtins: initialBuiltins,
        tools: [...(options.clientTools ?? []), ...(options.tools ?? [])],
      });

      session.mcpResultValue = await session.setMcpServers(
        options.mcpServers ?? [],
      );

      if (options.resume !== undefined && options.autoContinue) {
        if (session.canAutoContinue(helloResult.state.interrupted)) {
          session.resumedOperationValue = await client.continue();
        }
      }

      return session;
    } catch (error: unknown) {
      unsubscribeNotification();
      toolHooks?.onOperationFinished();
      await client.close().catch(() => {});
      throw error;
    }
  }

  get rpcClient(): AxonRpcClient {
    return this.client;
  }

  get pid(): number {
    return this.client.pid;
  }

  get isClosed(): boolean {
    return this.client.isClosed;
  }

  get sessionId(): string {
    return this.helloResultValue.state.session_id;
  }

  get initialState(): RpcState {
    return this.helloResultValue.state;
  }

  get warnings(): Array<string> {
    return this.helloResultValue.warnings;
  }

  get builtins(): ReadonlyArray<string> {
    return this.currentBuiltins;
  }

  get toolDeclarations(): ReadonlyArray<RpcToolDeclaration> {
    return this.currentDeclarations;
  }

  get mcpSyncResult(): SetMcpServersResult | undefined {
    return this.mcpResultValue;
  }

  get autoContinueOperation(): RpcOperationResult | null {
    return this.resumedOperationValue;
  }

  activeToolHolds(): number {
    return this.toolHooks?.activeHoldCount() ?? 0;
  }

  async waitForPendingSyncs(): Promise<void> {
    await this.toolHooks?.waitForPendingSyncs();
    await this.client.waitForPendingSyncs();
  }

  waitForExit(): Promise<RpcExitInfo> {
    return this.client.waitForExit();
  }

  onNotification(
    listener: (notification: RpcNotification) => void,
  ): () => void {
    return this.client.onNotification(listener);
  }

  waitForNotification<T extends RpcNotification["type"]>(
    type: T,
    predicate?: (
      notification: Extract<RpcNotification, { type: T }>,
    ) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<RpcNotification, { type: T }>> {
    return this.client.waitForNotification(type, predicate, timeoutMs);
  }

  waitForOperationFinished(
    operationId?: string,
    timeoutMs?: number,
  ): Promise<RpcOperationFinishedNotification> {
    return this.client.waitForOperationFinished(operationId, timeoutMs);
  }

  waitForEvent<K extends RpcCoreEventNotification["kind"]>(
    kind: K,
    predicate?: (
      event: Extract<RpcCoreEventNotification, { kind: K }>,
    ) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<RpcCoreEventNotification, { kind: K }>> {
    return this.client.waitForEvent(kind, predicate, timeoutMs);
  }

  state(): Promise<RpcState> {
    return this.client.state();
  }

  models(): Promise<RpcModelsResult> {
    return this.client.models();
  }

  setSections(
    sections: ReadonlyArray<RpcHostSection>,
  ): Promise<Record<string, never>> {
    return this.client.setSections(sections);
  }

  async setTools(
    params: UpdateSessionToolsParams = {},
  ): Promise<Record<string, never>> {
    const nextBuiltins =
      params.builtins !== undefined
        ? [...params.builtins]
        : [...this.currentBuiltins];

    const nextDeclarations =
      params.tools !== undefined
        ? params.tools.map((tool) => toToolDeclaration(tool))
        : [...this.currentDeclarations];

    const result = await this.client.setTools({
      builtins: nextBuiltins,
      tools: nextDeclarations,
    });

    this.currentBuiltins = nextBuiltins;
    this.currentDeclarations = nextDeclarations;

    if (params.tools !== undefined) {
      this.toolHandlers.clear();
      for (const tool of params.tools) {
        if (isAxonClientTool(tool)) {
          this.toolHandlers.set(tool.name, tool.execute);
        }
      }
    }

    return result;
  }

  async setMcpServers(
    servers: ReadonlyArray<McpServerInput>,
    trustedUrls?: ReadonlyArray<string>,
  ): Promise<SetMcpServersResult> {
    const allowlist = trustedUrls ?? this.trustedMcpUrls;
    const { trusted, rejected } = filterTrustedMcpServers(servers, allowlist);
    await this.client.setMcpServers(trusted, allowlist);
    const result: SetMcpServersResult = { applied: trusted, rejected };
    this.mcpResultValue = result;
    return result;
  }

  prompt(params: RpcPromptParams): Promise<RpcPromptResult> {
    return this.client.prompt(params);
  }

  steer(params: RpcSteerParams): Promise<RpcQueueResult> {
    return this.client.steer(params);
  }

  followUp(params: RpcFollowUpParams): Promise<RpcQueueResult> {
    return this.client.followUp(params);
  }

  appendEntry(params: RpcAppendEntryParams): Promise<RpcAppendEntryResult> {
    return this.client.appendEntry(params);
  }

  abort(operationId: string): Promise<Record<string, never>> {
    return this.client.abort(operationId);
  }

  canAutoContinue(stateInterrupted: boolean): boolean {
    return this.abortTracker.shouldAutoContinue(
      this.conversationId,
      stateInterrupted,
    );
  }

  async shouldAutoContinue(): Promise<boolean> {
    const current = await this.state();
    return this.canAutoContinue(current.interrupted);
  }

  async continue(): Promise<RpcOperationResult | null> {
    const current = await this.state();
    if (!this.canAutoContinue(current.interrupted)) {
      return null;
    }
    return this.client.continue();
  }

  historyPage(
    params: RpcHistoryPageParams = {},
  ): Promise<RpcHistoryPageResult> {
    return this.client.historyPage(params);
  }

  compact(instructions?: string): Promise<RpcOperationResult> {
    return this.client.compact(instructions);
  }

  setModel(model: string): Promise<RpcSetModelResult> {
    return this.client.setModel(model);
  }

  setThinking(thinking: string): Promise<RpcSetThinkingResult> {
    return this.client.setThinking(thinking);
  }

  setReadOnly(readOnly: boolean): Promise<RpcSetReadOnlyResult> {
    return this.client.setReadOnly(readOnly);
  }

  hasLegacyArchive(): boolean {
    return (
      this.legacyArchivePath !== undefined && existsSync(this.legacyArchivePath)
    );
  }

  listLegacyConversations(): Array<ArchivedConversation> {
    if (!this.hasLegacyArchive() || this.legacyArchivePath === undefined) {
      return [];
    }
    return listConversations(this.legacyArchivePath);
  }

  readLegacyHistory(
    options: LegacyHistoryReadOptions = {},
  ): ArchivedEntriesPage {
    if (!this.hasLegacyArchive() || this.legacyArchivePath === undefined) {
      return { entries: [], hasMore: false };
    }

    const { legacyConversationId, ...entryOpts } = options;
    let targetId = legacyConversationId;

    if (targetId === undefined) {
      const conversations = listConversations(this.legacyArchivePath);
      const parsed = parseEntryId(this.conversationId, this.agentId);
      if (
        typeof parsed === "number" &&
        conversations.some((conv) => conv.id === parsed)
      ) {
        targetId = parsed;
      } else {
        const root =
          conversations.find(
            (conv) =>
              conv.ownerConversationId === null &&
              conv.ownerTaskId === null &&
              conv.parentConversationId === null,
          ) ?? conversations[0];
        targetId = root?.id;
      }
    }

    if (targetId === undefined) {
      return { entries: [], hasMore: false };
    }

    return readEntries(this.legacyArchivePath, targetId, entryOpts);
  }

  shutdown(opts?: { timeoutMs?: number | undefined }): Promise<RpcExitInfo> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      try {
        if (!this.client.isClosed) {
          await this.client.shutdown();
        }
        const exitInfo = await this.client.close(opts);
        await this.waitForPendingSyncs();
        return exitInfo;
      } finally {
        this.toolHooks?.onOperationFinished();
        this.unsubscribeNotification();
      }
    })();

    return this.shutdownPromise;
  }

  async close(opts?: { timeoutMs?: number | undefined }): Promise<RpcExitInfo> {
    try {
      const exitInfo = await this.client.close(opts);
      await this.waitForPendingSyncs();
      return exitInfo;
    } finally {
      this.toolHooks?.onOperationFinished();
      this.unsubscribeNotification();
    }
  }
}
