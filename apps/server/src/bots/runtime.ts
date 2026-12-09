import type { JsonValue } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import type { Extension } from "@earendil-works/pi-durable";
import { Context, Effect, Layer, Predicate } from "effect";
import type { Agent } from "../contract/agents";
import { ProviderModels } from "../providers/providers";
import type { MemoryStore } from "../memory/memory-tool";
import { SettingsRepository } from "../shared/settings-repository";
import { AgentRepository } from "../bot-store/agent-repository";
import { BotExtensions } from "../bot-ports/bot-extensions";
import { BotSkills } from "../skills/skills";
import { FileStore } from "../files/file-store";
import { Library } from "../files/library";
import { resolveMessageFiles } from "../files/message-files";
import type { ResolvedFile } from "../files/message-files";
import type { TranscriptMessage } from "../transcript/transcript";
import type { InvalidInput } from "../shared/errors";
import { BotWorkspaces } from "../workspaces/workspace";
import { McpServerRepository } from "../integrations/mcp-server-repository";
import { mcpTokenKey } from "../integrations/mcp-oauth";
import { Secrets, secretText } from "../secrets/secrets";
import { AxonAgentRuntime } from "../axon/axon-agent-runtime";
import type { McpServerInput } from "../axon/mcp-guard";

export const OWNER_TIMEZONE = "owner-timezone";

export type RuntimeCallbacks = MemoryStore & {
  models: Models;
  currentAgent: (agent: Agent) => Agent | null;
  ownerTimezone: () => string | undefined;
  skillLibrary: BotSkills["Service"];
  library: Library["Service"];
  validateFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void, InvalidInput>;
  resolveFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<Array<ResolvedFile>>;
  existingFiles: (
    agentId: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<Set<string>>;
  extensions: (agent: Agent) => Array<Extension> | Promise<Array<Extension>>;
  jobExtensions: (agent: Agent) => Array<Extension> | Promise<Array<Extension>>;
  questionGraceMs?: () => number;
};

export type RuntimeSnapshot = {
  conversationId: string;
  messages: Array<TranscriptMessage>;
  live: undefined;
  partial: string;
  usage: JsonValue | undefined;
  hasMore: boolean;
  oldestEntryId: string | null;
  status: "idle" | "running";
  updatedAt: number;
};

export type SnapshotOptions = {
  limit?: number | undefined;
  partial?: boolean | undefined;
  own?: boolean | undefined;
};

export type RuntimeWatch = (snapshot: RuntimeSnapshot) => void | Promise<void>;

export type PreparedInput = {
  modelContent: string;
  data: Record<string, JsonValue>;
};

export const unreadableImages = (agent: Pick<Agent, "name" | "model">) =>
  `${agent.name}'s model (${agent.model}) can't read images. Choose a model that accepts images in ${agent.name}'s profile.`;

export type AgentRuntimeService = Pick<
  AxonAgentRuntime,
  keyof AxonAgentRuntime
>;

export class BotRuntime extends Context.Service<
  BotRuntime,
  AgentRuntimeService
>()("crumble/bots/BotRuntime") {
  static layer(
    dataDir: string,
    options: Pick<RuntimeCallbacks, "jobExtensions" | "questionGraceMs">,
  ) {
    return Layer.effect(
      BotRuntime,
      Effect.gen(function* () {
        const agents = yield* AgentRepository;
        const settings = yield* SettingsRepository;
        const extensions = yield* BotExtensions;
        const models = yield* ProviderModels;
        const skillLibrary = yield* BotSkills;
        const library = yield* Library;
        const fileStore = yield* FileStore;
        const workspaces = yield* BotWorkspaces;
        const mcpRepo = yield* McpServerRepository;
        const secrets = yield* Secrets;
        const readSecret = secretText(secrets);

        const callbacks: RuntimeCallbacks = {
          ...options,
          models,
          skillLibrary,
          library,
          validateFiles: (agentId, ids) =>
            library.validate({ kind: "bot", agentId }, ids),
          resolveFiles: (agentId, ids) =>
            resolveMessageFiles(
              library,
              fileStore,
              { kind: "bot", agentId },
              ids,
            ),
          existingFiles: (agentId, ids) =>
            library
              .entries({ kind: "bot", agentId }, ids)
              .pipe(Effect.map((entries) => new Set(entries.keys()))),
          currentAgent: (agent) => Effect.runSync(agents.get(agent.id)),
          ownerTimezone: () => {
            const timezone = Effect.runSync(settings.get(OWNER_TIMEZONE));

            return Predicate.isString(timezone) ? timezone : undefined;
          },
          extensions: (agent) => extensions.forAgent(agent),
          readMemory: (agentId) =>
            Effect.runPromise(
              agents
                .get(agentId)
                .pipe(Effect.map((agent) => agent?.memory ?? "")),
            ),
          writeMemory: async (agentId, content, expectedProfileRevision) => {
            const result = await Effect.runPromise(
              agents.setMemory(agentId, content, expectedProfileRevision).pipe(
                Effect.match({
                  onFailure: (error) => ({ error }),
                  onSuccess: () => ({}),
                }),
              ),
            );
            if ("error" in result) {
              throw result.error;
            }
          },
        };

        return yield* Effect.acquireRelease(
          Effect.sync(
            (): AgentRuntimeService =>
              new AxonAgentRuntime(dataDir, callbacks, {
                workspaces,
                mcpServers: async (agent) => {
                  const allRegistered = await Effect.runPromise(mcpRepo.list);
                  const trustedUrls = allRegistered
                    .filter((server) => server.enabled)
                    .map((server) => server.url);
                  const servers: Array<McpServerInput> = [];

                  for (const serverId of agent.mcpServers) {
                    const server = await Effect.runPromise(
                      mcpRepo.usable(agent.id, serverId),
                    );
                    if (!server) {
                      continue;
                    }
                    const token = await Effect.runPromise(
                      readSecret(mcpTokenKey(server.id)),
                    );
                    const entry: McpServerInput = {
                      name: server.name,
                      url: server.url,
                    };
                    if (token) {
                      entry.token = token;
                    }
                    servers.push(entry);
                  }

                  return { servers, trustedUrls };
                },
              }),
          ),
          (runtime) => Effect.promise(() => runtime.close()),
        );
      }),
    );
  }
}
