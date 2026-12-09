import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, lt, or, sql } from "drizzle-orm";
import { Context, Effect, Layer, Predicate, Semaphore } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import { BotNotices } from "../bot-ports/bot-notices";
import type {
  RescueArtifactSummary,
  RescueBot,
  RescueCompleteTaskInput,
  RescueCompletedTask,
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueContinueInWorkspaceInput,
  RescueContinuedInWorkspace,
  RescueControlTaken,
  RescueCreateTaskInput,
  RescueCreatedTask,
  RescueDelegated,
  RescueLiveTask,
  RescueRestoredTask,
  RescueTask,
} from "../contract/rescue";
import { MAX_RESCUE_ARTIFACT_BYTES } from "../contract/rescue";
import { logged } from "../shared/app-errors";
import { Conflict, InvalidInput, NotFound } from "../shared/errors";
import { atomic, ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { rescueRequest } from "../shared/request-ids";
import { nowIso } from "../shared/time";
import { RescueBlobStore } from "./blob-store";
import type { RescueBlobTooLarge } from "./blob-store";
import {
  isRescueEpochConflict,
  isRescueSandboxLost,
  RescueControlHub,
  RescueEpochConflict,
  RescueSandboxLost,
} from "./control-hub";
import type { BrokerJson } from "./control-hub";
import { createRescueWatch, delegateNotice } from "./rescue-watch";
import type { KeptAgentState, WatchedTask } from "./rescue-watch";
import { rescueArtifacts, rescueConnections, rescueTasks } from "./schema";

export { RescueEpochConflict, RescueSandboxLost };

export type RescueBotTask =
  | {
      kind: "driving";
      task: { id: string; gliaTaskId: string; controlEpoch: number };
      kept: KeptAgentState | undefined;
    }
  | { kind: "taken" }
  | { kind: "refused" };

export type RescuePrincipal =
  | { kind: "connection"; connectionId: string; issuedAt: string }
  | {
      kind: "upload";
      taskId: string;
      gliaTaskId: string;
      connectionId: string | null;
    }
  | {
      kind: "control";
      taskId: string;
      gliaTaskId: string;
      connectionId: string | null;
    };

const sha256Hex = (token: string) =>
  createHash("sha256").update(token).digest("hex");

const mintToken = (accountId: string) =>
  `${accountId}.${randomBytes(32).toString("base64url")}`;

const isRunningState = (state: BrokerJson | undefined): boolean =>
  Predicate.isObject(state) &&
  !Array.isArray(state) &&
  state["running"] === true;

const artifactOf = (
  row: typeof rescueArtifacts.$inferSelect,
): RescueArtifactSummary => ({
  name: row.name,
  sha256: row.sha256,
  size: row.size,
});

const taskOf = (
  row: typeof rescueTasks.$inferSelect,
  artifacts: Array<RescueArtifactSummary>,
): RescueTask => ({
  id: row.id,
  connectionId: row.connectionId,
  gliaTaskId: row.gliaTaskId,
  title: row.title,
  repo: row.repo,
  branch: row.branch,
  baseRev: row.baseRev,
  cwd: row.cwd,
  sessionId: row.sessionId,
  worktree: row.worktree,
  sandboxId: row.sandboxId,
  taskState: row.taskState,
  saveState: row.saveState,
  execution: row.execution,
  driver: row.driver,
  botId: row.botId,
  botConversationId: row.botConversationId,
  controlEpoch: row.controlEpoch,
  savedAt: row.savedAt,
  restoredAt: row.restoredAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  artifacts,
});

export class Rescue extends Context.Service<
  Rescue,
  {
    readonly authenticate: (token: string) => RescuePrincipal | null;
    readonly issueConnectionToken: (
      label: string,
    ) => Effect.Effect<RescueConnectionToken>;
    readonly connectionStatus: Effect.Effect<RescueConnectionStatusView>;
    readonly revokeConnection: (
      connectionId: string,
    ) => Effect.Effect<void, NotFound>;
    readonly revokeAllConnections: Effect.Effect<void>;
    readonly listBots: Effect.Effect<Array<RescueBot>>;
    readonly listTasks: Effect.Effect<Array<RescueTask>>;
    readonly createTask: (
      principal: RescuePrincipal,
      input: RescueCreateTaskInput,
    ) => Effect.Effect<RescueCreatedTask | null, Conflict>;
    readonly getTask: (
      principal: RescuePrincipal,
      gliaTaskId: string,
    ) => Effect.Effect<RescueTask | null, NotFound>;
    readonly putArtifact: (
      principal: RescuePrincipal,
      gliaTaskId: string,
      name: string,
      source: ReadableStream<Uint8Array>,
      expectedSha256?: string,
    ) => Effect.Effect<
      RescueArtifactSummary | null,
      NotFound | InvalidInput | RescueBlobTooLarge
    >;
    readonly downloadArtifact: (
      principal: RescuePrincipal,
      gliaTaskId: string,
      name: string,
    ) => Effect.Effect<
      {
        sha256: string;
        size: number;
        body: ReadableStream<Uint8Array>;
      } | null,
      NotFound
    >;
    readonly completeTask: (
      principal: RescuePrincipal,
      gliaTaskId: string,
      input: RescueCompleteTaskInput,
    ) => Effect.Effect<RescueCompletedTask | null, NotFound | Conflict>;
    readonly markRestored: (
      principal: RescuePrincipal,
      gliaTaskId: string,
    ) => Effect.Effect<RescueRestoredTask | null, NotFound>;
    readonly delegate: (
      taskId: string,
      input: {
        botId: string;
        expectedEpoch: number;
        instruction?: string | undefined;
      },
    ) => Effect.Effect<
      RescueDelegated,
      InvalidInput | NotFound | RescueEpochConflict | RescueSandboxLost
    >;
    readonly takeControl: (
      taskId: string,
      input: { expectedEpoch: number },
    ) => Effect.Effect<
      RescueControlTaken,
      NotFound | RescueEpochConflict | RescueSandboxLost
    >;
    readonly watchTunnel: (gliaTaskId: string) => Effect.Effect<void>;
    readonly botTask: (
      agentId: string,
      taskId: string,
    ) => Effect.Effect<RescueBotTask>;
    readonly getLiveTask: (
      taskId: string,
    ) => Effect.Effect<RescueLiveTask, NotFound>;
    readonly continueInWorkspace: (
      taskId: string,
      input: RescueContinueInWorkspaceInput,
    ) => Effect.Effect<RescueContinuedInWorkspace, InvalidInput | NotFound>;
  }
>()("crumble/rescue/Rescue") {
  static readonly layer = (accountId: string) =>
    Layer.effect(
      Rescue,
      Effect.gen(function* () {
        const db = yield* ProductDatabase;
        const blobs = yield* RescueBlobStore;
        const agents = yield* AgentRepository;
        const controlHub = yield* RescueControlHub;
        const notices = yield* BotNotices;
        const lock = yield* Semaphore.make(1);
        const pendingExecutions = new Map<string, "bot_workspace">();

        const isActiveConnection = (connectionId: string | null) =>
          connectionId === null
            ? Effect.succeed(false)
            : db
                .select({ id: rescueConnections.id })
                .from(rescueConnections)
                .where(
                  and(
                    eq(rescueConnections.id, connectionId),
                    eq(rescueConnections.status, "active"),
                  ),
                )
                .pipe(
                  Effect.orDie,
                  Effect.map((rows) => rows.length > 0),
                );

        const authenticate = (token: string): RescuePrincipal | null =>
          Effect.runSync(
            Effect.gen(function* () {
              const tokenHash = sha256Hex(token);

              const [connection] = yield* db
                .select({
                  id: rescueConnections.id,
                  issuedAt: rescueConnections.issuedAt,
                })
                .from(rescueConnections)
                .where(
                  and(
                    eq(rescueConnections.tokenHash, tokenHash),
                    eq(rescueConnections.status, "active"),
                  ),
                )
                .pipe(Effect.orDie);

              if (connection) {
                return {
                  kind: "connection" as const,
                  connectionId: connection.id,
                  issuedAt: connection.issuedAt,
                };
              }

              const [task] = yield* db
                .select({
                  id: rescueTasks.id,
                  gliaTaskId: rescueTasks.gliaTaskId,
                  connectionId: rescueTasks.connectionId,
                  uploadTokenHash: rescueTasks.uploadTokenHash,
                })
                .from(rescueTasks)
                .innerJoin(
                  rescueConnections,
                  and(
                    eq(rescueConnections.id, rescueTasks.connectionId),
                    eq(rescueConnections.status, "active"),
                  ),
                )
                .where(
                  or(
                    eq(rescueTasks.uploadTokenHash, tokenHash),
                    eq(rescueTasks.controlTokenHash, tokenHash),
                  ),
                )
                .pipe(Effect.orDie);

              if (!task) {
                return null;
              }

              return {
                kind:
                  task.uploadTokenHash === tokenHash
                    ? ("upload" as const)
                    : ("control" as const),
                taskId: task.id,
                gliaTaskId: task.gliaTaskId,
                connectionId: task.connectionId,
              };
            }),
          );

        const isPrincipalActive = (
          principal: RescuePrincipal,
          requiredScope: "connection" | { writeGliaTaskId: string },
        ): Effect.Effect<boolean> => {
          if (principal.kind === "control") {
            return Effect.succeed(false);
          }

          if (
            principal.kind === "upload" &&
            (requiredScope === "connection" ||
              principal.gliaTaskId !== requiredScope.writeGliaTaskId)
          ) {
            return Effect.succeed(false);
          }

          return isActiveConnection(principal.connectionId);
        };

        const issueConnectionToken = Effect.fn("Rescue.issueConnectionToken")(
          function* (label: string) {
            return yield* lock.withPermits(1)(
              Effect.gen(function* () {
                const now = yield* nowIso;
                const connectionId = crypto.randomUUID();
                const token = mintToken(accountId);
                const tokenHash = sha256Hex(token);

                yield* db
                  .insert(rescueConnections)
                  .values({
                    id: connectionId,
                    tokenHash,
                    status: "active",
                    label,
                    issuedAt: now,
                    revokedAt: null,
                  })
                  .pipe(Effect.orDie);

                return { token, connectionId, issuedAt: now };
              }),
            );
          },
        );

        const connectionStatus = Effect.gen(function* () {
          const connections = yield* db
            .select({
              id: rescueConnections.id,
              label: rescueConnections.label,
              issuedAt: rescueConnections.issuedAt,
            })
            .from(rescueConnections)
            .where(eq(rescueConnections.status, "active"))
            .orderBy(asc(rescueConnections.issuedAt), asc(rescueConnections.id))
            .pipe(Effect.orDie);

          const newest = connections.at(-1);

          return {
            connected: newest !== undefined,
            connectionId: newest?.id ?? null,
            issuedAt: newest?.issuedAt ?? null,
            connections,
          };
        });

        const revokeConnection = Effect.fn("Rescue.revokeConnection")(
          function* (connectionId: string) {
            return yield* lock.withPermits(1)(
              Effect.gen(function* () {
                const now = yield* nowIso;

                const revoked = yield* db
                  .update(rescueConnections)
                  .set({ status: "revoked", revokedAt: now })
                  .where(
                    and(
                      eq(rescueConnections.id, connectionId),
                      eq(rescueConnections.status, "active"),
                    ),
                  )
                  .returning({ id: rescueConnections.id })
                  .pipe(Effect.orDie);

                if (!revoked.length) {
                  return yield* new NotFound({
                    message: "Rescue connection not found",
                  });
                }

                controlHub.closeForConnection(connectionId);
              }),
            );
          },
        );

        const revokeAllConnections = lock.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* nowIso;

            const revoked = yield* db
              .update(rescueConnections)
              .set({ status: "revoked", revokedAt: now })
              .where(eq(rescueConnections.status, "active"))
              .returning({ id: rescueConnections.id })
              .pipe(Effect.orDie);

            for (const { id } of revoked) {
              controlHub.closeForConnection(id);
            }
          }),
        );

        const listBots = agents.list.pipe(
          Effect.map((bots) =>
            bots.map((bot): RescueBot => ({
              id: bot.id,
              name: bot.name,
              enabled: bot.enabled,
            })),
          ),
        );

        const listTasks = Effect.gen(function* () {
          const tasks = yield* db
            .select()
            .from(rescueTasks)
            .orderBy(desc(rescueTasks.createdAt), desc(rescueTasks.id))
            .pipe(Effect.orDie);

          if (!tasks.length) {
            return [];
          }

          const artifacts = yield* db
            .select()
            .from(rescueArtifacts)
            .orderBy(asc(rescueArtifacts.name))
            .pipe(Effect.orDie);

          const byTask = new Map<string, Array<RescueArtifactSummary>>();

          for (const row of artifacts) {
            const list = byTask.get(row.taskId) ?? [];
            list.push(artifactOf(row));
            byTask.set(row.taskId, list);
          }

          return tasks.map((row) => taskOf(row, byTask.get(row.id) ?? []));
        });

        const createTask = Effect.fn("Rescue.createTask")(function* (
          principal: RescuePrincipal,
          input: RescueCreateTaskInput,
        ) {
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (
                principal.kind !== "connection" ||
                !(yield* isPrincipalActive(principal, "connection"))
              ) {
                return null;
              }

              const [existing] = yield* db
                .select({ id: rescueTasks.id })
                .from(rescueTasks)
                .where(eq(rescueTasks.gliaTaskId, input.gliaTaskId))
                .pipe(Effect.orDie);

              if (existing) {
                return yield* new Conflict({
                  message: "Rescue task already exists",
                });
              }

              const now = yield* nowIso;
              const id = crypto.randomUUID();
              const uploadToken = mintToken(accountId);
              const controlToken = mintToken(accountId);
              const uploadTokenHash = sha256Hex(uploadToken);
              const controlTokenHash = sha256Hex(controlToken);
              const { connectionId } = principal;

              yield* db
                .insert(rescueTasks)
                .values({
                  id,
                  connectionId,
                  gliaTaskId: input.gliaTaskId,
                  title: input.title ?? null,
                  repo: input.repo,
                  branch: input.branch,
                  baseRev: input.baseRev,
                  cwd: input.cwd,
                  sessionId: input.sessionId ?? null,
                  worktree: input.worktree ?? null,
                  sandboxId: input.sandboxId ?? null,
                  uploadTokenHash,
                  controlTokenHash,
                  taskState: "active",
                  saveState: "none",
                  execution: "glia",
                  driver: "user",
                  botId: null,
                  botConversationId: null,
                  controlEpoch: 0,
                  savedAt: null,
                  restoredAt: null,
                  createdAt: now,
                  updatedAt: now,
                })
                .pipe(Effect.orDie);

              const created: RescueCreatedTask = {
                id,
                gliaTaskId: input.gliaTaskId,
                uploadToken,
                controlToken,
                driver: "user",
                controlEpoch: 0,
                execution: "glia",
                saveState: "none",
              };

              return created;
            }),
          );
        });

        const getTask = Effect.fn("Rescue.getTask")(function* (
          principal: RescuePrincipal,
          gliaTaskId: string,
        ) {
          if (!(yield* isPrincipalActive(principal, "connection"))) {
            return null;
          }

          const [row] = yield* db
            .select()
            .from(rescueTasks)
            .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
            .pipe(Effect.orDie);

          if (!row) {
            return yield* new NotFound({ message: "Rescue task not found" });
          }

          const artifacts = yield* db
            .select()
            .from(rescueArtifacts)
            .where(eq(rescueArtifacts.taskId, row.id))
            .orderBy(asc(rescueArtifacts.name))
            .pipe(Effect.orDie);

          return taskOf(row, artifacts.map(artifactOf));
        });

        const putArtifact = Effect.fn("Rescue.putArtifact")(function* (
          principal: RescuePrincipal,
          gliaTaskId: string,
          name: string,
          source: ReadableStream<Uint8Array>,
          expectedSha256?: string,
        ) {
          if (
            !(yield* isPrincipalActive(principal, {
              writeGliaTaskId: gliaTaskId,
            }))
          ) {
            return null;
          }

          const [task] = yield* db
            .select({ id: rescueTasks.id })
            .from(rescueTasks)
            .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
            .pipe(Effect.orDie);

          if (!task) {
            return yield* new NotFound({ message: "Rescue task not found" });
          }

          const stored = yield* blobs.put(source, {
            maxBytes: MAX_RESCUE_ARTIFACT_BYTES,
            expectedSha256,
          });

          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (
                !(yield* isPrincipalActive(principal, {
                  writeGliaTaskId: gliaTaskId,
                }))
              ) {
                return null;
              }

              const [current] = yield* db
                .select({ id: rescueTasks.id })
                .from(rescueTasks)
                .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
                .pipe(Effect.orDie);

              if (!current) {
                return yield* new NotFound({
                  message: "Rescue task not found",
                });
              }

              const now = yield* nowIso;

              yield* Effect.gen(function* () {
                yield* db
                  .insert(rescueArtifacts)
                  .values({
                    id: crypto.randomUUID(),
                    taskId: current.id,
                    name,
                    sha256: stored.sha256,
                    size: stored.size,
                    createdAt: now,
                    updatedAt: now,
                  })
                  .onConflictDoUpdate({
                    target: [rescueArtifacts.taskId, rescueArtifacts.name],
                    set: {
                      sha256: stored.sha256,
                      size: stored.size,
                      updatedAt: now,
                    },
                  });

                yield* db
                  .update(rescueTasks)
                  .set({ updatedAt: now })
                  .where(eq(rescueTasks.id, current.id));
              }).pipe(atomic(db), Effect.orDie);

              return { name, sha256: stored.sha256, size: stored.size };
            }),
          );
        });

        const downloadArtifact = Effect.fn("Rescue.downloadArtifact")(
          function* (
            principal: RescuePrincipal,
            gliaTaskId: string,
            name: string,
          ) {
            if (!(yield* isPrincipalActive(principal, "connection"))) {
              return null;
            }

            const [task] = yield* db
              .select({ id: rescueTasks.id })
              .from(rescueTasks)
              .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
              .pipe(Effect.orDie);

            if (!task) {
              return yield* new NotFound({ message: "Rescue task not found" });
            }

            const [artifact] = yield* db
              .select()
              .from(rescueArtifacts)
              .where(
                and(
                  eq(rescueArtifacts.taskId, task.id),
                  eq(rescueArtifacts.name, name),
                ),
              )
              .pipe(Effect.orDie);

            if (!artifact) {
              return yield* new NotFound({
                message: "Rescue artifact not found",
              });
            }

            const body = yield* blobs.read(artifact.sha256);

            return {
              sha256: artifact.sha256,
              size: artifact.size,
              body,
            };
          },
        );

        const completeTask = Effect.fn("Rescue.completeTask")(function* (
          principal: RescuePrincipal,
          gliaTaskId: string,
          input: RescueCompleteTaskInput,
        ) {
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (
                !(yield* isPrincipalActive(principal, {
                  writeGliaTaskId: gliaTaskId,
                }))
              ) {
                return null;
              }

              const [task] = yield* db
                .select()
                .from(rescueTasks)
                .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
                .pipe(Effect.orDie);

              if (!task) {
                return yield* new NotFound({
                  message: "Rescue task not found",
                });
              }

              const artifacts = yield* db
                .select()
                .from(rescueArtifacts)
                .where(eq(rescueArtifacts.taskId, task.id))
                .pipe(Effect.orDie);

              for (const artifact of artifacts) {
                if (!(yield* blobs.exists(artifact.sha256))) {
                  return yield* new Conflict({
                    message: `Missing artifact blob ${artifact.name}`,
                  });
                }
              }

              const now = yield* nowIso;
              const savedAt = task.savedAt ?? now;

              const [updated] = yield* db
                .update(rescueTasks)
                .set({
                  taskState: "finished",
                  saveState: "saved",
                  savedAt,
                  updatedAt: now,
                  sessionId:
                    input.sessionId !== undefined && input.sessionId !== null
                      ? input.sessionId
                      : task.sessionId,
                })
                .where(eq(rescueTasks.id, task.id))
                .returning()
                .pipe(Effect.orDie);

              const completed = required(
                updated,
                "Rescue task was not updated",
              );

              const result: RescueCompletedTask = {
                id: completed.id,
                gliaTaskId: completed.gliaTaskId,
                saveState: "saved",
                savedAt: required(completed.savedAt, "savedAt was not set"),
                driver: completed.driver,
                execution: completed.execution,
              };

              return result;
            }),
          );
        });

        const markRestored = Effect.fn("Rescue.markRestored")(function* (
          principal: RescuePrincipal,
          gliaTaskId: string,
        ) {
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (!(yield* isPrincipalActive(principal, "connection"))) {
                return null;
              }

              const [task] = yield* db
                .select({ id: rescueTasks.id })
                .from(rescueTasks)
                .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
                .pipe(Effect.orDie);

              if (!task) {
                return yield* new NotFound({
                  message: "Rescue task not found",
                });
              }

              const now = yield* nowIso;

              const [updated] = yield* db
                .update(rescueTasks)
                .set({
                  execution: "laptop",
                  restoredAt: now,
                  updatedAt: now,
                })
                .where(eq(rescueTasks.id, task.id))
                .returning()
                .pipe(Effect.orDie);

              const restored = required(updated, "Rescue task was not updated");

              const result: RescueRestoredTask = {
                id: restored.id,
                gliaTaskId: restored.gliaTaskId,
                execution: "laptop",
                restoredAt: required(
                  restored.restoredAt,
                  "restoredAt was not set",
                ),
              };

              return result;
            }),
          );
        });

        const forwardTakeControl = (
          gliaTaskId: string,
          driver: "user" | "bot",
          expectedEpoch: number,
        ) =>
          Effect.tryPromise({
            try: () =>
              controlHub.takeControl(gliaTaskId, driver, expectedEpoch),
            catch: (error): RescueEpochConflict | RescueSandboxLost => {
              if (isRescueEpochConflict(error) || isRescueSandboxLost(error)) {
                return error;
              }

              return new RescueSandboxLost({ message: "sandbox_lost" });
            },
          });

        const notify = (agentId: string, text: string, requestId: string) =>
          notices
            .notice(agentId, text, requestId)
            .pipe(logged("Rescue notice failed", agentId, requestId));

        const ownerTookBack = (taskId: string, controlEpoch: number) =>
          lock
            .withPermits(1)(
              Effect.gen(function* () {
                const now = yield* nowIso;

                yield* db
                  .update(rescueTasks)
                  .set({
                    driver: "user",
                    botId: null,
                    controlEpoch,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(rescueTasks.id, taskId),
                      lt(rescueTasks.controlEpoch, controlEpoch),
                    ),
                  )
                  .pipe(Effect.orDie);
              }),
            )
            .pipe(logged("Rescue control change was not saved", taskId));

        const watch = createRescueWatch({
          hub: controlHub,
          notify: (agentId, text, requestId) => {
            Effect.runFork(notify(agentId, text, requestId));
          },
          userTook: (taskId, controlEpoch) => {
            Effect.runFork(ownerTookBack(taskId, controlEpoch));
          },
        });

        yield* Effect.addFinalizer(() => Effect.sync(() => watch.close()));

        const startWatch = (task: WatchedTask) =>
          Effect.promise(() => watch.watch(task));

        const handedBack = (
          existing: {
            id: string;
            gliaTaskId: string;
            driver: "user" | "bot";
            botId: string | null;
            title: string | null;
          },
          controlEpoch: number,
        ) => {
          if (existing.driver === "bot" && existing.botId !== null) {
            watch.tookBack(
              {
                id: existing.id,
                gliaTaskId: existing.gliaTaskId,
                botId: existing.botId,
                title: existing.title,
                controlEpoch,
              },
              controlEpoch,
            );
          }
        };

        const transferControl = (
          taskId: string,
          target:
            | { driver: "bot"; botId: string }
            | { driver: "user"; botId: null },
          expectedEpoch: number,
        ) =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              const [existing] = yield* db
                .select({
                  id: rescueTasks.id,
                  gliaTaskId: rescueTasks.gliaTaskId,
                  driver: rescueTasks.driver,
                  botId: rescueTasks.botId,
                  title: rescueTasks.title,
                  controlEpoch: rescueTasks.controlEpoch,
                })
                .from(rescueTasks)
                .where(eq(rescueTasks.id, taskId))
                .pipe(Effect.orDie);

              if (!existing) {
                return yield* new NotFound({
                  message: "Rescue task not found",
                });
              }

              const live = controlHub.isConnected(existing.gliaTaskId)
                ? yield* forwardTakeControl(
                    existing.gliaTaskId,
                    target.driver,
                    expectedEpoch,
                  )
                : null;

              const now = yield* nowIso;

              const [updated] = yield* db
                .update(rescueTasks)
                .set({
                  driver: target.driver,
                  botId: target.botId,
                  controlEpoch: live
                    ? live.epoch
                    : sql`${rescueTasks.controlEpoch} + 1`,
                  updatedAt: now,
                })
                .where(
                  live
                    ? eq(rescueTasks.id, taskId)
                    : and(
                        eq(rescueTasks.id, taskId),
                        eq(rescueTasks.controlEpoch, expectedEpoch),
                      ),
                )
                .returning({
                  id: rescueTasks.id,
                  controlEpoch: rescueTasks.controlEpoch,
                })
                .pipe(Effect.orDie);

              if (!updated) {
                if (live) {
                  return yield* Effect.die(
                    new Error("Rescue task was not updated"),
                  );
                }

                return yield* new RescueEpochConflict({
                  driver: existing.driver,
                  controlEpoch: existing.controlEpoch,
                });
              }

              if (target.driver === "user") {
                handedBack(existing, updated.controlEpoch);
              }

              return updated;
            }),
          );

        const delegate = Effect.fn("Rescue.delegate")(function* (
          taskId: string,
          input: {
            botId: string;
            expectedEpoch: number;
            instruction?: string | undefined;
          },
        ) {
          if (!(yield* agents.get(input.botId))) {
            return yield* new InvalidInput({
              message: `Unknown bot ${input.botId}`,
            });
          }

          const updated = yield* transferControl(
            taskId,
            { driver: "bot", botId: input.botId },
            input.expectedEpoch,
          );

          const delegated: RescueDelegated = {
            id: updated.id,
            driver: "bot",
            botId: input.botId,
            controlEpoch: updated.controlEpoch,
          };

          const [row] = yield* db
            .select({
              id: rescueTasks.id,
              gliaTaskId: rescueTasks.gliaTaskId,
              title: rescueTasks.title,
              repo: rescueTasks.repo,
              branch: rescueTasks.branch,
            })
            .from(rescueTasks)
            .where(eq(rescueTasks.id, taskId))
            .pipe(Effect.orDie);

          if (!row) {
            return delegated;
          }

          yield* startWatch({
            id: row.id,
            gliaTaskId: row.gliaTaskId,
            botId: delegated.botId,
            title: row.title,
            controlEpoch: delegated.controlEpoch,
          });

          if (input.instruction !== undefined) {
            yield* notify(
              delegated.botId,
              delegateNotice(row, input.instruction),
              rescueRequest(row.id, `delegate-${delegated.controlEpoch}`),
            );
          }

          return delegated;
        });

        const takeControl = Effect.fn("Rescue.takeControl")(function* (
          taskId: string,
          input: { expectedEpoch: number },
        ) {
          const updated = yield* transferControl(
            taskId,
            { driver: "user", botId: null },
            input.expectedEpoch,
          );

          const taken: RescueControlTaken = {
            id: updated.id,
            driver: "user",
            controlEpoch: updated.controlEpoch,
          };

          return taken;
        });

        const watchTunnel = Effect.fn("Rescue.watchTunnel")(function* (
          gliaTaskId: string,
        ) {
          const [row] = yield* db
            .select({
              id: rescueTasks.id,
              gliaTaskId: rescueTasks.gliaTaskId,
              title: rescueTasks.title,
              driver: rescueTasks.driver,
              botId: rescueTasks.botId,
              controlEpoch: rescueTasks.controlEpoch,
            })
            .from(rescueTasks)
            .where(eq(rescueTasks.gliaTaskId, gliaTaskId))
            .pipe(Effect.orDie);

          if (!row || row.driver !== "bot" || row.botId === null) {
            return;
          }

          yield* startWatch({
            id: row.id,
            gliaTaskId: row.gliaTaskId,
            botId: row.botId,
            title: row.title,
            controlEpoch: row.controlEpoch,
          });
        });

        const botTask = Effect.fn("Rescue.botTask")(function* (
          agentId: string,
          taskId: string,
        ): Effect.fn.Return<RescueBotTask> {
          const [row] = yield* db
            .select({
              id: rescueTasks.id,
              gliaTaskId: rescueTasks.gliaTaskId,
              driver: rescueTasks.driver,
              botId: rescueTasks.botId,
              controlEpoch: rescueTasks.controlEpoch,
            })
            .from(rescueTasks)
            .where(eq(rescueTasks.id, taskId))
            .pipe(Effect.orDie);

          if (!row) {
            return { kind: "refused" };
          }

          const kept = watch.kept(row.gliaTaskId);

          if (row.driver === "bot" && row.botId === agentId) {
            return {
              kind: "driving",
              task: {
                id: row.id,
                gliaTaskId: row.gliaTaskId,
                controlEpoch: row.controlEpoch,
              },
              kept,
            };
          }

          return row.driver === "user" && kept?.botId === agentId
            ? { kind: "taken" }
            : { kind: "refused" };
        });

        const snapshotWatch = (gliaTaskId: string) =>
          Effect.tryPromise({
            try: async () => {
              const handle = await controlHub.attachWatch(gliaTaskId, () => {});

              try {
                return {
                  driver: handle.driver,
                  epoch: handle.epoch,
                  state: handle.state,
                };
              } finally {
                handle.unsubscribe();
              }
            },
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));

        const getLiveTask = Effect.fn("Rescue.getLiveTask")(function* (
          taskId: string,
        ) {
          const [task] = yield* db
            .select({
              gliaTaskId: rescueTasks.gliaTaskId,
              driver: rescueTasks.driver,
              controlEpoch: rescueTasks.controlEpoch,
            })
            .from(rescueTasks)
            .where(eq(rescueTasks.id, taskId))
            .pipe(Effect.orDie);

          if (!task) {
            return yield* new NotFound({ message: "Rescue task not found" });
          }

          const snapshot = controlHub.isConnected(task.gliaTaskId)
            ? yield* snapshotWatch(task.gliaTaskId)
            : null;

          if (!snapshot) {
            const offline: RescueLiveTask = {
              connected: false,
              driver: task.driver,
              controlEpoch: task.controlEpoch,
            };

            return offline;
          }

          const live: RescueLiveTask = {
            connected: true,
            driver: snapshot.driver,
            controlEpoch: snapshot.epoch,
          };

          if (snapshot.state !== undefined) {
            live.state = snapshot.state;
          }

          return live;
        });

        const continueInWorkspace = Effect.fn("Rescue.continueInWorkspace")(
          function* (taskId: string, input: RescueContinueInWorkspaceInput) {
            if (!(yield* agents.get(input.botId))) {
              return yield* new InvalidInput({
                message: `Unknown bot ${input.botId}`,
              });
            }

            return yield* lock.withPermits(1)(
              Effect.gen(function* () {
                const [existing] = yield* db
                  .select({
                    id: rescueTasks.id,
                    gliaTaskId: rescueTasks.gliaTaskId,
                    driver: rescueTasks.driver,
                    controlEpoch: rescueTasks.controlEpoch,
                  })
                  .from(rescueTasks)
                  .where(eq(rescueTasks.id, taskId))
                  .pipe(Effect.orDie);

                if (!existing) {
                  return yield* new NotFound({
                    message: "Rescue task not found",
                  });
                }

                if (controlHub.isConnected(existing.gliaTaskId)) {
                  const snapshot = yield* snapshotWatch(existing.gliaTaskId);

                  if (isRunningState(snapshot?.state)) {
                    pendingExecutions.set(existing.id, "bot_workspace");

                    const deferred: RescueContinuedInWorkspace = {
                      id: existing.id,
                      gliaTaskId: existing.gliaTaskId,
                      execution: "glia",
                      pendingExecution: "bot_workspace",
                      botId: input.botId,
                      driver: existing.driver,
                      controlEpoch: existing.controlEpoch,
                    };

                    return deferred;
                  }
                }

                pendingExecutions.delete(existing.id);
                const now = yield* nowIso;

                const [updated] = yield* db
                  .update(rescueTasks)
                  .set({
                    execution: "bot",
                    botId: input.botId,
                    updatedAt: now,
                  })
                  .where(eq(rescueTasks.id, existing.id))
                  .returning({
                    id: rescueTasks.id,
                    gliaTaskId: rescueTasks.gliaTaskId,
                    botId: rescueTasks.botId,
                    driver: rescueTasks.driver,
                    controlEpoch: rescueTasks.controlEpoch,
                  })
                  .pipe(Effect.orDie);

                const moved = required(updated, "Rescue task was not updated");

                const result: RescueContinuedInWorkspace = {
                  id: moved.id,
                  gliaTaskId: moved.gliaTaskId,
                  execution: "bot_workspace",
                  pendingExecution: null,
                  botId: required(moved.botId, "botId was not set"),
                  driver: moved.driver,
                  controlEpoch: moved.controlEpoch,
                };

                return result;
              }),
            );
          },
        );

        return Rescue.of({
          authenticate,
          issueConnectionToken,
          connectionStatus,
          revokeConnection,
          revokeAllConnections,
          listBots,
          listTasks,
          createTask,
          getTask,
          putArtifact,
          downloadArtifact,
          completeTask,
          markRestored,
          delegate,
          takeControl,
          watchTunnel,
          botTask,
          getLiveTask,
          continueInWorkspace,
        });
      }),
    );
}
