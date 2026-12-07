import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Context, Data, Effect, Layer, Semaphore } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import type {
  RescueArtifactSummary,
  RescueCompleteTaskInput,
  RescueCompletedTask,
  RescueConnectionStatusView,
  RescueConnectionToken,
  RescueControlTaken,
  RescueCreateTaskInput,
  RescueCreatedTask,
  RescueDelegated,
  RescueDriver,
  RescueRestoredTask,
  RescueTask,
} from "../contract/rescue";
import { MAX_RESCUE_ARTIFACT_BYTES } from "../contract/rescue";
import { Conflict, InvalidInput, NotFound } from "../shared/errors";
import { atomic, ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { nowIso } from "../shared/time";
import { RescueBlobStore } from "./blob-store";
import type { RescueBlobTooLarge } from "./blob-store";
import { rescueArtifacts, rescueConnections, rescueTasks } from "./schema";

export class RescueEpochConflict extends Data.TaggedError(
  "RescueEpochConflict",
)<{
  driver: RescueDriver;
  controlEpoch: number;
}> {}

export type RescuePrincipal =
  | { kind: "connection"; connectionId: string; issuedAt: string }
  | {
      kind: "upload";
      taskId: string;
      gliaTaskId: string;
      connectionId: string | null;
    };

type ActiveConnection = {
  id: string;
  hashHex: string;
  hashBytes: Buffer;
  issuedAt: string;
};

type CachedUploadToken = {
  taskId: string;
  gliaTaskId: string;
  connectionId: string | null;
  hashBytes: Buffer;
};

const ZERO_DIGEST = Buffer.alloc(32);

const sha256Digest = (token: string) =>
  createHash("sha256").update(token).digest();

const sha256Hex = (token: string) => sha256Digest(token).toString("hex");

const mintToken = (accountId: string) =>
  `${accountId}.${randomBytes(32).toString("base64url")}`;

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
    readonly issueConnectionToken: Effect.Effect<RescueConnectionToken>;
    readonly connectionStatus: Effect.Effect<RescueConnectionStatusView>;
    readonly revokeConnection: Effect.Effect<void>;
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
      input: { botId: string; expectedEpoch: number },
    ) => Effect.Effect<
      RescueDelegated,
      InvalidInput | NotFound | RescueEpochConflict
    >;
    readonly takeControl: (
      taskId: string,
      input: { expectedEpoch: number },
    ) => Effect.Effect<RescueControlTaken, NotFound | RescueEpochConflict>;
  }
>()("crumble/rescue/Rescue") {
  static readonly layer = (accountId: string) =>
    Layer.effect(
      Rescue,
      Effect.gen(function* () {
        const db = yield* ProductDatabase;
        const blobs = yield* RescueBlobStore;
        const agents = yield* AgentRepository;
        const lock = yield* Semaphore.make(1);

        const [storedConnection] = yield* db
          .select()
          .from(rescueConnections)
          .where(eq(rescueConnections.status, "active"))
          .limit(1)
          .pipe(Effect.orDie);

        let activeConnection: ActiveConnection | null = storedConnection
          ? {
              id: storedConnection.id,
              hashHex: storedConnection.tokenHash,
              hashBytes: Buffer.from(storedConnection.tokenHash, "hex"),
              issuedAt: storedConnection.issuedAt,
            }
          : null;

        const storedTaskTokens = yield* db
          .select({
            id: rescueTasks.id,
            gliaTaskId: rescueTasks.gliaTaskId,
            connectionId: rescueTasks.connectionId,
            uploadTokenHash: rescueTasks.uploadTokenHash,
          })
          .from(rescueTasks)
          .pipe(Effect.orDie);

        const uploadTokens = new Map<string, CachedUploadToken>(
          storedTaskTokens.map((row) => [
            row.uploadTokenHash,
            {
              taskId: row.id,
              gliaTaskId: row.gliaTaskId,
              connectionId: row.connectionId,
              hashBytes: Buffer.from(row.uploadTokenHash, "hex"),
            },
          ]),
        );

        const authenticate = (token: string): RescuePrincipal | null => {
          const digest = sha256Digest(token);
          const hex = digest.toString("hex");
          const current = activeConnection;
          const connectionTarget = current ? current.hashBytes : ZERO_DIGEST;
          const connectionMatched =
            timingSafeEqual(digest, connectionTarget) && current !== null;

          if (connectionMatched) {
            return {
              kind: "connection",
              connectionId: current.id,
              issuedAt: current.issuedAt,
            };
          }

          const candidate = uploadTokens.get(hex);
          const uploadTarget = candidate ? candidate.hashBytes : ZERO_DIGEST;
          const uploadMatched =
            timingSafeEqual(digest, uploadTarget) && candidate !== undefined;

          if (
            uploadMatched &&
            current !== null &&
            candidate.connectionId === current.id
          ) {
            return {
              kind: "upload",
              taskId: candidate.taskId,
              gliaTaskId: candidate.gliaTaskId,
              connectionId: candidate.connectionId,
            };
          }

          return null;
        };

        const isPrincipalActive = (
          principal: RescuePrincipal,
          requiredScope: "connection" | { writeGliaTaskId: string },
        ) => {
          if (activeConnection === null) {
            return false;
          }

          if (principal.kind === "connection") {
            return principal.connectionId === activeConnection.id;
          }

          if (requiredScope === "connection") {
            return false;
          }

          return (
            principal.connectionId === activeConnection.id &&
            principal.gliaTaskId === requiredScope.writeGliaTaskId
          );
        };

        const issueConnectionToken = lock.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* nowIso;
            const connectionId = crypto.randomUUID();
            const token = mintToken(accountId);
            const tokenHash = sha256Hex(token);

            yield* Effect.gen(function* () {
              yield* db
                .update(rescueConnections)
                .set({ status: "revoked", revokedAt: now })
                .where(eq(rescueConnections.status, "active"));

              yield* db.insert(rescueConnections).values({
                id: connectionId,
                tokenHash,
                status: "active",
                issuedAt: now,
                revokedAt: null,
              });
            }).pipe(atomic(db), Effect.orDie);

            activeConnection = {
              id: connectionId,
              hashHex: tokenHash,
              hashBytes: Buffer.from(tokenHash, "hex"),
              issuedAt: now,
            };

            return { token, connectionId, issuedAt: now };
          }),
        );

        const connectionStatus = Effect.gen(function* () {
          const [row] = yield* db
            .select({
              id: rescueConnections.id,
              issuedAt: rescueConnections.issuedAt,
            })
            .from(rescueConnections)
            .where(eq(rescueConnections.status, "active"))
            .limit(1)
            .pipe(Effect.orDie);

          return row
            ? { connected: true, connectionId: row.id, issuedAt: row.issuedAt }
            : { connected: false, connectionId: null, issuedAt: null };
        });

        const revokeConnection = lock.withPermits(1)(
          Effect.gen(function* () {
            const now = yield* nowIso;

            yield* db
              .update(rescueConnections)
              .set({ status: "revoked", revokedAt: now })
              .where(eq(rescueConnections.status, "active"))
              .pipe(Effect.orDie);

            activeConnection = null;
          }),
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
              if (!isPrincipalActive(principal, "connection")) {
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
              const connectionId = activeConnection?.id ?? null;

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

              uploadTokens.set(uploadTokenHash, {
                taskId: id,
                gliaTaskId: input.gliaTaskId,
                connectionId,
                hashBytes: Buffer.from(uploadTokenHash, "hex"),
              });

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
          if (!isPrincipalActive(principal, "connection")) {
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
          if (!isPrincipalActive(principal, { writeGliaTaskId: gliaTaskId })) {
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
                !isPrincipalActive(principal, { writeGliaTaskId: gliaTaskId })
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
            if (!isPrincipalActive(principal, "connection")) {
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
                !isPrincipalActive(principal, { writeGliaTaskId: gliaTaskId })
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
              if (!isPrincipalActive(principal, "connection")) {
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

        const delegate = Effect.fn("Rescue.delegate")(function* (
          taskId: string,
          input: { botId: string; expectedEpoch: number },
        ) {
          if (!(yield* agents.get(input.botId))) {
            return yield* new InvalidInput({
              message: `Unknown bot ${input.botId}`,
            });
          }

          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const now = yield* nowIso;

              const [updated] = yield* db
                .update(rescueTasks)
                .set({
                  driver: "bot",
                  botId: input.botId,
                  controlEpoch: sql`${rescueTasks.controlEpoch} + 1`,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(rescueTasks.id, taskId),
                    eq(rescueTasks.controlEpoch, input.expectedEpoch),
                  ),
                )
                .returning({
                  id: rescueTasks.id,
                  botId: rescueTasks.botId,
                  controlEpoch: rescueTasks.controlEpoch,
                })
                .pipe(Effect.orDie);

              if (updated) {
                const delegated: RescueDelegated = {
                  id: updated.id,
                  driver: "bot",
                  botId: required(updated.botId, "botId was not set"),
                  controlEpoch: updated.controlEpoch,
                };

                return delegated;
              }

              const [existing] = yield* db
                .select({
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

              return yield* new RescueEpochConflict({
                driver: existing.driver,
                controlEpoch: existing.controlEpoch,
              });
            }),
          );
        });

        const takeControl = Effect.fn("Rescue.takeControl")(function* (
          taskId: string,
          input: { expectedEpoch: number },
        ) {
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const now = yield* nowIso;

              const [updated] = yield* db
                .update(rescueTasks)
                .set({
                  driver: "user",
                  botId: null,
                  controlEpoch: sql`${rescueTasks.controlEpoch} + 1`,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(rescueTasks.id, taskId),
                    eq(rescueTasks.controlEpoch, input.expectedEpoch),
                  ),
                )
                .returning({
                  id: rescueTasks.id,
                  controlEpoch: rescueTasks.controlEpoch,
                })
                .pipe(Effect.orDie);

              if (updated) {
                const taken: RescueControlTaken = {
                  id: updated.id,
                  driver: "user",
                  controlEpoch: updated.controlEpoch,
                };

                return taken;
              }

              const [existing] = yield* db
                .select({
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

              return yield* new RescueEpochConflict({
                driver: existing.driver,
                controlEpoch: existing.controlEpoch,
              });
            }),
          );
        });

        return Rescue.of({
          authenticate,
          issueConnectionToken,
          connectionStatus,
          revokeConnection,
          listTasks,
          createTask,
          getTask,
          putArtifact,
          downloadArtifact,
          completeTask,
          markRestored,
          delegate,
          takeControl,
        });
      }),
    );
}
