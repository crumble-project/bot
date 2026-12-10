import { Effect, Layer, ManagedRuntime } from "effect";
import type { StationJobApi } from "../jobs/station-api";
import { botsContext } from "./bots-context";
import { botsService } from "./bots-service";
import type { EventRepository } from "../event-sources/event-repository";
import type { ScheduleRepository } from "../automations/schedule-repository";
import type { ScriptRunRepository } from "../automations/script-run-repository";
import type { ProductDatabase } from "../shared/product-database";
import type { Runner } from "../shared/runner";
import type { SettingsRepository } from "../shared/settings-repository";
import type { AgentRepository } from "../bot-store/agent-repository";
import { Bots, botsAccess } from "./bots";
import type { BotsAccess } from "./bots";
import type { BotDeletion } from "../bot-ports/bot-deletion";
import type { BotNeeds } from "../bot-ports/bot-needs";
import type { BotNotices } from "../bot-ports/bot-notices";
import type { ConversationRepository } from "../bot-store/conversation-repository";
import type { ExecutionRepository } from "../bot-store/execution-repository";
import { BotRuntime } from "./runtime";
import type { AgentRuntimeService } from "./runtime";
import type { Library } from "../files/library";
import type { ChatAttention } from "../push/chat-attention";

type StandaloneServices =
  | Bots
  | BotRuntime
  | AgentRepository
  | ConversationRepository
  | ExecutionRepository
  | SettingsRepository
  | ScheduleRepository
  | ScriptRunRepository
  | EventRepository
  | BotNeeds
  | BotNotices
  | BotDeletion
  | ProductDatabase
  | Library
  | ChatAttention;

type StoreServices = Exclude<StandaloneServices, Bots | BotRuntime>;

type StandaloneStore = { runtime: Runner<StoreServices>; close(): void };

type StandaloneBots<S extends StandaloneStore, R> = BotsAccess & {
  store: S;
  core: S["runtime"];
  runtime: R;
  effects: Runner<StandaloneServices>;
  close(): Promise<void>;
};

export function standaloneBots<
  S extends StandaloneStore,
  R extends AgentRuntimeService = AgentRuntimeService,
>(store: S, runtime: R, station?: StationJobApi): StandaloneBots<S, R> {
  const bots = ManagedRuntime.make(
    (station
      ? Layer.effect(
          Bots,
          Effect.gen(function* () {
            return Bots.of(botsService(yield* botsContext, station));
          }),
        )
      : Bots.layer
    ).pipe(
      Layer.provideMerge(Layer.succeed(BotRuntime, runtime)),
      Layer.provideMerge(
        Layer.succeedContext(
          store.runtime.runSync(Effect.context<StoreServices>()),
        ),
      ),
    ),
  );

  return {
    ...botsAccess(bots),
    store,
    core: store.runtime,
    runtime,
    effects: bots,
    close: async () => {
      await bots.dispose();
      await runtime.close();
      store.close();
    },
  };
}
