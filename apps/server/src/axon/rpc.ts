import type { JsonValue } from "@earendil-works/chord";
import { isJsonValue } from "@earendil-works/chord";

export type JsonObject = { [key: string]: JsonValue };

export type AxonLaunch = {
  bin: string;
  storageDir: string;
  resume?: string;
  env: Record<string, string>;
  cwd: string;
  config: JsonObject;
};

export class AxonRpcError extends Error {
  readonly code: string;
  readonly reason?: string;

  constructor(code: string, message: string, reason?: string) {
    super(message);
    this.name = "AxonRpcError";
    this.code = code;
    if (reason !== undefined) {
      this.reason = reason;
    }
  }
}

export type AxonNotification = { type: string; [key: string]: JsonValue };

export type OperationFinished = {
  operation_id: string;
  outcome: "completed" | "aborted" | "failed";
  error: JsonValue;
  undelivered_request_ids: Array<number>;
  settled?: JsonValue;
};

export interface AxonProcess {
  readonly sessionId: string;
  readonly state: JsonObject;
  request(method: string, params: JsonObject): Promise<JsonValue>;
  onNotification(
    listener: (notification: AxonNotification) => void,
  ): () => void;
  finished(operationId: string): Promise<OperationFinished>;
  shutdown(): Promise<void>;
  kill(): void;
  readonly exited: Promise<number | null>;
}

const STDERR_TAIL_BYTES = 8192;
const RECENT_FINISHES = 64;
const SHUTDOWN_WAIT_MS = 5000;

type Waiter<T> = { resolve(value: T): void; reject(error: AxonRpcError): void };

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: JsonValue | undefined) =>
  typeof value === "string" ? value : undefined;

const rpcError = (
  body: JsonValue | undefined,
  context: string,
): AxonRpcError => {
  if (!isObject(body)) {
    return new AxonRpcError(
      "invalid_stream",
      `${context}: malformed error reply`,
    );
  }
  const code = text(body["code"]) ?? "unknown";
  return new AxonRpcError(
    code,
    `${context}: ${text(body["message"]) ?? code}`,
    text(body["reason"]),
  );
};

const operationFinished = (
  frame: JsonObject,
): OperationFinished | undefined => {
  const operationId = frame["operation_id"];
  const outcome = frame["outcome"];
  const undelivered = frame["undelivered_request_ids"];
  if (
    typeof operationId !== "string" ||
    (outcome !== "completed" &&
      outcome !== "aborted" &&
      outcome !== "failed") ||
    !Array.isArray(undelivered)
  ) {
    return undefined;
  }
  const requestIds = undelivered.filter((id) => typeof id === "number");
  if (requestIds.length !== undelivered.length) {
    return undefined;
  }
  const finish: OperationFinished = {
    operation_id: operationId,
    outcome,
    error: frame["error"] ?? null,
    undelivered_request_ids: requestIds,
  };
  const settled = frame["settled"];
  if (settled !== undefined) {
    finish.settled = settled;
  }
  return finish;
};

const spawn = (launch: AxonLaunch) => {
  try {
    return Bun.spawn(
      [
        launch.bin,
        "rpc",
        "stdio",
        ...(launch.resume === undefined ? [] : ["--resume", launch.resume]),
      ],
      {
        cwd: launch.cwd,
        env: launch.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  } catch (error) {
    throw new AxonRpcError(
      "spawn_failed",
      `could not start ${launch.bin}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

export async function startAxon(launch: AxonLaunch): Promise<AxonProcess> {
  const proc = spawn(launch);

  let nextId = 1;
  let closed: AxonRpcError | undefined;
  let stderrTail = "";
  const pending = new Map<number, Waiter<JsonValue>>();
  const listeners = new Set<(notification: AxonNotification) => void>();
  const finishes = new Map<string, OperationFinished>();
  const finishWaiters = new Map<string, Array<Waiter<OperationFinished>>>();

  const withStderr = (message: string) => {
    const tail = stderrTail.trim();
    return tail === "" ? message : `${message}\n${tail}`;
  };

  const kill = () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
    }
  };

  const fail = (error: AxonRpcError) => {
    if (closed !== undefined) {
      return;
    }
    closed = error;
    for (const waiter of pending.values()) {
      waiter.reject(error);
    }
    pending.clear();
    for (const waiters of finishWaiters.values()) {
      for (const waiter of waiters) {
        waiter.reject(error);
      }
    }
    finishWaiters.clear();
  };

  const invalid = (message: string) => {
    fail(new AxonRpcError("invalid_stream", withStderr(message)));
    kill();
  };

  const recordFinish = (finish: OperationFinished) => {
    finishes.delete(finish.operation_id);
    finishes.set(finish.operation_id, finish);
    if (finishes.size > RECENT_FINISHES) {
      const oldest = finishes.keys().next().value;
      if (oldest !== undefined) {
        finishes.delete(oldest);
      }
    }
    const waiters = finishWaiters.get(finish.operation_id) ?? [];
    finishWaiters.delete(finish.operation_id);
    for (const waiter of waiters) {
      waiter.resolve(finish);
    }
  };

  const handleNotification = (frame: JsonObject, type: string) => {
    const notification = { ...frame, type } satisfies AxonNotification;
    for (const listener of listeners) {
      try {
        listener(notification);
      } catch (error) {
        reportError(error);
      }
    }
    if (type !== "operation_finished") {
      return;
    }
    const finish = operationFinished(frame);
    if (finish === undefined) {
      invalid("axon sent a malformed operation_finished");
      return;
    }
    recordFinish(finish);
  };

  const handleFrame = (frame: JsonValue) => {
    if (!isObject(frame)) {
      invalid("axon sent a frame that is not an object");
      return;
    }
    const type = text(frame["type"]);
    if (type !== undefined) {
      handleNotification(frame, type);
      return;
    }
    const id = frame["id"];
    if (id === null) {
      fail(rpcError(frame["error"], "axon connection error"));
      kill();
      return;
    }
    const waiter = typeof id === "number" ? pending.get(id) : undefined;
    if (typeof id !== "number" || waiter === undefined) {
      invalid("axon sent a reply for an unknown request");
      return;
    }
    pending.delete(id);
    if ("error" in frame) {
      waiter.reject(rpcError(frame["error"], "axon request failed"));
    } else {
      waiter.resolve(frame["result"] ?? null);
    }
  };

  const readStdout = async () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0 && closed === undefined) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        let frame: unknown;
        try {
          frame = JSON.parse(line);
        } catch {
          invalid("axon sent invalid JSON");
          return;
        }
        if (!isJsonValue(frame)) {
          invalid("axon sent invalid JSON");
          return;
        }
        handleFrame(frame);
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer !== "") {
      invalid("axon output ended with a partial line");
    }
  };

  const readStderr = async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(
        -STDERR_TAIL_BYTES,
      );
    }
  };

  const stdoutDone = readStdout().catch(() =>
    invalid("could not read axon output"),
  );
  const stderrDone = readStderr().catch(() => undefined);
  const exited = proc.exited.then(() => proc.exitCode);
  const done = Promise.all([exited, stdoutDone, stderrDone]).then(([code]) => {
    const status =
      code === null ? `signal ${proc.signalCode}` : `status ${code}`;
    fail(
      new AxonRpcError(
        "process_exited",
        withStderr(`axon exited with ${status}`),
      ),
    );
  });

  const request = (method: string, params: JsonObject): Promise<JsonValue> => {
    if (closed !== undefined) {
      return Promise.reject(closed);
    }
    const id = nextId++;
    return new Promise<JsonValue>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        const lost = () => {
          fail(
            new AxonRpcError(
              "process_exited",
              withStderr(`could not send ${method} to axon`),
            ),
          );
          kill();
        };
        void Promise.resolve(
          proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`),
        ).catch(lost);
        void Promise.resolve(proc.stdin.flush()).catch(lost);
      } catch {
        pending.delete(id);
        reject(
          new AxonRpcError(
            "process_exited",
            withStderr(`could not send ${method} to axon`),
          ),
        );
      }
    });
  };

  const endStdin = () => {
    try {
      void proc.stdin.end();
    } catch {
      kill();
    }
  };

  const waitOrKill = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
    });
    await Promise.race([done, timeout]);
    clearTimeout(timer);
    kill();
    await done;
  };

  let hello: JsonValue;
  try {
    hello = await request("hello", {
      version: 1,
      config: { ...launch.config, storage_dir: launch.storageDir },
    });
  } catch (error) {
    await waitOrKill();
    if (
      error instanceof AxonRpcError &&
      error.code !== "process_exited" &&
      error.code !== "invalid_stream"
    ) {
      throw new AxonRpcError(
        error.code,
        withStderr(error.message),
        error.reason,
      );
    }
    throw error;
  }

  const state = isObject(hello) ? hello["state"] : undefined;
  const sessionId = isObject(state) ? text(state["session_id"]) : undefined;
  if (!isObject(state) || sessionId === undefined) {
    kill();
    await done;
    throw new AxonRpcError(
      "invalid_stream",
      "axon hello reply has no session ID",
    );
  }

  let shuttingDown: Promise<void> | undefined;

  return {
    sessionId,
    state,
    request,
    onNotification(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    finished(operationId) {
      const finish = finishes.get(operationId);
      if (finish !== undefined) {
        return Promise.resolve(finish);
      }
      if (closed !== undefined) {
        return Promise.reject(closed);
      }
      return new Promise<OperationFinished>((resolve, reject) => {
        const waiters = finishWaiters.get(operationId) ?? [];
        waiters.push({ resolve, reject });
        finishWaiters.set(operationId, waiters);
      });
    },
    shutdown() {
      shuttingDown ??= (async () => {
        if (closed === undefined) {
          void request("shutdown", {}).catch(() => undefined);
          endStdin();
        }
        await waitOrKill();
      })();
      return shuttingDown;
    },
    kill,
    exited,
  };
}
