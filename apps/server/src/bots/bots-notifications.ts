import { Effect } from "effect";
import { logged } from "../shared/app-errors";
import { activeExecution } from "../shared/domain";
import type { Execution } from "../shared/domain";
import type { Activity } from "./bots";
import type { BotsContext } from "./bots-context";
import type { BotsStatus } from "./bots-status";

export type BotsNotifications = ReturnType<typeof botsNotifications>;

export const botsNotifications = (context: BotsContext, status: BotsStatus) => {
  const { activityListeners, executions, listeners, scope } = context;
  const { settledListeners } = context;

  const subscribe = (conversationId: string, callback: () => void) =>
    listeners.add(conversationId, callback);

  const onActivity = (callback: (event: Activity) => void) => {
    activityListeners.add(callback);

    return () => {
      activityListeners.delete(callback);
    };
  };

  const onSettled = (
    callback: (execution: Execution) => void | Promise<void>,
  ) => {
    settledListeners.add(callback);

    return () => {
      settledListeners.delete(callback);
    };
  };

  const changed = (conversationId: string) =>
    Effect.sync(() => listeners.notify(conversationId)).pipe(
      Effect.andThen(status.conversationChanged(conversationId)),
    );

  const emit = (event: Activity) =>
    Effect.sync(() => {
      for (const listener of activityListeners) {
        listener(event);
      }
    });

  const settled = Effect.fnUntraced(function* (executionId: string) {
    const execution = yield* executions.get(executionId);

    if (!execution || activeExecution(execution)) {
      return;
    }

    for (const listener of settledListeners) {
      yield* Effect.tryPromise(async () => listener(execution)).pipe(
        logged("Settled execution handler failed", executionId),
        Effect.forkIn(scope),
      );
    }
  });

  const record = Effect.fnUntraced(function* (
    execution: Execution,
    patch: Pick<Execution, "status"> & Partial<Pick<Execution, "error">>,
  ) {
    const current = yield* executions.get(execution.id);

    if (
      !current ||
      current.status === "cancelled" ||
      current.status === "done"
    ) {
      return false;
    }

    yield* executions.update(execution.id, patch);

    return true;
  });

  const settle = Effect.fnUntraced(function* (
    execution: Execution,
    patch: Parameters<typeof record>[1],
  ) {
    if (!(yield* record(execution, patch))) {
      return false;
    }

    yield* changed(execution.conversationId);
    yield* settled(execution.id);

    return true;
  });

  return {
    subscribe,
    onActivity,
    onSettled,
    changed,
    emit,
    settled,
    record,
    settle,
  };
};
