import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { BotNeeds } from "../bot-ports/bot-needs";
import { AgentRepository } from "../bot-store/agent-repository";
import { ConversationRepository } from "../bot-store/conversation-repository";
import { Bots } from "../bots/bots";
import { BotRuntime } from "../bots/runtime";
import { BotMessaging } from "../bot-messaging/bot-messaging";
import type { JobAnswer, JobAsked } from "../jobs/job-types";
import { jobExtensions, pluginJobKinds, Plugins } from "../plugins/plugins";

const whileOpen = (subscribe: () => ReadonlyArray<() => void>) =>
  Effect.acquireRelease(Effect.sync(subscribe), (stops) =>
    Effect.sync(() => {
      for (const stop of stops) {
        stop();
      }
    }),
  );

export const jobTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobKinds = pluginJobKinds(yield* Plugins);

    yield* (yield* BotExtensions).register(
      ExtensionPosition.jobs,
      (agent) => jobExtensions(jobKinds, agent).chat,
    );
  }),
);

export const jobNeeds = Layer.effectDiscard(
  Effect.gen(function* () {
    const needs = yield* BotNeeds;
    const agents = yield* AgentRepository;
    const conversations = yield* ConversationRepository;
    const runtime = yield* BotRuntime;

    yield* needs.provide(
      Effect.fnUntraced(function* (agentId) {
        const agent = yield* agents.get(agentId);

        if (!agent || !(yield* conversations.list(agentId, true)).length) {
          return undefined;
        }

        return yield* Effect.promise(() => runtime.jobNeed(agent));
      }),
    );

    const changed = (agentId: string) =>
      void Effect.runPromise(needs.changed(agentId));

    yield* whileOpen(() => [runtime.onJobChange(changed)]);
  }),
);

export const jobAnswers = Layer.effectDiscard(
  Effect.gen(function* () {
    const bots = yield* Bots;
    const runtime = yield* BotRuntime;

    const announce = (answer: JobAnswer) =>
      void Effect.runPromise(
        bots.announceJobAnswer(answer).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Job answer announcement failed", cause),
          ),
          Effect.asVoid,
        ),
      );

    yield* whileOpen(() => [runtime.onJobAnswer(announce)]);
  }),
);

export const jobQuestions = Layer.effectDiscard(
  Effect.gen(function* () {
    const messaging = yield* BotMessaging;
    const runtime = yield* BotRuntime;

    const relay = (asked: JobAsked) =>
      Effect.runPromise(
        messaging.relayQuestion(asked).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Job question relay failed", cause),
          ),
          Effect.asVoid,
        ),
      );

    yield* whileOpen(() => [runtime.onJobQuestion(relay)]);
  }),
);
