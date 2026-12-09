import { upgradeWebSocket } from "@hono/bun";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { Effect } from "effect";
import type { Context, Env, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { routes } from "../contract/api-contract";
import {
  MAX_RESCUE_ARTIFACT_BYTES,
  rescueCompleteTaskInput,
  rescueConnectionTokenInput,
} from "../contract/rescue";
import type { Register } from "../contract/route";
import type { ControlTunnelSession, RescueControlHub } from "./control-hub";
import { Rescue } from "./rescue";
import type {
  RescueEpochConflict,
  RescuePrincipal,
  RescueSandboxLost,
} from "./rescue";

export const RESCUE_PREFIX = "/v1/rescue/";

export const RESCUE_TOKEN_HEADER = "x-crumble-rescue-token";

export const rescueRefusal = () =>
  Response.json(
    { error: "Rescue token required" },
    { status: 401, headers: { "Cache-Control": "no-store" } },
  );

type RescueRoutesOptions = {
  app: OpenAPIHono;
  register: Register<Env, Rescue>;
  rescue: Rescue["Service"];
  rescueControlHub: RescueControlHub["Service"];
};

const ARTIFACT_UPLOAD_PATH =
  /^\/v1\/rescue\/tasks\/([^/]+)\/artifacts\/[^/]+$/u;

const COMPLETE_TASK_PATH = /^\/v1\/rescue\/tasks\/([^/]+)\/complete$/u;

const CONTROL_TUNNEL_PATH = /^\/v1\/rescue\/tasks\/([^/]+)\/control$/u;

const tokenChanged = () => new HTTPException(401, { res: rescueRefusal() });

const controlScopeTaskId = (method: string, path: string): string | null => {
  if (method !== "GET") {
    return null;
  }

  const match = CONTROL_TUNNEL_PATH.exec(path);

  if (!match?.[1]) {
    return null;
  }

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
};

const uploadScopeTaskId = (method: string, path: string): string | null => {
  const match =
    method === "PUT"
      ? ARTIFACT_UPLOAD_PATH.exec(path)
      : method === "POST"
        ? COMPLETE_TASK_PATH.exec(path)
        : null;

  if (!match?.[1]) {
    return null;
  }

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
};

const parseSha256Header = (value: string | undefined) => {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();

  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new HTTPException(400, {
      res: Response.json(
        { error: "Invalid X-Rescue-SHA256 header" },
        { status: 400 },
      ),
    });
  }

  return normalized;
};

const emptyStream = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });

const controlOutcome = <A, E, R>(
  effect: Effect.Effect<A, E | RescueEpochConflict | RescueSandboxLost, R>,
) =>
  effect.pipe(
    Effect.map((task) => ({ kind: "ok" as const, task })),
    Effect.catchTag("RescueEpochConflict", (conflict) =>
      Effect.succeed({ kind: "conflict" as const, conflict }),
    ),
    Effect.catchTag("RescueSandboxLost", () =>
      Effect.succeed({ kind: "lost" as const }),
    ),
  );

function registerOwnerRoutes(options: RescueRoutesOptions) {
  const { register } = options;

  register(
    routes.issueRescueConnectionToken,
    function* (c) {
      const raw = yield* Effect.promise(() => c.req.text());

      const input = rescueConnectionTokenInput.parse(
        raw.trim() ? JSON.parse(raw) : {},
      );

      const rescue = yield* Rescue;

      return c.json(
        yield* rescue.issueConnectionToken(input.label?.trim() ?? ""),
        200,
      );
    },
    { parsesBody: true },
  );
  register(routes.getRescueConnection, function* (c) {
    const rescue = yield* Rescue;

    return c.json(yield* rescue.connectionStatus, 200);
  });
  register(routes.revokeRescueConnection, function* (c) {
    const rescue = yield* Rescue;

    yield* rescue.revokeAllConnections;

    return c.body(null, 204);
  });
  register(routes.revokeOneRescueConnection, function* (c) {
    const rescue = yield* Rescue;

    yield* rescue.revokeConnection(c.req.valid("param").id);

    return c.body(null, 204);
  });
  register(routes.listRescueTasks, function* (c) {
    const rescue = yield* Rescue;

    return c.json({ tasks: yield* rescue.listTasks }, 200);
  });
  register(routes.delegateRescueTask, function* (c) {
    const rescue = yield* Rescue;

    const outcome = yield* controlOutcome(
      rescue.delegate(c.req.valid("param").id, c.req.valid("json")),
    );

    if (outcome.kind === "conflict") {
      return c.json(
        {
          error: "epoch_conflict" as const,
          driver: outcome.conflict.driver,
          controlEpoch: outcome.conflict.controlEpoch,
        },
        409,
      );
    }

    if (outcome.kind === "lost") {
      return c.json({ error: "sandbox_lost" as const }, 503);
    }

    return c.json(outcome.task, 200);
  });
  register(routes.takeControlRescueTask, function* (c) {
    const rescue = yield* Rescue;

    const outcome = yield* controlOutcome(
      rescue.takeControl(c.req.valid("param").id, c.req.valid("json")),
    );

    if (outcome.kind === "conflict") {
      return c.json(
        {
          error: "epoch_conflict" as const,
          driver: outcome.conflict.driver,
          controlEpoch: outcome.conflict.controlEpoch,
        },
        409,
      );
    }

    if (outcome.kind === "lost") {
      return c.json({ error: "sandbox_lost" as const }, 503);
    }

    return c.json(outcome.task, 200);
  });
  register(routes.getRescueTaskLive, function* (c) {
    const rescue = yield* Rescue;

    return c.json(yield* rescue.getLiveTask(c.req.valid("param").id), 200);
  });
  register(routes.continueRescueTaskInWorkspace, function* (c) {
    const rescue = yield* Rescue;

    return c.json(
      yield* rescue.continueInWorkspace(
        c.req.valid("param").id,
        c.req.valid("json"),
      ),
      200,
    );
  });
}

function registerScopedRoutes(options: RescueRoutesOptions) {
  const { app, register, rescue, rescueControlHub } = options;
  const matched = new WeakMap<WeakKey, RescuePrincipal>();
  const jsonBodyLimit: MiddlewareHandler<Env, string, object> = bodyLimit({
    maxSize: 1024 * 1024,
  });

  const requirePrincipal = (context: WeakKey): RescuePrincipal => {
    const principal = matched.get(context);

    if (!principal) {
      throw tokenChanged();
    }

    return principal;
  };

  app.use(`${RESCUE_PREFIX}*`, async (c, next) => {
    const token = c.req.header(RESCUE_TOKEN_HEADER);
    const principal = token ? rescue.authenticate(token) : null;

    if (!principal) {
      return rescueRefusal();
    }

    const controlTaskId = controlScopeTaskId(c.req.method, c.req.path);

    if (controlTaskId !== null) {
      if (
        principal.kind !== "control" ||
        principal.gliaTaskId !== controlTaskId
      ) {
        return rescueRefusal();
      }

      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
        return c.json({ error: "WebSocket upgrade required" }, 426);
      }
    } else if (principal.kind === "control") {
      return rescueRefusal();
    } else if (principal.kind === "upload") {
      const targetTaskId = uploadScopeTaskId(c.req.method, c.req.path);

      if (targetTaskId === null || targetTaskId !== principal.gliaTaskId) {
        return rescueRefusal();
      }
    }

    matched.set(c, principal);

    return next();
  });

  const enforceBodyLimits: MiddlewareHandler<Env, string, object> = async (
    c: Context<Env, string, object>,
    next,
  ) => {
    if (c.req.method === "PUT" && ARTIFACT_UPLOAD_PATH.test(c.req.path)) {
      const length = c.req.header("content-length");

      if (
        length &&
        /^\d+$/.test(length) &&
        !c.req.header("transfer-encoding") &&
        Number(length) > MAX_RESCUE_ARTIFACT_BYTES
      ) {
        return c.text("Artifact is larger than 256 MB", 413);
      }

      return next();
    }

    return jsonBodyLimit(c, next);
  };

  app.use(`${RESCUE_PREFIX}*`, enforceBodyLimits);

  register(routes.rescueConnectionInfo, function* (c) {
    const principal = requirePrincipal(c);

    if (principal.kind !== "connection") {
      return yield* Effect.die(tokenChanged());
    }

    return c.json(
      {
        connectionId: principal.connectionId,
        status: "active" as const,
        issuedAt: principal.issuedAt,
      },
      200,
    );
  });

  register(routes.listRescueBots, function* (c) {
    if (requirePrincipal(c).kind !== "connection") {
      return yield* Effect.die(tokenChanged());
    }

    const service = yield* Rescue;

    return c.json({ bots: yield* service.listBots }, 200);
  });

  register(routes.delegateRescueTaskByGliaTaskId, function* (c) {
    const principal = requirePrincipal(c);
    const service = yield* Rescue;

    const task =
      principal.kind === "connection"
        ? yield* service.getTask(principal, c.req.valid("param").gliaTaskId)
        : null;

    if (!task) {
      return yield* Effect.die(tokenChanged());
    }

    const outcome = yield* controlOutcome(
      service.delegate(task.id, c.req.valid("json")),
    );

    if (outcome.kind === "conflict") {
      return c.json(
        {
          error: "epoch_conflict" as const,
          driver: outcome.conflict.driver,
          controlEpoch: outcome.conflict.controlEpoch,
        },
        409,
      );
    }

    if (outcome.kind === "lost") {
      return c.json({ error: "sandbox_lost" as const }, 503);
    }

    return c.json(outcome.task, 200);
  });

  register(routes.takeControlRescueTaskByGliaTaskId, function* (c) {
    const principal = requirePrincipal(c);
    const service = yield* Rescue;

    const task =
      principal.kind === "connection"
        ? yield* service.getTask(principal, c.req.valid("param").gliaTaskId)
        : null;

    if (!task) {
      return yield* Effect.die(tokenChanged());
    }

    const outcome = yield* controlOutcome(
      service.takeControl(task.id, c.req.valid("json")),
    );

    if (outcome.kind === "conflict") {
      return c.json(
        {
          error: "epoch_conflict" as const,
          driver: outcome.conflict.driver,
          controlEpoch: outcome.conflict.controlEpoch,
        },
        409,
      );
    }

    if (outcome.kind === "lost") {
      return c.json({ error: "sandbox_lost" as const }, 503);
    }

    return c.json(outcome.task, 200);
  });

  register(routes.createRescueTask, function* (c) {
    const principal = requirePrincipal(c);
    const service = yield* Rescue;
    const created = yield* service.createTask(principal, c.req.valid("json"));

    if (!created) {
      return yield* Effect.die(tokenChanged());
    }

    return c.json(created, 201);
  });

  register(routes.getRescueTask, function* (c) {
    const principal = requirePrincipal(c);
    const service = yield* Rescue;

    const task = yield* service.getTask(
      principal,
      c.req.valid("param").gliaTaskId,
    );

    if (!task) {
      return yield* Effect.die(tokenChanged());
    }

    return c.json(task, 200);
  });

  register(
    routes.uploadRescueArtifact,
    function* (c) {
      const principal = requirePrincipal(c);
      const { gliaTaskId, name } = c.req.valid("param");

      const expectedSha256 = parseSha256Header(
        c.req.header("x-rescue-sha256") ?? undefined,
      );

      const service = yield* Rescue;

      const result = yield* service
        .putArtifact(
          principal,
          gliaTaskId,
          name,
          c.req.raw.body ?? emptyStream(),
          expectedSha256,
        )
        .pipe(
          Effect.map((artifact) => ({ kind: "ok" as const, artifact })),
          Effect.catchTag("RescueBlobTooLarge", () =>
            Effect.succeed({ kind: "too-large" as const }),
          ),
        );

      if (result.kind === "too-large") {
        return yield* Effect.die(
          new HTTPException(413, {
            res: new Response("Artifact is larger than 256 MB", {
              status: 413,
            }),
          }),
        );
      }

      if (!result.artifact) {
        return yield* Effect.die(tokenChanged());
      }

      return c.json(result.artifact, 200);
    },
    { parsesBody: true },
  );

  register(routes.downloadRescueArtifact, function* (c) {
    const principal = requirePrincipal(c);
    const { gliaTaskId, name } = c.req.valid("param");
    const service = yield* Rescue;

    const artifact = yield* service.downloadArtifact(
      principal,
      gliaTaskId,
      name,
    );

    if (!artifact) {
      return yield* Effect.die(tokenChanged());
    }

    return new Response(artifact.body, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Rescue-SHA256": artifact.sha256,
        "Content-Length": String(artifact.size),
        "Cache-Control": "no-store",
      },
    });
  });

  register(
    routes.completeRescueTask,
    function* (c) {
      const principal = requirePrincipal(c);
      const raw = yield* Effect.promise(() => c.req.text());

      const input = rescueCompleteTaskInput.parse(
        raw.trim() ? JSON.parse(raw) : {},
      );

      const service = yield* Rescue;

      const completed = yield* service.completeTask(
        principal,
        c.req.valid("param").gliaTaskId,
        input,
      );

      if (!completed) {
        return yield* Effect.die(tokenChanged());
      }

      return c.json(completed, 200);
    },
    { parsesBody: true },
  );

  register(routes.markRescueTaskRestored, function* (c) {
    const principal = requirePrincipal(c);
    const service = yield* Rescue;

    const restored = yield* service.markRestored(
      principal,
      c.req.valid("param").gliaTaskId,
    );

    if (!restored) {
      return yield* Effect.die(tokenChanged());
    }

    return c.json(restored, 200);
  });

  app.get(
    "/v1/rescue/tasks/:gliaTaskId/control",
    upgradeWebSocket((c) => {
      const principal = matched.get(c);

      if (!principal || principal.kind !== "control") {
        return {
          onOpen: (_event, ws) => {
            ws.close(1008, "Unauthorized");
          },
        };
      }

      let session: ControlTunnelSession | undefined;

      return {
        onOpen: (_event, ws) => {
          session = rescueControlHub.register(
            principal.gliaTaskId,
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            principal.connectionId,
          );
          Effect.runFork(rescue.watchTunnel(principal.gliaTaskId));
        },
        onMessage: (event) => {
          if (!session) {
            return;
          }

          if (typeof event.data === "string") {
            rescueControlHub.handleMessage(session, event.data);
          }
        },
        onClose: () => {
          if (session) {
            rescueControlHub.handleClose(session);
          }
        },
        onError: () => {
          if (session) {
            rescueControlHub.handleClose(session);
          }
        },
      };
    }),
  );
}

export function registerRescueRoutes(options: RescueRoutesOptions) {
  registerOwnerRoutes(options);
  registerScopedRoutes(options);
}
