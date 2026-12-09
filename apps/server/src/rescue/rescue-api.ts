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
import { isRescueEpochConflict, isRescueSandboxLost } from "./control-hub";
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

const tokenChanged = () => new HTTPException(401, { res: rescueRefusal() });

const canWriteTask = (principal: RescuePrincipal, gliaTaskId: string) =>
  principal.kind === "connection" ||
  (principal.kind === "upload" && principal.gliaTaskId === gliaTaskId);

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

const respondControl = <A, E, R>(
  c: Context<Env, string, object>,
  effect: Effect.Effect<A, E | RescueEpochConflict | RescueSandboxLost, R>,
) =>
  effect.pipe(
    Effect.map((task) => c.json(task, 200)),
    Effect.catchIf(isRescueEpochConflict, (conflict) =>
      Effect.succeed(
        c.json(
          {
            error: "epoch_conflict" as const,
            driver: conflict.driver,
            controlEpoch: conflict.controlEpoch,
          },
          409,
        ),
      ),
    ),
    Effect.catchIf(isRescueSandboxLost, () =>
      Effect.succeed(c.json({ error: "sandbox_lost" as const }, 503)),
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

    return yield* respondControl(
      c,
      rescue.delegate(c.req.valid("param").id, c.req.valid("json")),
    );
  });
  register(routes.takeControlRescueTask, function* (c) {
    const rescue = yield* Rescue;

    return yield* respondControl(
      c,
      rescue.takeControl(c.req.valid("param").id, c.req.valid("json")),
    );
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
  const principals = new WeakMap<WeakKey, RescuePrincipal>();
  const scoped = new WeakSet<WeakKey>();
  const jsonBodyLimit: MiddlewareHandler<Env, string, object> = bodyLimit({
    maxSize: 1024 * 1024,
  });

  const requirePrincipal = (c: WeakKey): RescuePrincipal => {
    const principal = principals.get(c);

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

    principals.set(c, principal);

    return next();
  });

  app.on("GET", "/v1/rescue/tasks/:gliaTaskId/control", async (c, next) => {
    const principal = requirePrincipal(c);

    if (
      principal.kind !== "control" ||
      principal.gliaTaskId !== c.req.param("gliaTaskId")
    ) {
      return rescueRefusal();
    }

    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "WebSocket upgrade required" }, 426);
    }

    scoped.add(c);

    return next();
  });

  app.on(
    "PUT",
    "/v1/rescue/tasks/:gliaTaskId/artifacts/:name",
    async (c, next) => {
      if (!canWriteTask(requirePrincipal(c), c.req.param("gliaTaskId"))) {
        return rescueRefusal();
      }

      const length = c.req.header("content-length");

      if (
        length &&
        /^\d+$/.test(length) &&
        !c.req.header("transfer-encoding") &&
        Number(length) > MAX_RESCUE_ARTIFACT_BYTES
      ) {
        return c.text("Artifact is larger than 256 MB", 413);
      }

      scoped.add(c);

      return next();
    },
  );

  app.on("POST", "/v1/rescue/tasks/:gliaTaskId/complete", async (c, next) => {
    if (!canWriteTask(requirePrincipal(c), c.req.param("gliaTaskId"))) {
      return rescueRefusal();
    }

    scoped.add(c);

    return jsonBodyLimit(c, next);
  });

  const enforceDefaultScope: MiddlewareHandler<Env, string, object> = async (
    c,
    next,
  ) => {
    if (scoped.has(c)) {
      return next();
    }

    if (requirePrincipal(c).kind !== "connection") {
      return rescueRefusal();
    }

    return jsonBodyLimit(c, next);
  };

  app.use(`${RESCUE_PREFIX}*`, enforceDefaultScope);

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

    return yield* respondControl(
      c,
      service.delegate(task.id, c.req.valid("json")),
    );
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

    return yield* respondControl(
      c,
      service.takeControl(task.id, c.req.valid("json")),
    );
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
      const principal = principals.get(c);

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
