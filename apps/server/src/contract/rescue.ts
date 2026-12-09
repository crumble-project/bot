import { z } from "@hono/zod-openapi";

export const RESCUE_CONNECTION_STATUSES = ["active", "revoked"] as const;

export const RESCUE_TASK_STATES = ["active", "finished"] as const;

export const RESCUE_SAVE_STATES = ["none", "saved"] as const;

export const RESCUE_EXECUTIONS = ["glia", "laptop", "bot"] as const;

export const RESCUE_DRIVERS = ["user", "bot"] as const;

export const MAX_RESCUE_ARTIFACT_BYTES = 256 * 1024 * 1024;

export const MAX_RESCUE_CONNECTION_LABEL_LENGTH = 100;

export type RescueConnectionStatus =
  (typeof RESCUE_CONNECTION_STATUSES)[number];

export type RescueTaskState = (typeof RESCUE_TASK_STATES)[number];

export type RescueSaveState = (typeof RESCUE_SAVE_STATES)[number];

export type RescueExecution = (typeof RESCUE_EXECUTIONS)[number];

export type RescueDriver = (typeof RESCUE_DRIVERS)[number];

export const rescueArtifactNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,128}$/u)
  .refine((name) => name !== "." && name !== "..", {
    message: "Artifact name cannot be . or ..",
  });

export const rescueGliaTaskIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) => value !== "." && value !== ".." && !/[\s/\\]/u.test(value),
    {
      message: "Invalid gliaTaskId",
    },
  );

export const rescueGliaTaskParams = z.object({
  gliaTaskId: rescueGliaTaskIdSchema.openapi({
    param: { name: "gliaTaskId", in: "path", required: true },
  }),
});

export const rescueArtifactParams = rescueGliaTaskParams.extend({
  name: rescueArtifactNameSchema.openapi({
    param: { name: "name", in: "path", required: true },
  }),
});

export const rescueConnectionTokenResponse = z
  .object({
    token: z.string(),
    connectionId: z.string(),
    issuedAt: z.string(),
  })
  .openapi("RescueConnectionToken");

export const rescueConnectionTokenInput = z
  .object({
    label: z.string().max(MAX_RESCUE_CONNECTION_LABEL_LENGTH).optional(),
  })
  .strict();

export const rescueConnectionSummaryResponse = z
  .object({
    id: z.string(),
    label: z.string(),
    issuedAt: z.string(),
  })
  .openapi("RescueConnection");

export const rescueConnectionStatusResponse = z
  .object({
    connected: z.boolean(),
    connectionId: z.string().nullable(),
    issuedAt: z.string().nullable(),
    connections: z.array(rescueConnectionSummaryResponse),
  })
  .openapi("RescueConnectionStatus");

export const rescueBotsResponse = z
  .object({
    bots: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          enabled: z.boolean(),
        })
        .strict()
        .openapi("RescueBot"),
    ),
  })
  .openapi("RescueBots");

export const rescueScopedConnectionResponse = z
  .object({
    connectionId: z.string(),
    status: z.literal("active"),
    issuedAt: z.string(),
  })
  .openapi("RescueScopedConnection");

export const rescueCreateTaskInput = z
  .object({
    gliaTaskId: rescueGliaTaskIdSchema,
    title: z.string().max(500).nullable().optional(),
    repo: z.string().min(1).max(2000),
    branch: z.string().min(1).max(500),
    baseRev: z.string().min(1).max(200),
    cwd: z.string().min(1).max(2000),
    sessionId: z.string().min(1).max(200).nullable().optional(),
    worktree: z.string().min(1).max(2000).nullable().optional(),
    sandboxId: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();

export const rescueCreateTaskResponse = z
  .object({
    id: z.string(),
    gliaTaskId: z.string(),
    uploadToken: z.string(),
    controlToken: z.string(),
    driver: z.literal("user"),
    controlEpoch: z.literal(0),
    execution: z.literal("glia"),
    saveState: z.literal("none"),
  })
  .openapi("RescueCreatedTask");

export const rescueArtifactSummaryResponse = z
  .object({
    name: z.string(),
    sha256: z.string(),
    size: z.number().int(),
  })
  .openapi("RescueArtifact");

export const rescueTaskResponse = z
  .object({
    id: z.string(),
    connectionId: z.string().nullable(),
    gliaTaskId: z.string(),
    title: z.string().nullable(),
    repo: z.string(),
    branch: z.string(),
    baseRev: z.string(),
    cwd: z.string(),
    sessionId: z.string().nullable(),
    worktree: z.string().nullable(),
    sandboxId: z.string().nullable(),
    taskState: z.enum(RESCUE_TASK_STATES),
    saveState: z.enum(RESCUE_SAVE_STATES),
    execution: z.enum(RESCUE_EXECUTIONS),
    driver: z.enum(RESCUE_DRIVERS),
    botId: z.string().nullable(),
    botConversationId: z.string().nullable(),
    controlEpoch: z.number().int(),
    savedAt: z.string().nullable(),
    restoredAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    artifacts: z.array(rescueArtifactSummaryResponse),
  })
  .openapi("RescueTask");

export const rescueTasksResponse = z
  .object({
    tasks: z.array(rescueTaskResponse),
  })
  .openapi("RescueTasks");

export const MAX_RESCUE_INSTRUCTION_CHARS = 4000;

export const rescueDelegateInput = z
  .object({
    botId: z.string().trim().min(1),
    expectedEpoch: z.number().int().nonnegative(),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(MAX_RESCUE_INSTRUCTION_CHARS)
      .optional()
      .openapi({
        description:
          "What the bot should do with the task, in the owner's words. Crumble posts it to the bot's main chat, which starts a bot turn. Without it, the bot takes control and waits.",
      }),
  })
  .strict();

export const rescueDelegateResponse = z
  .object({
    id: z.string(),
    driver: z.literal("bot"),
    botId: z.string(),
    controlEpoch: z.number().int(),
  })
  .openapi("RescueDelegated");

export const rescueTakeControlInput = z
  .object({
    expectedEpoch: z.number().int().nonnegative(),
  })
  .strict();

export const rescueTakeControlResponse = z
  .object({
    id: z.string(),
    driver: z.literal("user"),
    controlEpoch: z.number().int(),
  })
  .openapi("RescueControlTaken");

export const rescueEpochConflictResponse = z
  .object({
    error: z.literal("epoch_conflict"),
    driver: z.enum(RESCUE_DRIVERS),
    controlEpoch: z.number().int(),
  })
  .openapi("RescueEpochConflict");

export const rescueSandboxLostResponse = z
  .object({
    error: z.literal("sandbox_lost"),
  })
  .openapi("RescueSandboxLost");

export const rescueLiveTaskResponse = z
  .object({
    connected: z.boolean(),
    driver: z.enum(RESCUE_DRIVERS),
    controlEpoch: z.number().int(),
    state: z.unknown().optional(),
  })
  .openapi("RescueLiveTask");

export const rescueCompleteTaskInput = z
  .object({
    sessionId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();

export const rescueCompleteTaskResponse = z
  .object({
    id: z.string(),
    gliaTaskId: z.string(),
    saveState: z.literal("saved"),
    savedAt: z.string(),
    driver: z.enum(RESCUE_DRIVERS),
    execution: z.enum(RESCUE_EXECUTIONS),
  })
  .openapi("RescueCompletedTask");

export const rescueRestoredResponse = z
  .object({
    id: z.string(),
    gliaTaskId: z.string(),
    execution: z.literal("laptop"),
    restoredAt: z.string(),
  })
  .openapi("RescueRestoredTask");

export const rescueContinueInWorkspaceInput = z
  .object({
    botId: z.string().trim().min(1),
  })
  .strict();

export const rescueContinueInWorkspaceResponse = z
  .object({
    id: z.string(),
    gliaTaskId: z.string(),
    execution: z.enum(["glia", "bot_workspace"]),
    pendingExecution: z.literal("bot_workspace").nullable(),
    botId: z.string(),
    driver: z.enum(RESCUE_DRIVERS),
    controlEpoch: z.number().int(),
  })
  .openapi("RescueContinuedInWorkspace");

export type RescueConnectionToken = z.infer<
  typeof rescueConnectionTokenResponse
>;

export type RescueConnectionStatusView = z.infer<
  typeof rescueConnectionStatusResponse
>;

export type RescueBot = z.infer<typeof rescueBotsResponse>["bots"][number];

export type RescueCreateTaskInput = z.infer<typeof rescueCreateTaskInput>;

export type RescueCreatedTask = z.infer<typeof rescueCreateTaskResponse>;

export type RescueArtifactSummary = z.infer<
  typeof rescueArtifactSummaryResponse
>;

export type RescueTask = z.infer<typeof rescueTaskResponse>;

export type RescueCompleteTaskInput = z.infer<typeof rescueCompleteTaskInput>;

export type RescueCompletedTask = z.infer<typeof rescueCompleteTaskResponse>;

export type RescueRestoredTask = z.infer<typeof rescueRestoredResponse>;

export type RescueDelegated = z.infer<typeof rescueDelegateResponse>;

export type RescueControlTaken = z.infer<typeof rescueTakeControlResponse>;

export type RescueLiveTask = z.infer<typeof rescueLiveTaskResponse>;

export type RescueContinueInWorkspaceInput = z.infer<
  typeof rescueContinueInWorkspaceInput
>;

export type RescueContinuedInWorkspace = z.infer<
  typeof rescueContinueInWorkspaceResponse
>;
