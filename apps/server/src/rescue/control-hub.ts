import { Context, Data, Effect, Layer, Predicate } from "effect";
import { RESCUE_DRIVERS } from "../contract/rescue";
import type { RescueDriver } from "../contract/rescue";

export class RescueEpochConflict extends Data.TaggedError(
  "RescueEpochConflict",
)<{
  driver: RescueDriver;
  controlEpoch: number;
}> {}

export class RescueSandboxLost extends Data.TaggedError("RescueSandboxLost")<{
  message: string;
}> {}

type RescueBrokerErrorFields = {
  code: string;
  message: string;
  driver?: RescueDriver;
  controlEpoch?: number;
};

export class RescueBrokerError extends Data.TaggedError(
  "RescueBrokerError",
)<RescueBrokerErrorFields> {}

export const isRescueEpochConflict = (
  value: unknown,
): value is RescueEpochConflict =>
  Predicate.isTagged(value, "RescueEpochConflict");

export const isRescueSandboxLost = (
  value: unknown,
): value is RescueSandboxLost => Predicate.isTagged(value, "RescueSandboxLost");

export type BrokerJson =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<BrokerJson>
  | { readonly [key: string]: BrokerJson };

export type BrokerReq = {
  id: number;
  method: string;
  role?: "watch" | "driver";
  driver?: RescueDriver;
  expected_epoch?: number;
  epoch?: number;
  params?: BrokerJson;
};

export type BrokerErrorPayload = {
  code: string;
  message: string;
  driver?: RescueDriver;
  epoch?: number;
};

export type BrokerResp = {
  id?: string;
  type?: string;
  result?: BrokerJson;
  error?: BrokerErrorPayload;
  driver?: RescueDriver;
  epoch?: number;
  frame?: BrokerJson;
};

export type RescueControlEvent =
  | {
      type: "axon_event";
      driver?: RescueDriver;
      epoch?: number;
      frame?: BrokerJson;
    }
  | {
      type: "control_changed";
      driver?: RescueDriver;
      epoch?: number;
      frame?: BrokerJson;
    }
  | {
      type: "sandbox_lost";
    };

export type ControlWatchHandle = {
  driver: RescueDriver;
  epoch: number;
  state: BrokerJson | undefined;
  unsubscribe: () => void;
};

export type ControlTakeResult = {
  driver: RescueDriver;
  epoch: number;
};

export type ControlTunnelSocket = {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
};

type PendingRequest = {
  resolve: (resp: BrokerResp) => void;
  reject: (error: unknown) => void;
};

export type ControlTunnelSession = {
  readonly gliaTaskId: string;
  readonly connectionId: string | null;
  readonly socket: ControlTunnelSocket;
  readonly pending: Map<string, PendingRequest>;
  readonly watchers: Set<(event: RescueControlEvent) => void>;
  seq: number;
  closed: boolean;
};

export type RescueControlHubService = {
  readonly isConnected: (gliaTaskId: string) => boolean;
  readonly register: (
    gliaTaskId: string,
    socket: ControlTunnelSocket,
    connectionId?: string | null,
  ) => ControlTunnelSession;
  readonly handleMessage: (session: ControlTunnelSession, raw: string) => void;
  readonly handleClose: (session: ControlTunnelSession) => void;
  readonly closeForConnection: (connectionId: string) => void;
  readonly closeAll: () => void;
  readonly attachWatch: (
    gliaTaskId: string,
    onEvent: (event: RescueControlEvent) => void,
  ) => Promise<ControlWatchHandle>;
  readonly takeControl: (
    gliaTaskId: string,
    driver: RescueDriver,
    expectedEpoch: number,
  ) => Promise<ControlTakeResult>;
  readonly claim: (
    gliaTaskId: string,
    driver: RescueDriver,
    expectedEpoch: number,
  ) => Promise<void>;
  readonly sendRpc: (
    gliaTaskId: string,
    epoch: number,
    method: string,
    params?: BrokerJson,
  ) => Promise<BrokerJson | undefined>;
};

const isJsonObject = (
  value: unknown,
): value is { readonly [key: string]: BrokerJson } =>
  Predicate.isObject(value) && !Array.isArray(value);

const isDriver = (value: unknown): value is RescueDriver =>
  typeof value === "string" &&
  (RESCUE_DRIVERS as ReadonlyArray<string>).includes(value);

const asDriver = (
  value: unknown,
  fallback: RescueDriver = "user",
): RescueDriver => (isDriver(value) ? value : fallback);

const asEpoch = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : fallback;

const parseBrokerError = (value: unknown): BrokerErrorPayload | undefined => {
  if (!isJsonObject(value)) {
    return undefined;
  }

  const code = value["code"];

  if (typeof code !== "string") {
    return undefined;
  }

  const rawMessage = value["message"];
  const payload: BrokerErrorPayload = {
    code,
    message: typeof rawMessage === "string" ? rawMessage : code,
  };

  if (isDriver(value["driver"])) {
    payload.driver = value["driver"];
  }

  if (typeof value["epoch"] === "number") {
    payload.epoch = value["epoch"];
  }

  return payload;
};

const parseBrokerResp = (raw: string): BrokerResp | null => {
  try {
    const parsed: unknown = JSON.parse(raw);

    if (!isJsonObject(parsed)) {
      return null;
    }

    const resp: BrokerResp = {};

    if (typeof parsed["id"] === "string") {
      resp.id = parsed["id"];
    } else if (
      typeof parsed["id"] === "number" &&
      Number.isInteger(parsed["id"])
    ) {
      resp.id = String(parsed["id"]);
    }

    if (typeof parsed["type"] === "string") {
      resp.type = parsed["type"];
    }

    if ("result" in parsed && parsed["result"] !== undefined) {
      resp.result = parsed["result"];
    }

    const error = parseBrokerError(parsed["error"]);

    if (error !== undefined) {
      resp.error = error;
    }

    if (isDriver(parsed["driver"])) {
      resp.driver = parsed["driver"];
    }

    if (typeof parsed["epoch"] === "number") {
      resp.epoch = parsed["epoch"];
    }

    if ("frame" in parsed && parsed["frame"] !== undefined) {
      resp.frame = parsed["frame"];
    }

    return resp;
  } catch {
    return null;
  }
};

const toBrokerError = (payload: BrokerErrorPayload): Error => {
  if (payload.code === "epoch_conflict") {
    return new RescueEpochConflict({
      driver: asDriver(payload.driver),
      controlEpoch: asEpoch(payload.epoch),
    });
  }

  if (payload.code === "sandbox_lost") {
    return new RescueSandboxLost({
      message: payload.message || "sandbox_lost",
    });
  }

  const fields: RescueBrokerErrorFields = {
    code: payload.code,
    message: payload.message,
  };

  if (payload.driver !== undefined) {
    fields.driver = payload.driver;
  }

  if (payload.epoch !== undefined) {
    fields.controlEpoch = payload.epoch;
  }

  return new RescueBrokerError(fields);
};

export function createRescueControlHub(): RescueControlHubService {
  const tunnels = new Map<string, ControlTunnelSession>();

  const failSession = (session: ControlTunnelSession) => {
    if (session.closed) {
      return;
    }

    session.closed = true;

    if (tunnels.get(session.gliaTaskId) === session) {
      tunnels.delete(session.gliaTaskId);
    }

    const lost = new RescueSandboxLost({ message: "sandbox_lost" });

    for (const pending of session.pending.values()) {
      pending.reject(lost);
    }

    session.pending.clear();

    const watchers = Array.from(session.watchers);
    session.watchers.clear();

    for (const notify of watchers) {
      try {
        notify({ type: "sandbox_lost" });
      } catch {
        continue;
      }
    }
  };

  const sendRequest = (
    session: ControlTunnelSession,
    req: Omit<BrokerReq, "id">,
  ): Promise<BrokerResp> => {
    if (session.closed) {
      return Promise.reject(new RescueSandboxLost({ message: "sandbox_lost" }));
    }

    const seq = ++session.seq;
    const id = String(seq);
    const frame: BrokerReq = { id: seq, ...req };

    return new Promise<BrokerResp>((resolve, reject) => {
      session.pending.set(id, { resolve, reject });

      try {
        session.socket.send(JSON.stringify(frame));
      } catch {
        session.pending.delete(id);
        failSession(session);
        reject(new RescueSandboxLost({ message: "sandbox_lost" }));
      }
    });
  };

  const requireSession = (gliaTaskId: string): ControlTunnelSession | null => {
    const session = tunnels.get(gliaTaskId);

    if (!session || session.closed) {
      return null;
    }

    return session;
  };

  return {
    isConnected: (gliaTaskId) => requireSession(gliaTaskId) !== null,

    register: (gliaTaskId, socket, connectionId = null) => {
      const existing = tunnels.get(gliaTaskId);

      if (existing) {
        failSession(existing);

        try {
          existing.socket.close(1000, "Replaced by new control tunnel");
        } catch {
          void 0;
        }
      }

      const session: ControlTunnelSession = {
        gliaTaskId,
        connectionId,
        socket,
        pending: new Map(),
        watchers: new Set(),
        seq: 0,
        closed: false,
      };

      tunnels.set(gliaTaskId, session);

      return session;
    },

    handleMessage: (session, raw) => {
      if (session.closed) {
        return;
      }

      const resp = parseBrokerResp(raw);

      if (!resp) {
        return;
      }

      if (resp.id !== undefined) {
        const pending = session.pending.get(resp.id);

        if (pending) {
          session.pending.delete(resp.id);

          if (resp.error) {
            pending.reject(toBrokerError(resp.error));
          } else {
            pending.resolve(resp);
          }

          return;
        }
      }

      if (resp.type === "axon_event" || resp.type === "control_changed") {
        const event: Extract<
          RescueControlEvent,
          { type: "axon_event" | "control_changed" }
        > = { type: resp.type };

        if (resp.driver !== undefined) {
          event.driver = resp.driver;
        }

        if (resp.epoch !== undefined) {
          event.epoch = resp.epoch;
        }

        if (resp.frame !== undefined) {
          event.frame = resp.frame;
        }

        for (const notify of Array.from(session.watchers)) {
          try {
            notify(event);
          } catch {
            continue;
          }
        }
      }
    },

    handleClose: (session) => {
      failSession(session);
    },

    closeForConnection: (connectionId) => {
      for (const session of Array.from(tunnels.values())) {
        if (session.connectionId === connectionId) {
          failSession(session);

          try {
            session.socket.close(1008, "Connection revoked");
          } catch {
            void 0;
          }
        }
      }
    },

    closeAll: () => {
      for (const session of Array.from(tunnels.values())) {
        failSession(session);

        try {
          session.socket.close(1001, "Server closing");
        } catch {
          void 0;
        }
      }
    },

    attachWatch: async (gliaTaskId, onEvent) => {
      const session = requireSession(gliaTaskId);

      if (!session) {
        throw new RescueSandboxLost({ message: "sandbox_lost" });
      }

      session.watchers.add(onEvent);

      try {
        const resp = await sendRequest(session, {
          method: "attach",
          role: "watch",
        });

        const resultObj = isJsonObject(resp.result) ? resp.result : undefined;
        const driver = asDriver(resultObj?.["driver"] ?? resp.driver);
        const epoch = asEpoch(resultObj?.["epoch"] ?? resp.epoch);

        const state =
          resultObj && "state" in resultObj ? resultObj["state"] : resp.result;

        return {
          driver,
          epoch,
          state,
          unsubscribe: () => {
            session.watchers.delete(onEvent);
          },
        };
      } catch (error) {
        session.watchers.delete(onEvent);
        throw error;
      }
    },

    takeControl: async (gliaTaskId, driver, expectedEpoch) => {
      const session = requireSession(gliaTaskId);

      if (!session) {
        throw new RescueSandboxLost({ message: "sandbox_lost" });
      }

      const resp = await sendRequest(session, {
        method: "take_control",
        driver,
        expected_epoch: expectedEpoch,
      });

      const resultObj = isJsonObject(resp.result) ? resp.result : undefined;

      return {
        driver: asDriver(resultObj?.["driver"] ?? resp.driver, driver),
        epoch: asEpoch(resultObj?.["epoch"] ?? resp.epoch, expectedEpoch + 1),
      };
    },

    claim: async (gliaTaskId, driver, expectedEpoch) => {
      const session = requireSession(gliaTaskId);

      if (!session) {
        throw new RescueSandboxLost({ message: "sandbox_lost" });
      }

      await sendRequest(session, {
        method: "attach",
        role: "driver",
        driver,
        expected_epoch: expectedEpoch,
      });
    },

    sendRpc: async (gliaTaskId, epoch, method, params) => {
      const session = requireSession(gliaTaskId);

      if (!session) {
        throw new RescueSandboxLost({ message: "sandbox_lost" });
      }

      const req: Omit<BrokerReq, "id"> = { method, epoch };

      if (params !== undefined) {
        req.params = params;
      }

      const resp = await sendRequest(session, req);

      return resp.result;
    },
  };
}

export class RescueControlHub extends Context.Service<
  RescueControlHub,
  RescueControlHubService
>()("crumble/rescue/RescueControlHub") {
  static readonly layer = Layer.effect(
    RescueControlHub,
    Effect.acquireRelease(
      Effect.sync(() => createRescueControlHub()),
      (hub) => Effect.sync(() => hub.closeAll()),
    ),
  );
}
