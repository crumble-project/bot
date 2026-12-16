import { chmodSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { randomBytes } from "node:crypto";
import { Effect, Layer, ManagedRuntime } from "effect";
import type { Scope } from "effect";
import { BotRuntime } from "../bots/runtime";
import { axonFromEnv } from "../axon/engine";
import { startGuestRelay } from "../axon/guest-relay";
import { Bots, botsAccess } from "../bots/bots";
import { BotMessaging } from "../bot-messaging/bot-messaging";
import { BotActivity } from "../bots/bot-activity";
import { BotExtensions } from "../bot-ports/bot-extensions";
import { markQuestionTools } from "../bots/mark-question";
import { reactionTools } from "../bots/reaction";
import { configuredWebSearchTools } from "../web-search/web-search-tools";
import { Scheduler, schedulerAccess } from "../automations/scheduler";
import type { SchedulerAccess } from "../automations/scheduler";
import { BotSchedules, scheduleTools } from "../automations/bot-schedules";
import { Automations } from "../automations/automations";
import { AutomationDispatch } from "../automations/automation-dispatch";
import { ScriptRuns, scriptRunRetention } from "../automations/script-runs";
import { createAPI } from "./api";
import type { ApiServices } from "./api";
import { historyTools } from "../history/history-tools";
import {
  integrationTools,
  McpIntegrations,
} from "../integrations/integrations";
import { McpServers } from "../integrations/mcp-servers";
import type { ClientDocument } from "../integrations/mcp-oauth";
import { coordinationTools } from "../bot-messaging/coordination";
import { displayTools } from "../display/display";
import { sendFileTools } from "../files/send-file";
import { ViewerTickets } from "../bot-desktop/desktop-viewer";
import type { Workspaces } from "../workspaces/workspace";
import { acquireWorkspaces } from "../workspaces/machine-workspaces";
import { ProviderModels, accountModels } from "../providers/providers";
import { ProviderSignIns } from "../providers/provider-auth";
import { credentialInterception } from "../credentials/credential-interception";
import { credentialsAccess } from "../credentials/credentials";
import { coreLayer } from "./core-layer";
import type { CoreServices } from "./core-layer";
import { runnerOf } from "../shared/runner";
import { builtinPlugins, builtinVendors } from "./builtin-plugins";
import { workspaceTools } from "../workspaces/workspace-tools";
import { WorkspacePackages } from "../workspaces/workspace-packages";
import {
  pluginProviders,
  Plugins,
  pluginWorkspaces,
  pluginWebSearchProviders,
  assertVendorIds,
} from "../plugins/plugins";
import { WEB_SEARCH_PROVIDER_IDS } from "../shared/vendors";
import { BotDeletion } from "../bot-ports/bot-deletion";
import { logged } from "../shared/app-errors";
import { BotWorkspaces } from "../workspaces/workspace";
import { desktopKeepAwake } from "../bot-desktop/keep-awake";
import { desktopTools } from "../bot-desktop/desktop-tools";
import { desktopScreenshotTools } from "../bot-desktop/desktop-screenshot";
import { AgentRepository } from "../bot-store/agent-repository";
import { BotRequests, botRequestTools } from "../bot-requests/bot-requests";
import { botSecretUseRetention } from "../bot-secrets/bot-secret-uses";
import { Secrets, secretText } from "../secrets/secrets";
import { MessageGateway } from "../message-gateway/message-gateway";
import { EventRelay } from "../event-sources/event-relay";
import { EventSources } from "../event-sources/event-sources";
import { EventDispatcher } from "../automations/event-dispatcher";
import { eventPayloadTools } from "../automations/event-tools";
import type { ServerSettings } from "./server-settings";

export type TenantOptions = {
  dataDir: string;
  oauthClient?: ClientDocument | undefined;
  workspaceEnv: Record<string, string | undefined>;
  workspaceTemplateDir: string;
  workspaces?:
    | Effect.Effect<Workspaces | undefined, never, Scope.Scope>
    | undefined;
  serverSettings: () => ServerSettings;
  tenantId: string;
};

export type TenantRuntime = {
  app: ReturnType<typeof createAPI>;
  token: string;
  workspaces: Workspaces | undefined;

  removeWorkspaces: () => Promise<void>;

  announcePins: (pins: Array<string>) => void;
  close: () => Promise<void>;
};

function accountLayer(options: TenantOptions, dataDir: string) {
  const base = BotExtensions.layer.pipe(Layer.provideMerge(coreLayer(dataDir)));
  const packages = new WorkspacePackages(dataDir);

  const workspaces = Layer.unwrap(
    Effect.gen(function* () {
      const { serverSettings } = options;
      const run = runnerOf(yield* Effect.context<CoreServices>());
      const credentials = credentialInterception(run);

      const machineOptions = {
        dataDir,
        namePrefix: `crumble-${options.tenantId.replaceAll(/[^A-Za-z0-9_-]/g, "-")}`,
        size: () => ({
          cpus: serverSettings().workspaceCpus,
          memoryMib: serverSettings().workspaceMemoryMib,
        }),
        templateCacheDir: options.workspaceTemplateDir,
        intercept: credentials.intercept,
        guest: async (agentId: string) => {
          const setup = await credentials.guest(agentId);

          return {
            ...setup,
            commands: [
              ...setup.commands,
              ...(await packages.bootCommands(agentId)),
            ],
          };
        },
      };

      return BotWorkspaces.layer(
        options.workspaces ??
          acquireWorkspaces(() =>
            pluginWorkspaces(
              builtinVendors,
              options.workspaceEnv,
              machineOptions,
            ),
          ),
      );
    }),
  );

  const plugins = Layer.effect(
    Plugins,
    Effect.gen(function* () {
      const installed = builtinPlugins({
        secret: secretText(yield* Secrets),
        env: process.env,
      });

      assertVendorIds(
        "web search provider",
        WEB_SEARCH_PROVIDER_IDS,
        pluginWebSearchProviders(installed).map((provider) => provider.id),
      );

      return installed;
    }),
  );

  const models = Layer.unwrap(
    Effect.flatMap(Plugins, (installed) =>
      Effect.succeed(
        ProviderModels.layer(accountModels, pluginProviders(installed)),
      ),
    ),
  );

  const integrations = McpServers.layer.pipe(
    Layer.provideMerge(
      McpIntegrations.layer({ oauthClient: options.oauthClient }),
    ),
  );

  const runtime = Layer.unwrap(
    Effect.gen(function* () {
      const workspaces = yield* BotWorkspaces;
      const credentials = credentialsAccess(
        runnerOf(yield* Effect.context<CoreServices>()),
      );

      const axon = axonFromEnv(process.env);
      const relay =
        axon && workspaces
          ? yield* Effect.acquireRelease(
              Effect.promise(() =>
                startGuestRelay((agentId) =>
                  Effect.runPromise(
                    workspaces.axonGuest(agentId, credentials.env(agentId)),
                  ),
                ),
              ),
              (opened) => Effect.promise(() => opened.close()),
            )
          : undefined;

      return BotRuntime.layer(join(dataDir, "agents"), {
        workspaceAvailable: workspaces !== undefined,
        env: (agent) => workspaces?.env(agent.id, credentials.env(agent.id)),
        axon: axon && {
          ...axon,
          ...(relay && {
            guest: async (agentId: string) => relay.grant(agentId),
          }),
        },
      });
    }),
  );

  const bots = BotMessaging.layer.pipe(Layer.provideMerge(Bots.layer));

  const activity = Layer.effect(
    BotActivity,
    Effect.flatMap(Bots, (service) =>
      Effect.succeed(
        BotActivity.of({
          subscribe: (listener) => service.onActivity(listener),
        }),
      ),
    ),
  );

  const dispatch = Layer.effect(
    AutomationDispatch,
    Effect.flatMap(Bots, (service) => Effect.succeed(service.dispatch)),
  );

  const automations = Automations.layer.pipe(Layer.provide(dispatch));

  const scheduler = Scheduler.layer.pipe(Layer.provide(automations));

  const schedules = BotSchedules.layer;
  const botRequests = BotRequests.layer;

  const leaves = Layer.mergeAll(
    workspaceTools(packages),
    sendFileTools,
    desktopTools,
    coordinationTools,
    scheduleTools,
    eventPayloadTools,
    botRequestTools,
    historyTools,
    desktopKeepAwake,
    desktopScreenshotTools,
    MessageGateway.layer,
    EventSources.layer.pipe(Layer.provideMerge(EventRelay.layer)),
    EventDispatcher.layer.pipe(Layer.provide(automations)),
    scriptRunRetention,
    botSecretUseRetention,
  );

  const conversations = Layer.mergeAll(scheduler, activity);

  const sandboxedTools = Layer.mergeAll(
    integrationTools,
    displayTools,
    configuredWebSearchTools,
    reactionTools,
    markQuestionTools,
  );

  const signIns = Layer.mergeAll(ProviderSignIns.layer, integrations);

  return leaves.pipe(
    Layer.provideMerge(schedules),
    Layer.provideMerge(botRequests),
    Layer.provideMerge(conversations),
    Layer.provideMerge(ScriptRuns.layer),
    Layer.provideMerge(workspaceCleanup),
    Layer.provideMerge(bots),
    Layer.provideMerge(runtime),
    Layer.provideMerge(sandboxedTools),
    Layer.provideMerge(signIns),
    Layer.provideMerge(models),
    Layer.provideMerge(plugins),
    Layer.provideMerge(workspaces),
    Layer.provideMerge(base),
  );
}

const removeWorkspace = (workspaces: Workspaces, agentId: string) =>
  workspaces
    .remove(agentId)
    .pipe(logged("Removing a deleted bot's workspace failed", agentId));

const workspaceCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const workspaces = yield* BotWorkspaces;

    if (workspaces) {
      yield* (yield* BotDeletion).register((agentId) =>
        Effect.succeed(removeWorkspace(workspaces, agentId)),
      );
    }
  }),
);

const removeAccountWorkspaces = Effect.fnUntraced(function* (
  workspaces: Workspaces | undefined,
) {
  if (!workspaces) {
    return;
  }

  const bots = yield* (yield* AgentRepository).list;

  yield* Effect.forEach(bots, (bot) => removeWorkspace(workspaces, bot.id), {
    concurrency: "unbounded",
    discard: true,
  });
}, logged("Removing an account's workspaces failed"));

const resumeAccount = Effect.fnUntraced(function* (scheduler: SchedulerAccess) {
  yield* (yield* Bots).recover;
  yield* (yield* ScriptRuns).recover;
  yield* (yield* MessageGateway).start;
  yield* (yield* EventRelay).start;
  yield* (yield* EventDispatcher).start;
  scheduler.start();
});

export async function createTenant(
  options: TenantOptions,
): Promise<TenantRuntime> {
  const dataDir = resolve(options.dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);

  const account = ManagedRuntime.make(accountLayer(options, dataDir));

  try {
    return await account.runPromise(
      Effect.gen(function* () {
        const service = botsAccess(runnerOf(yield* Effect.context<Bots>()));

        const run = runnerOf(yield* Effect.context<ApiServices>());
        const scheduler = schedulerAccess(run);
        const token = randomBytes(32).toString("hex");

        const app = createAPI(
          { ...service, core: run, runtime: yield* BotRuntime },
          token,
          {
            viewerTickets: new ViewerTickets(Date.now, options.tenantId),
          },
        );

        yield* resumeAccount(scheduler);

        const workspaces = yield* BotWorkspaces;

        return {
          app,
          token,
          workspaces,
          removeWorkspaces: () =>
            account.runPromise(removeAccountWorkspaces(workspaces)),
          announcePins: (pins) =>
            service.announce({ type: "pins", pinnedConversations: pins }),
          close: () => account.dispose(),
        };
      }),
    );
  } catch (error) {
    await account.dispose().catch(() => {});
    throw error;
  }
}
