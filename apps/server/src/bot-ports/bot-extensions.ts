import { Context, Effect, Layer, Ref } from "effect";
import type { Scope } from "effect";
import type { Agent } from "../contract/agents";
import type { BotToolGroup } from "./bot-tools";
import { makeScopedList } from "./scoped-registry";

export type ExtensionSource = (
  agent: Agent,
) => Array<BotToolGroup> | Promise<Array<BotToolGroup>>;

export class BotExtensions extends Context.Service<
  BotExtensions,
  {
    readonly register: (
      position: number,
      source: ExtensionSource,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly forAgent: (agent: Agent) => Promise<Array<BotToolGroup>>;
  }
>()("crumble/bot-ports/BotExtensions") {
  static readonly layer = Layer.effect(
    BotExtensions,
    Effect.gen(function* () {
      const sources = yield* makeScopedList<{
        position: number;
        source: ExtensionSource;
      }>((a, b) => a.position - b.position);

      const forAgent = async (agent: Agent) => {
        const current = Effect.runSync(Ref.get(sources.ref));

        return (
          await Promise.all(current.map(async (entry) => entry.source(agent)))
        ).flat();
      };

      return BotExtensions.of({
        register: (position, source) => sources.register({ position, source }),
        forAgent,
      });
    }),
  );
}

export const ExtensionPosition = {
  integrations: 10,
  coordination: 20,
  historyTools: 40,
  schedules: 50,
  eventPayload: 55,
  display: 60,
  sendFile: 61,
  desktopScreenshot: 62,
  webSearch: 65,
  reaction: 70,
  markQuestion: 72,
  workspace: 80,
  desktop: 82,
  botRequests: 85,
} as const;
