import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { Context as PiContext } from "@earendil-works/chord/context";
import { Context, Effect, Layer, Option } from "effect";
import { activeExecution } from "../shared/domain";
import { required } from "../shared/required";
import type { Execution } from "../shared/domain";
import type { Agent } from "../contract/agents";
import { appErrors, pi } from "../shared/app-errors";
import {
  botMessageRequest,
  delegationRequest,
  parseRequestId,
} from "../shared/request-ids";
import { AgentRepository } from "../bot-store/agent-repository";
import { Bots } from "../bots/bots";
import { ExecutionRepository } from "../bot-store/execution-repository";
import { BotRuntime } from "../bots/runtime";
import { InvalidInput, Forbidden, NotFound, Conflict } from "../shared/errors";
import type { AppError } from "../shared/errors";
import { MAX_MESSAGE_CHARS, MAX_WAIT_SECONDS } from "../shared/limits";
import { delegationStore } from "./delegation-store";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { StationToolIO } from "../jobs/station-tools";

export const stationReporter = Effect.gen(function* () {
  const executions = yield* ExecutionRepository;
  const reporter: StationToolIO["reporter"] = async (api, caller) => {
    const inputs = await api.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, api.conversationId);
      return [...(live.run?.inputs ?? [])];
    }, caller.context);
    if (inputs.length !== 1) {
      return undefined;
    }
    const execution = await Effect.runPromise(
      executions.findBySubmission(caller.agentId, String(inputs[0])),
    );
    if (!execution) {
      return undefined;
    }
    const origin = parseRequestId(execution.requestId);
    return origin.kind === "delegate"
      ? { agentId: origin.sourceAgentId, executionId: execution.id }
      : undefined;
  };
  return reporter;
});

type Receipt = {
  executionId: string;
  agentId: string;
  agent: string;
  status: Execution["status"];
};

type DelegationResult = Receipt & {
  error: string | null;
  response: Array<string>;
};

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();

const addressed = (recipient: string) => recipient.trim().replace(/^@/, "");

const checkAborted = (context: PiContext) =>
  Effect.sync(() => context.abortSignal?.throwIfAborted());

const sendableText = (input: {
  message: string;
  requestId: string;
}): Effect.Effect<string, InvalidInput> => {
  const message = input.message.trim();

  if (!message || message.length > MAX_MESSAGE_CHARS) {
    return Effect.fail(
      new InvalidInput({
        message: `A bot message must contain 1–${MAX_MESSAGE_CHARS} characters`,
      }),
    );
  }

  if (!input.requestId) {
    return Effect.fail(
      new InvalidInput({ message: "A bot message needs a request ID" }),
    );
  }

  return Effect.succeed(message);
};

const closingText = (
  status: Execution["status"],
  response: Array<string>,
  error: string | null,
) =>
  response.join("\n\n") ||
  error ||
  (status === "done"
    ? "The bot returned no text answer."
    : "The bot exchange was cancelled.");

const authorize = (from: Agent, target: Agent) => {
  if (!target.enabled || target.id === from.id) {
    return Effect.fail(
      new InvalidInput({ message: "Choose another enabled bot" }),
    );
  }

  return Effect.void;
};

export class BotMessaging extends Context.Service<
  BotMessaging,
  {
    readonly recipients: (
      sourceId: string,
    ) => Effect.Effect<
      Array<{ id: string; name: string; description: string }>,
      AppError
    >;
    readonly send: (
      sourceId: string,
      input: { recipient: string; message: string; requestId: string },
      context?: PiContext,
    ) => Effect.Effect<Receipt, AppError>;
    readonly result: (
      sourceId: string,
      executionId: string,
      options?: { waitMs?: number; context?: PiContext },
    ) => Effect.Effect<DelegationResult, AppError>;
  }
>()("crumble/bot-messaging/BotMessaging") {
  static readonly layer = Layer.effect(
    BotMessaging,
    Effect.gen(function* () {
      const bots = yield* Bots;
      const runtime = yield* BotRuntime;
      const agents = yield* AgentRepository;
      const executions = yield* ExecutionRepository;
      const delegations = yield* delegationStore;

      const source = Effect.fnUntraced(function* (sourceId: string) {
        const found = yield* bots.agent(sourceId);

        if (!found.enabled) {
          return yield* Effect.fail(
            new Forbidden({
              message: "This bot has no permission to message other bots",
            }),
          );
        }

        return found;
      });

      const resolve = Effect.fnUntraced(function* (recipient: string) {
        const reference = addressed(recipient);
        const byId = yield* agents.get(reference);

        if (byId) {
          return byId;
        }

        const matches = (yield* agents.list).filter(
          (agent) => normalize(agent.name) === normalize(reference),
        );

        if (!matches.length) {
          return yield* Effect.fail(
            new NotFound({
              message: "Bot not found; use list_bots to find a recipient",
            }),
          );
        }

        if (matches.length > 1) {
          return yield* Effect.fail(
            new Conflict({
              message: "Bot name is ambiguous; use the ID from list_bots",
            }),
          );
        }

        return required(matches[0], "No bot matched the recipient");
      });

      const assertCanSend = Effect.fnUntraced(function* (sourceId: string) {
        if (
          (yield* executions.active(sourceId)).some(
            (execution) =>
              parseRequestId(execution.requestId).kind === "delegate",
          )
        ) {
          return yield* Effect.fail(
            new Conflict({
              message: "Delegated tasks cannot start further delegations",
            }),
          );
        }
      });

      const exchange = Effect.fnUntraced(function* (
        sourceId: string,
        executionId: string,
      ) {
        const saved = yield* delegations.receipt(executionId);
        const from = yield* source(sourceId);

        if (saved?.sourceAgentId !== from.id) {
          return yield* Effect.fail(
            new NotFound({ message: "Delegation receipt not found" }),
          );
        }
        const execution = yield* executions.get(executionId);

        if (!execution || execution.agentId !== saved.targetAgentId) {
          return yield* Effect.fail(
            new NotFound({ message: "Delegation execution not found" }),
          );
        }

        return execution;
      });

      const receipt = Effect.fnUntraced(function* (execution: Execution) {
        return {
          executionId: execution.id,
          agentId: execution.agentId,
          agent: (yield* bots.agent(execution.agentId)).name,
          status: execution.status,
        };
      });

      const record = Effect.fnUntraced(function* (
        sourceId: string,
        execution: Execution,
        status: "sent" | "done" | "failed" | "cancelled",
        content: string,
      ) {
        const from = yield* bots.agent(sourceId);
        const target = yield* bots.agent(execution.agentId);

        const [sender, receiver] =
          status === "done" ? [target, from] : [from, target];

        yield* bots.recordBotMessage(
          sourceId,
          {
            content,
            communication: {
              executionId: execution.id,
              fromAgentId: sender.id,
              fromName: sender.name,
              toAgentId: receiver.id,
              toName: receiver.name,
              status,
            },
          },
          botMessageRequest(execution.id, status),
        );
      });

      const awaitTurn = (
        execution: Execution,
        submissionId: string,
        waitMs: number,
        context: PiContext,
      ) =>
        bots.agent(execution.agentId).pipe(
          Effect.flatMap((target) =>
            Effect.tryPromise({
              try: (signal) =>
                runtime.wait(
                  submissionId,
                  target,
                  withAbortSignal(signal, context),
                ),
              catch: (error) => error,
            }),
          ),
          Effect.timeoutOption(waitMs),
          Effect.catch((error) =>
            checkAborted(context).pipe(
              Effect.andThen(appErrors(Effect.fail(error))),
              Effect.as(Option.none()),
            ),
          ),
        );

      const turnResponse = (
        answering: Agent,
        { status, submissionId, conversationId }: Execution,
      ): Effect.Effect<Array<string>, AppError> =>
        status === "done" && submissionId
          ? pi(() => runtime.response(answering, conversationId, submissionId))
          : Effect.succeed([]);

      const reserveTarget = Effect.fnUntraced(function* (
        from: Agent,
        addressee: string,
        requestId: string,
        message: string,
      ) {
        const saved = yield* delegations.request(requestId);
        const recipient = normalize(addressed(addressee));

        const target =
          saved?.recipient === recipient
            ? yield* bots.agent(saved.targetAgentId)
            : yield* resolve(addressee);

        yield* authorize(from, target);

        if (
          saved &&
          (saved.targetAgentId !== target.id || saved.message !== message)
        ) {
          return yield* Effect.fail(
            new Conflict({
              message: "Request ID already used for a different bot message",
            }),
          );
        }

        if (!saved) {
          yield* delegations.reserve({
            requestId,
            sourceAgentId: from.id,
            targetAgentId: target.id,
            recipient,
            message,
          });
        }

        return target;
      });

      const waitedFor = Effect.fnUntraced(function* (
        sourceId: string,
        execution: Execution,
        waitMs: number,
        context: PiContext,
      ) {
        if (
          !activeExecution(execution) ||
          !execution.submissionId ||
          waitMs <= 0
        ) {
          return execution;
        }

        yield* awaitTurn(execution, execution.submissionId, waitMs, context);

        return yield* exchange(sourceId, execution.id);
      });

      return BotMessaging.of({
        recipients: Effect.fn("BotMessaging.recipients")(function* (
          sourceId: string,
        ) {
          const from = yield* source(sourceId);

          return (yield* agents.list)
            .filter((agent) => agent.id !== from.id && agent.enabled)
            .map(({ id, name, description }) => ({ id, name, description }));
        }),
        send: Effect.fn("BotMessaging.send")(function* (
          sourceId: string,
          input: { recipient: string; message: string; requestId: string },
          context: PiContext = BACKGROUND_CONTEXT,
        ) {
          yield* checkAborted(context);
          const from = yield* source(sourceId);
          const message = yield* sendableText(input);
          yield* assertCanSend(from.id);

          const requestId = delegationRequest(from.id, input.requestId);

          const target = yield* reserveTarget(
            from,
            input.recipient,
            requestId,
            message,
          );

          const chat = yield* bots.chat(target.id);
          yield* checkAborted(context);
          yield* authorize(
            yield* source(from.id),
            yield* bots.agent(target.id),
          );
          yield* assertCanSend(from.id);
          const existing = yield* executions.getByRequest(chat.id, requestId);

          if (!existing && (yield* executions.active(target.id)).length >= 4) {
            return yield* Effect.fail(
              new Conflict({
                message:
                  "This bot already has four active tasks; try again later",
              }),
            );
          }
          const execution = yield* bots.send(chat.id, message, requestId);
          yield* delegations.saveReceipt({
            executionId: execution.id,
            sourceAgentId: from.id,
            targetAgentId: target.id,
          });
          yield* record(from.id, execution, "sent", message);

          return yield* receipt(execution);
        }),
        result: Effect.fn("BotMessaging.result")(function* (
          sourceId: string,
          executionId: string,
          options: { waitMs?: number; context?: PiContext } = {},
        ) {
          const first = yield* exchange(sourceId, executionId);
          const context = options.context ?? BACKGROUND_CONTEXT;
          yield* checkAborted(context);

          const waitMs = Math.min(
            MAX_WAIT_SECONDS * 1000,
            Math.max(0, options.waitMs ?? 0),
          );

          const execution = yield* waitedFor(sourceId, first, waitMs, context);
          const answering = yield* bots.agent(execution.agentId);
          const { status, error } = execution;
          const response = yield* turnResponse(answering, execution);

          yield* exchange(sourceId, executionId);

          if (status !== "pending" && status !== "running") {
            yield* record(
              sourceId,
              execution,
              status,
              closingText(status, response, error),
            );
          }

          yield* exchange(sourceId, executionId);

          return {
            ...(yield* receipt(execution)),
            status,
            error,
            response,
          };
        }),
      });
    }),
  );
}
