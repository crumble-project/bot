import { defineExtension } from "@earendil-works/pi-durable";
import { Effect, Layer, Option } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { runnerOf } from "../shared/runner";
import { BotWorkspaces } from "../workspaces/workspace";
import {
  beginDesktopTurn,
  computerUseTool,
  desktopLocks,
} from "./computer-use";
import type { ControlGate } from "./computer-use";
import { DesktopControl } from "./desktop-control";
import { desktopFillsAccess } from "./desktop-fill-repository";
import type { DesktopFillRepository } from "./desktop-fill-repository";

const DESKTOP_TOOLS = "desktop-tools";
const OWNER_WAIT = "10 minutes";

export const desktopTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const workspaces = yield* BotWorkspaces;

    if (!workspaces?.desktop) {
      return;
    }
    const control = yield* DesktopControl;
    const context = yield* Effect.context<DesktopFillRepository>();
    const gates = new Map<string, ControlGate>();
    const lockFor = desktopLocks();

    const gateFor = (agentId: string, conversationId: string) => {
      const key = `${agentId}:${conversationId}`;
      let gate = gates.get(key);

      if (!gate) {
        gate = {
          untilBot: (piContext) =>
            Effect.runPromise(
              control
                .untilBot(agentId)
                .pipe(
                  Effect.timeoutOption(OWNER_WAIT),
                  Effect.map(Option.getOrUndefined),
                ),
              { signal: piContext.abortSignal },
            ),
        };
        gates.set(key, gate);
      }

      return gate;
    };

    yield* (yield* BotExtensions).register(
      ExtensionPosition.desktop,
      (agent) => [
        defineExtension({
          name: DESKTOP_TOOLS,
          tools: [
            computerUseTool({
              gateFor: (conversationId) => gateFor(agent.id, conversationId),
              fills: desktopFillsAccess(runnerOf(context), agent.id),
              lock: lockFor(agent.id),
              begin: (piContext) =>
                beginDesktopTurn(
                  {
                    keepAwake: () => workspaces.keepAwake(agent.id),
                    start: (startContext) =>
                      Effect.runPromise(workspaces.startDesktop(agent.id), {
                        signal: startContext.abortSignal,
                      }),
                  },
                  piContext,
                ),
            }),
          ],
        }),
      ],
    );
  }),
);
