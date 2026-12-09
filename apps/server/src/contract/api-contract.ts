import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { Predicate } from "effect";
import { WEB_SEARCH_PROVIDER_IDS } from "../shared/vendors";
import { ACTIVITY_KINDS, CONTROL_HOLDERS } from "../shared/domain";
import { agentInput, expectedProfileRevision } from "./agents";
import { agentFolderInput } from "./agent-folder";
import {
  credentialSaveInput,
  loginSaveInput,
  passwordManagerIdInput,
  providerKeyInput,
  secretInput,
} from "./secrets";
import { reasoningPreviewInput, reasoningPreviewResponse } from "./reasoning";
import { skillLifecycleInput } from "./skills";
import { MAX_ATTACHMENTS } from "../shared/attachment-rules";
import { MAX_MESSAGE_CHARS, MAX_SECRET_CHARS } from "../shared/limits";
import { MAX_MCP_SERVER_NAME_CHARS } from "./limits";
import {
  activityFeedResponse,
  agentPreviewResponse,
  agentResponse,
  botRequestResponse,
  capabilitiesResponse,
  chatSnapshotResponse,
  codingJobsResponse,
  compactResponse,
  credentialResponse,
  credentialUseResponse,
  credentialsResponse,
  describedMcpServerResponse,
  desktopControlResponse,
  desktopJobsResponse,
  desktopStatusResponse,
  desktopViewerResponse,
  eventSchemas,
  executionResponse,
  healthResponse,
  historyResponse,
  jobHistoryResponse,
  learnedChangeResponse,
  libraryFileResponse,
  listedSkillResponse,
  loginResponse,
  loginUseResponse,
  loginsResponse,
  mcpServerResponse,
  modelResponse,
  oauthStartResponse,
  passwordManagerResponse,
  passwordManagersResponse,
  pluginSettingResponse,
  pluginSettingsResponse,
  providerConfiguredResponse,
  providerResponse,
  scheduleResponse,
  scheduleRunResponse,
  scriptRunResponse,
  skillPackageResponse,
  uploadFileResponse,
  usageResponse,
} from "./api-responses";
import {
  body,
  define,
  defineRescue,
  defineVoiceGateway,
  empty,
  json,
} from "./route";
import {
  rescueArtifactParams,
  rescueArtifactSummaryResponse,
  rescueBotsResponse,
  rescueCompleteTaskInput,
  rescueCompleteTaskResponse,
  rescueConnectionStatusResponse,
  rescueConnectionTokenInput,
  rescueConnectionTokenResponse,
  rescueContinueInWorkspaceInput,
  rescueContinueInWorkspaceResponse,
  rescueCreateTaskInput,
  rescueCreateTaskResponse,
  rescueDelegateInput,
  rescueDelegateResponse,
  rescueEpochConflictResponse,
  rescueGliaTaskParams,
  rescueLiveTaskResponse,
  rescueRestoredResponse,
  rescueSandboxLostResponse,
  rescueScopedConnectionResponse,
  rescueTakeControlInput,
  rescueTakeControlResponse,
  rescueTaskResponse,
  rescueTasksResponse,
} from "./rescue";
import { isZodSchema } from "../shared/zod-guards";
import { pushRoutes } from "./push";
import { adminRoutes } from "./admin";
import {
  gatewayConfigInput,
  gatewayResponse,
  gatewaysResponse,
} from "./message-gateway";
import {
  createdEventSourceResponse,
  eventSourceInput,
  eventSourcesResponse,
  relayStatusResponse,
  relayUrlInput,
} from "./event-sources";
import {
  spokenMessageInput,
  voiceCallParams,
  voiceCallReportInput,
  voiceGatewayConfigInput,
  voiceGatewayEventsInput,
  voiceGatewayResponse,
  voiceGatewayTokenResponse,
  callRequestResponse,
  voiceCallStartInput,
  voiceLineCallParams,
  voiceLineParams,
  voiceLinesReportInput,
} from "./voice-gateway";
import {
  githubBotsInput,
  githubAppSignInInput,
  githubAppSignInResponse,
  githubAppCompleteInput,
  githubAppManifestInput,
  githubAppManifestResponse,
  githubAppResponse,
  githubAppsResponse,
  githubAccountResponse,
  githubAccountsResponse,
} from "./github-apps";
export type BotInput = z.input<typeof agentInput>;

export const jobAnswerInput = z.object({
  questionId: z.string().min(1),
  text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
});

const filePageInput = z.object({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const fileHeaders = z.object({
  "x-file-name": z.string().min(1),
  "content-type": z.string().min(1),
});

const rawFileBody = {
  required: true,
  content: {
    "*/*": {
      schema: z.string().openapi({ format: "binary" }),
    },
  },
};

const fileBytes = {
  description: "File bytes with safe download headers",
  content: {
    "application/octet-stream": {
      schema: z.string().openapi({ format: "binary" }),
    },
  },
};

export const snapshotInput = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const chatEventsInput = snapshotInput.extend({
  partial: z.stringbool().optional().openapi({
    description:
      "With partial=true, each snapshot's partial carries the reply text the bot is writing, updated about every 100 ms. Without it, partial stays empty and replies appear only when the turn ends.",
  }),
});

export const historyInput = snapshotInput.extend({
  before: z.string().min(1).max(200).optional(),
});

const voiceLineEventsInput = chatEventsInput.extend({
  callId: z.uuid().optional().openapi({
    description:
      "The call the turn belongs to. For the line's active outside call, the stream sends that call's conversation; for another outside call's ID it answers 409: hang up. Without it, the stream follows the line's active call.",
  }),
});

export const desktopControlInput = z.object({
  holder: z.enum(CONTROL_HOLDERS),
});

export const desktopViewerInput = z.object({
  passive: z.stringbool().optional(),
});

const messageFields = z.object({
  content: z.string().trim().max(MAX_MESSAGE_CHARS),
  requestId: z.uuid(),
  replyTo: z.string().min(1).max(200).optional(),
  files: z.array(z.uuid()).max(MAX_ATTACHMENTS).default([]),
});

export const messageInput = messageFields
  .extend({
    timezone: z.string().min(1).max(100).optional(),
  })
  .strict()
  .refine((value) => value.content || value.files.length, {
    message: "Write a message or attach a file",
    path: ["content"],
  });

export const credentialUsesInput = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().min(1).max(200).optional(),
});

export const scriptRunsInput = credentialUsesInput.extend({
  limit: credentialUsesInput.shape.limit.default(20),
});

export const changesInput = credentialUsesInput.extend({
  agentId: z.uuid().optional(),
});

export const activityInput = z.object({
  agentId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  kind: z.enum([...ACTIVITY_KINDS, "change"]).optional(),
  cursor: z.string().min(1).max(8000).optional(),
});

export const passwordManagerTokenInput = z.object({
  token: z.string().trim().min(1).max(MAX_SECRET_CHARS),
});

const passwordManagerParams = z.object({ id: passwordManagerIdInput });

const pluginSettingParams = z.object({
  pluginId: z.string().min(1).max(200),
  key: z.string().min(1).max(200),
});

export const oauthInput = z.object({
  redirectUri: z
    .string()
    .max(500)
    .regex(/^[a-z][a-z0-9+.-]*:\S+$/i, "Use an absolute redirect URI"),
});

export const oauthCallbackInput = z.object({
  code: z.string().min(1).max(4000),
  state: z.string().min(1).max(200),
  iss: z.string().min(1).max(500).optional(),
});

export const mcpInput = z.object({
  name: z.string().trim().min(1).max(MAX_MCP_SERVER_NAME_CHARS),
  url: z
    .url()
    .refine(
      (value) => ["http:", "https:"].includes(new URL(value).protocol),
      "Use an HTTP or HTTPS URL",
    ),
  enabled: z.boolean().default(true),
  token: secretInput.nullable().optional(),
  oauthClientId: z.string().trim().min(1).max(500).nullable().optional(),
  oauthClientSecret: secretInput.nullable().optional(),
});

export const mcpCreateInput = mcpInput.extend({
  agentId: z.uuid().nullable().default(null),
});

export const attachmentIndex = z.coerce
  .number()
  .int()
  .min(0)
  .max(MAX_ATTACHMENTS - 1);

const id = z.object({ id: z.string() });

const credentialParams = id.extend({ name: z.string() });
const skillParams = id.extend({ skillId: z.string() });

const isDefaultField = (
  field: z.ZodType,
): field is z.ZodType & { unwrap: () => z.ZodType } =>
  field.def.type === "default" &&
  Predicate.hasProperty(field, "unwrap") &&
  Predicate.isFunction(field["unwrap"]);

export function patchInput(schema: z.ZodObject<Record<string, z.ZodType>>) {
  const fields: Record<string, z.ZodType> = {};

  for (const [key, field] of Object.entries(schema.shape)) {
    const inner = isDefaultField(field) ? field.unwrap() : field;

    if (isZodSchema(inner)) {
      fields[key] = inner.optional();
    }
  }

  return z.object(fields);
}

export const botRequestApproval = z.object({ proposal: agentInput.optional() });

export const routes = {
  health: createRoute({
    method: "get",
    path: "/health",
    operationId: "getHealth",
    security: [],
    responses: { 200: json(healthResponse) },
  }),
  openAPI: createRoute({
    method: "get",
    path: "/openapi.json",
    operationId: "getOpenAPI",
    description: "This document, generated by the running server.",
    security: [],
    responses: { 200: json(z.looseObject({ openapi: z.string() })) },
  }),
  capabilities: define({
    method: "get",
    path: "/v1/capabilities",
    operationId: "getCapabilities",
    responses: { 200: json(capabilitiesResponse) },
  }),
  ...pushRoutes,
  ...adminRoutes,
  messageGateways: define({
    method: "get",
    path: "/v1/message-gateways",
    operationId: "messageGateways",
    responses: { 200: json(gatewaysResponse) },
  }),
  updateMessageGateway: define({
    method: "put",
    path: "/v1/message-gateways/{id}",
    operationId: "updateMessageGateway",
    request: {
      params: z.object({ id: z.string().min(1).max(200) }),
      body: body(gatewayConfigInput),
    },
    responses: { 200: json(gatewayResponse) },
  }),
  eventRelay: define({
    method: "get",
    path: "/v1/event-relay",
    operationId: "getEventRelay",
    description:
      "The account's event relay: its URL, whether the Doorstep account token is set (plugin setting `doorstep:token`), and the connection status.",
    responses: { 200: json(relayStatusResponse) },
  }),
  updateEventRelay: define({
    method: "put",
    path: "/v1/event-relay",
    operationId: "updateEventRelay",
    description:
      "Sets the event relay URL, or removes it with `null`, which disconnects the relay.",
    request: { body: body(relayUrlInput) },
    responses: { 200: json(relayStatusResponse) },
  }),
  voiceGateway: define({
    method: "get",
    path: "/v1/voice-gateway",
    operationId: "getVoiceGateway",
    description:
      "The account's voice gateway: its lines and the owner's numbers, when its token was issued, and the connection status.",
    responses: { 200: json(voiceGatewayResponse) },
  }),
  updateVoiceGateway: define({
    method: "put",
    path: "/v1/voice-gateway",
    operationId: "updateVoiceGateway",
    description:
      "Saves the voice gateway's lines and the owner's numbers. 400 for an unknown bot.",
    request: { body: body(voiceGatewayConfigInput) },
    responses: { 200: json(voiceGatewayResponse) },
  }),
  issueVoiceGatewayToken: define({
    method: "post",
    path: "/v1/voice-gateway/token",
    operationId: "issueVoiceGatewayToken",
    description:
      "Issues the voice gateway token, returned only once. An earlier token stops working at once.",
    responses: { 201: json(voiceGatewayTokenResponse) },
  }),
  revokeVoiceGatewayToken: define({
    method: "delete",
    path: "/v1/voice-gateway/token",
    operationId: "revokeVoiceGatewayToken",
    description: "Revokes the voice gateway token. 404 when none is issued.",
    responses: { 204: empty },
  }),
  voiceGatewayEvents: defineVoiceGateway({
    method: "get",
    path: "/v1/voice/events",
    operationId: "streamVoiceGatewayEvents",
    "x-sse-events": {
      config: { $ref: "#/components/schemas/VoiceGatewayConfigEvent" },
      call: { $ref: "#/components/schemas/VoiceCallEvent" },
      cancel: { $ref: "#/components/schemas/VoiceCallCancelEvent" },
      replaced: { $ref: "#/components/schemas/VoiceGatewayReplacedEvent" },
      heartbeat: { $ref: "#/components/schemas/HeartbeatEvent" },
    },
    description:
      "Server-sent events for the voice gateway. A config event comes first and after every change to lines, owner numbers, or their bots. With calls=true, call and cancel events ask the gateway to place and hang up calls to the owner. One stream is live per account: a new connection sends replaced to the older one and closes it. Revoking or replacing the token closes the stream.",
    request: { query: voiceGatewayEventsInput },
    responses: {
      200: {
        description: "SSE stream, not a JSON array",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  sendSpokenMessage: defineVoiceGateway({
    method: "post",
    path: "/v1/voice/lines/{username}/messages",
    operationId: "sendSpokenMessage",
    description:
      "Sends what the owner said on a call to the line's bot. On the line's active outside call, what the callee said goes to that call's conversation instead, never the bot chat, under requestId outside-call:{callId}:{requestId}. The same IDs with other content answer 409, and so do a callId whose call ended and an outside call's ID that is not the line's active call: hang up. A callId the server doesn't know is accepted.",
    request: { params: voiceLineParams, body: body(spokenMessageInput) },
    responses: { 202: json(executionResponse) },
  }),
  voiceLineEvents: defineVoiceGateway({
    method: "get",
    path: "/v1/voice/lines/{username}/events",
    operationId: "streamVoiceLineEvents",
    "x-sse-events": {
      snapshot: { $ref: "#/components/schemas/ChatSnapshot" },
      heartbeat: { $ref: "#/components/schemas/HeartbeatEvent" },
    },
    description:
      "The line's bot chat as server-sent events, the same as /v1/agents/{id}/events. While the line's active call is an outside call, the snapshots are that call's conversation instead. The stream closes when the line gets another bot, is removed, or its bot is deleted or disabled.",
    request: { params: voiceLineParams, query: voiceLineEventsInput },
    responses: {
      200: {
        description: "SSE stream, not a JSON array",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  spokenExecution: defineVoiceGateway({
    method: "get",
    path: "/v1/voice/lines/{username}/executions/{executionId}",
    operationId: "getSpokenExecution",
    description:
      "A spoken message's execution, the bot's reply to it when its status is done, and whether the bot asked to hang up. Stop polling when the status is failed or cancelled: reply stays null. 404 unless the execution is a spoken message to the line's bot or a callee's message on its outside call; 409 for a callee's message whose outside call is not the line's active call.",
    request: { params: voiceLineParams.extend({ executionId: z.string() }) },
    responses: {
      200: json(
        z
          .object({
            execution: executionResponse,
            reply: z.array(z.string()).nullable().openapi({
              description:
                "The bot's reply, read by the message's submission; null unless the execution's status is done. A failed or cancelled execution never gets one.",
            }),
            hangUp: z.boolean().openapi({
              description:
                "True when the bot asked to end the call: hang up once the reply was read aloud, then report the end with reason hungUp.",
            }),
          })
          .openapi("SpokenExecution"),
      ),
    },
  }),
  startVoiceCall: defineVoiceGateway({
    method: "put",
    path: "/v1/voice/lines/{username}/calls/{callId}",
    operationId: "startVoiceCall",
    description:
      "Reports that a call on the line started, before the greeting is spoken; send it again after every config event while the call runs. For a call a bot placed, it also settles the call as answered. A call nobody confirms within 15 seconds of a new events stream, or 60 seconds without one, ends. 409 when the call ended, another call is active on the line, or the callId is an outside call's that no longer rings: hang up.",
    request: { params: voiceLineCallParams, body: body(voiceCallStartInput) },
    responses: { 204: empty },
  }),
  reportVoiceCall: defineVoiceGateway({
    method: "post",
    path: "/v1/voice/calls/{callId}",
    operationId: "reportVoiceCall",
    description:
      "Reports a call a bot placed: ringing as soon as dialing starts, then how it settled. A call not acknowledged within 15 seconds, or not settled within 3 minutes 30 seconds of its call event, is cancelled. 404 for a call that is neither waiting to settle nor active: hang up. ended reports that a started call ended, and answers 204 for any callId.",
    request: { params: voiceCallParams, body: body(voiceCallReportInput) },
    responses: { 204: empty },
  }),
  reportVoiceLines: defineVoiceGateway({
    method: "put",
    path: "/v1/voice/lines",
    operationId: "reportVoiceLines",
    description:
      "Reports which lines the voice gateway registered with the telephone system. Accepted only while this token's /v1/voice/events stream is live, 409 otherwise; the owner sees the report in settings until that stream closes.",
    request: { body: body(voiceLinesReportInput) },
    responses: { 204: empty },
  }),
  issueRescueConnectionToken: define({
    method: "post",
    path: "/v1/rescue-connection/token",
    operationId: "issueRescueConnectionToken",
    description:
      "Issues a rescue connection token for Glia on one computer, with an optional label such as its host name. Earlier connections stay active.",
    request: {
      body: {
        required: false,
        content: {
          "application/json": {
            schema: rescueConnectionTokenInput,
          },
        },
      },
    },
    responses: { 200: json(rescueConnectionTokenResponse) },
  }),
  getRescueConnection: define({
    method: "get",
    path: "/v1/rescue-connection",
    operationId: "getRescueConnection",
    description:
      "Returns the account's active rescue connections. connectionId and issuedAt describe the newest one.",
    responses: { 200: json(rescueConnectionStatusResponse) },
  }),
  revokeRescueConnection: define({
    method: "delete",
    path: "/v1/rescue-connection",
    operationId: "revokeRescueConnection",
    description:
      "Revokes every active rescue connection while preserving saved rescue tasks and artifacts.",
    responses: { 204: empty },
  }),
  revokeOneRescueConnection: define({
    method: "delete",
    path: "/v1/rescue-connection/{id}",
    operationId: "revokeOneRescueConnection",
    description:
      "Revokes one rescue connection and leaves the account's other connections active.",
    request: { params: id },
    responses: { 204: empty },
  }),
  listRescueTasks: define({
    method: "get",
    path: "/v1/rescue-tasks",
    operationId: "listRescueTasks",
    description: "Lists rescued tasks for this account.",
    responses: { 200: json(rescueTasksResponse) },
  }),
  delegateRescueTask: define({
    method: "post",
    path: "/v1/rescue-tasks/{id}/delegate",
    operationId: "delegateRescueTask",
    description: "Transfers control of a rescued task to a bot using CAS.",
    request: { params: id, body: body(rescueDelegateInput) },
    responses: {
      200: json(rescueDelegateResponse),
      409: json(rescueEpochConflictResponse, "Epoch conflict"),
      503: json(rescueSandboxLostResponse, "Sandbox control tunnel lost"),
    },
  }),
  takeControlRescueTask: define({
    method: "post",
    path: "/v1/rescue-tasks/{id}/take-control",
    operationId: "takeControlRescueTask",
    description: "Takes control of a rescued task back for the user using CAS.",
    request: { params: id, body: body(rescueTakeControlInput) },
    responses: {
      200: json(rescueTakeControlResponse),
      409: json(rescueEpochConflictResponse, "Epoch conflict"),
      503: json(rescueSandboxLostResponse, "Sandbox control tunnel lost"),
    },
  }),
  getRescueTaskLive: define({
    method: "get",
    path: "/v1/rescue-tasks/{id}/live",
    operationId: "getRescueTaskLive",
    description:
      "Returns live control tunnel status and current snapshot for a rescued task.",
    request: { params: id },
    responses: {
      200: json(rescueLiveTaskResponse),
    },
  }),
  continueRescueTaskInWorkspace: define({
    method: "post",
    path: "/v1/rescue-tasks/{id}/continue-in-workspace",
    operationId: "continueRescueTaskInWorkspace",
    description:
      "Moves execution of a rescued task to a bot workspace at a safe boundary without changing the driver or control epoch.",
    request: { params: id, body: body(rescueContinueInWorkspaceInput) },
    responses: {
      200: json(rescueContinueInWorkspaceResponse),
    },
  }),
  rescueConnectionInfo: defineRescue({
    method: "get",
    path: "/v1/rescue/connection",
    operationId: "getScopedRescueConnection",
    description: "Verifies the active Glia rescue connection token.",
    responses: { 200: json(rescueScopedConnectionResponse) },
  }),
  listRescueBots: defineRescue({
    method: "get",
    path: "/v1/rescue/bots",
    operationId: "listRescueBots",
    description:
      "Lists the account's bots by ID, name, and enabled state for a connection token.",
    responses: { 200: json(rescueBotsResponse) },
  }),
  delegateRescueTaskByGliaTaskId: defineRescue({
    method: "post",
    path: "/v1/rescue/tasks/{gliaTaskId}/delegate",
    operationId: "delegateRescueTaskByGliaTaskId",
    description:
      "Transfers control of a rescued task to a bot using CAS, for a connection token.",
    request: {
      params: rescueGliaTaskParams,
      body: body(rescueDelegateInput),
    },
    responses: {
      200: json(rescueDelegateResponse),
      409: json(rescueEpochConflictResponse, "Epoch conflict"),
      503: json(rescueSandboxLostResponse, "Sandbox control tunnel lost"),
    },
  }),
  takeControlRescueTaskByGliaTaskId: defineRescue({
    method: "post",
    path: "/v1/rescue/tasks/{gliaTaskId}/take-control",
    operationId: "takeControlRescueTaskByGliaTaskId",
    description:
      "Takes control of a rescued task back for the user using CAS, for a connection token.",
    request: {
      params: rescueGliaTaskParams,
      body: body(rescueTakeControlInput),
    },
    responses: {
      200: json(rescueTakeControlResponse),
      409: json(rescueEpochConflictResponse, "Epoch conflict"),
      503: json(rescueSandboxLostResponse, "Sandbox control tunnel lost"),
    },
  }),
  createRescueTask: defineRescue({
    method: "post",
    path: "/v1/rescue/tasks",
    operationId: "createRescueTask",
    description:
      "Registers a rescue task and mints single-task upload and control tokens.",
    request: { body: body(rescueCreateTaskInput) },
    responses: { 201: json(rescueCreateTaskResponse) },
  }),
  getRescueTask: defineRescue({
    method: "get",
    path: "/v1/rescue/tasks/{gliaTaskId}",
    operationId: "getRescueTask",
    description: "Reads a rescue task and its artifact summaries.",
    request: { params: rescueGliaTaskParams },
    responses: { 200: json(rescueTaskResponse) },
  }),
  uploadRescueArtifact: defineRescue({
    method: "put",
    path: "/v1/rescue/tasks/{gliaTaskId}/artifacts/{name}",
    operationId: "uploadRescueArtifact",
    description:
      "Uploads a durable binary artifact for a rescue task using a write-only upload token or active connection token.",
    request: {
      params: rescueArtifactParams,
      body: {
        required: true,
        content: {
          "application/octet-stream": {
            schema: z.string().openapi({ format: "binary" }),
          },
        },
      },
    },
    responses: { 200: json(rescueArtifactSummaryResponse) },
  }),
  downloadRescueArtifact: defineRescue({
    method: "get",
    path: "/v1/rescue/tasks/{gliaTaskId}/artifacts/{name}",
    operationId: "downloadRescueArtifact",
    description: "Downloads a saved artifact blob for a rescue task.",
    request: { params: rescueArtifactParams },
    responses: {
      200: {
        description: "Artifact bytes with X-Rescue-SHA256 header",
        content: {
          "application/octet-stream": {
            schema: z.string().openapi({ format: "binary" }),
          },
        },
        headers: {
          "X-Rescue-SHA256": {
            schema: { type: "string" },
            description: "SHA-256 hex digest of the artifact bytes.",
          },
        },
      },
    },
  }),
  completeRescueTask: defineRescue({
    method: "post",
    path: "/v1/rescue/tasks/{gliaTaskId}/complete",
    operationId: "completeRescueTask",
    description:
      "Marks a finished rescue task as durably saved after verifying all recorded artifact blobs exist on disk.",
    request: {
      params: rescueGliaTaskParams,
      body: {
        required: false,
        content: {
          "application/json": {
            schema: rescueCompleteTaskInput,
          },
        },
      },
    },
    responses: { 200: json(rescueCompleteTaskResponse) },
  }),
  markRescueTaskRestored: defineRescue({
    method: "post",
    path: "/v1/rescue/tasks/{gliaTaskId}/restored",
    operationId: "markRescueTaskRestored",
    description:
      "Marks a saved rescue task as restored to the user's laptop while keeping the durable server copy intact.",
    request: { params: rescueGliaTaskParams },
    responses: { 200: json(rescueRestoredResponse) },
  }),
  githubApps: define({
    method: "get",
    path: "/v1/github-apps",
    operationId: "listGithubApps",
    description:
      "The account's GitHub Apps, each the GitHub identity its bots act through in one GitHub account's repositories.",
    responses: { 200: json(githubAppsResponse) },
  }),
  createGithubAppManifest: define({
    method: "post",
    path: "/v1/github-apps/manifest",
    operationId: "createGithubAppManifest",
    description:
      "Starts creating a private GitHub App. The client posts `manifest` as a form field to `url`; GitHub then sends the owner to `{origin}/github-app/callback` with a code and state.",
    request: { body: body(githubAppManifestInput) },
    responses: { 200: json(githubAppManifestResponse) },
  }),
  completeGithubApp: define({
    method: "post",
    path: "/v1/github-apps/complete",
    operationId: "completeGithubApp",
    description:
      "Exchanges the code GitHub redirected back with for the App's keys, within an hour of starting. 400 for a stale or reused state.",
    request: { body: body(githubAppCompleteInput) },
    responses: { 200: json(githubAppResponse) },
  }),
  connectGithubApp: define({
    method: "post",
    path: "/v1/github-apps/{id}/connect",
    operationId: "connectGithubApp",
    description:
      "Finds the App's installation on its account and gives its bots the GH_TOKEN credential. 409 until the owner installs the App.",
    request: { params: id },
    responses: { 200: json(githubAppResponse) },
  }),
  setGithubAppBots: define({
    method: "put",
    path: "/v1/github-apps/{id}/bots",
    operationId: "setGithubAppBots",
    description:
      "Replaces the bots that act through the App. A bot uses at most one App per GitHub account; 409 when a bot already uses another App for this App's account.",
    request: { params: id, body: body(githubBotsInput) },
    responses: { 200: json(githubAppResponse) },
  }),
  deleteGithubApp: define({
    method: "delete",
    path: "/v1/github-apps/{id}",
    operationId: "deleteGithubApp",
    description:
      "Forgets the App, signs the owner out of it, and takes GH_TOKEN from bots left without an installed App. The App stays on GitHub until the owner deletes it there.",
    request: { params: id },
    responses: { 204: empty },
  }),
  signInGithubApp: define({
    method: "post",
    path: "/v1/github-apps/{id}/sign-in",
    operationId: "signInGithubApp",
    description:
      "Starts signing the owner in to GitHub through the App, so its bots act as the owner. The client opens `url`; GitHub sends the owner to the App's callback URL, `{origin}/github-app/authorized`, or `{origin}/ui/github-app/authorized` for Apps created before the web UI moved to `/`, with a code and state. `origin` is no longer used. 409 without a client secret.",
    request: { params: id, body: body(githubAppSignInInput) },
    responses: { 200: json(githubAppSignInResponse) },
  }),
  completeGithubAppSignIn: define({
    method: "post",
    path: "/v1/github-apps/sign-in/complete",
    operationId: "completeGithubAppSignIn",
    description:
      "Exchanges the code GitHub sent the owner back with for the owner's tokens, within ten minutes of starting. 400 for a stale or reused state or a refused sign-in.",
    request: { body: body(githubAppCompleteInput) },
    responses: { 200: json(githubAppResponse) },
  }),
  signOutGithubApp: define({
    method: "delete",
    path: "/v1/github-apps/{id}/user",
    operationId: "signOutGithubApp",
    description:
      "Revokes and forgets the owner's sign-in through the App; its bots act as the App again.",
    request: { params: id },
    responses: { 200: json(githubAppResponse) },
  }),
  setGithubAppClientSecret: define({
    method: "put",
    path: "/v1/github-apps/{id}/client-secret",
    operationId: "setGithubAppClientSecret",
    description:
      "Stores a client secret generated in the App's GitHub settings, for an App created before Crumble kept it.",
    request: { params: id, body: body(secretInput) },
    responses: { 200: json(githubAppResponse) },
  }),
  githubAccounts: define({
    method: "get",
    path: "/v1/github-accounts",
    operationId: "listGithubAccounts",
    description:
      "The account's machine accounts: GitHub users made for bots. A bot acts as its machine account wherever none of its GitHub Apps does.",
    responses: { 200: json(githubAccountsResponse) },
  }),
  addGithubAccount: define({
    method: "post",
    path: "/v1/github-accounts",
    operationId: "addGithubAccount",
    description:
      "Adds the GitHub user a personal access token signs in as. 400 when GitHub refuses the token; 409 when the user is already added.",
    request: { body: body(secretInput) },
    responses: { 200: json(githubAccountResponse) },
  }),
  setGithubAccountToken: define({
    method: "put",
    path: "/v1/github-accounts/{id}/token",
    operationId: "setGithubAccountToken",
    description:
      "Replaces the machine account's token. 400 when GitHub refuses it or it signs in as another user.",
    request: { params: id, body: body(secretInput) },
    responses: { 200: json(githubAccountResponse) },
  }),
  setGithubAccountBots: define({
    method: "put",
    path: "/v1/github-accounts/{id}/bots",
    operationId: "setGithubAccountBots",
    description:
      "Replaces the bots that act as the machine account, giving them GH_TOKEN. A bot acts as at most one; 409 when a bot already acts as another.",
    request: { params: id, body: body(githubBotsInput) },
    responses: { 200: json(githubAccountResponse) },
  }),
  deleteGithubAccount: define({
    method: "delete",
    path: "/v1/github-accounts/{id}",
    operationId: "deleteGithubAccount",
    description:
      "Forgets the machine account and its token, and takes GH_TOKEN from bots left without an installed App. The user stays on GitHub.",
    request: { params: id },
    responses: { 204: empty },
  }),
  eventSources: define({
    method: "get",
    path: "/v1/event-sources",
    operationId: "listEventSources",
    description:
      "The account's event sources, each with the number of automations that use it.",
    responses: { 200: json(eventSourcesResponse) },
  }),
  createEventSource: define({
    method: "post",
    path: "/v1/event-sources",
    operationId: "createEventSource",
    description:
      "Creates a source on the event relay. The response's `address` contains the source's secret and is returned only once. 400 when the relay URL or token is missing, or the relay can't be reached or rejects the token.",
    request: { body: body(eventSourceInput) },
    responses: { 201: json(createdEventSourceResponse) },
  }),
  deleteEventSource: define({
    method: "delete",
    path: "/v1/event-sources/{id}",
    operationId: "deleteEventSource",
    description:
      "Deletes the source on the event relay and in Crumble; its address stops working. 409 while an automation uses it.",
    request: { params: z.object({ id: z.string().min(1).max(200) }) },
    responses: { 204: empty },
  }),
  getWebSearch: define({
    method: "get",
    path: "/v1/web-search",
    operationId: "getWebSearch",
    responses: {
      200: json(
        z.object({
          defaultProvider: z.enum(WEB_SEARCH_PROVIDER_IDS),
          exaKeyConfigured: z.boolean(),
        }),
      ),
    },
  }),
  updateWebSearch: define({
    method: "put",
    path: "/v1/web-search",
    operationId: "updateWebSearch",
    request: {
      body: body(
        z.object({ defaultProvider: z.enum(WEB_SEARCH_PROVIDER_IDS) }),
      ),
    },
    responses: {
      200: json(
        z.object({
          defaultProvider: z.enum(WEB_SEARCH_PROVIDER_IDS),
          exaKeyConfigured: z.boolean(),
        }),
      ),
    },
  }),
  listAgents: define({
    method: "get",
    path: "/v1/agents",
    operationId: "listAgents",
    responses: { 200: json(z.array(agentPreviewResponse)) },
  }),
  createAgent: define({
    method: "post",
    path: "/v1/agents",
    operationId: "createAgent",
    request: { body: body(agentInput) },
    responses: { 201: json(agentResponse) },
  }),
  importAgentFolder: define({
    method: "post",
    path: "/v1/agents/import",
    operationId: "importAgentFolder",
    description:
      "Imports a portable folder as a disabled bot without user-granted tools. Accepts up to 512 files, 512 KiB per file and 8 MiB total UTF-8 content.",
    request: { body: body(agentFolderInput) },
    responses: { 201: json(agentResponse) },
  }),
  downloadAgentFolder: define({
    method: "get",
    path: "/v1/agents/{id}/folder",
    operationId: "downloadAgentFolder",
    request: { params: id },
    responses: {
      200: {
        description: "Portable bot profile folder",
        content: {
          "application/x-tar": {
            schema: z.string().openapi({ format: "binary" }),
          },
        },
      },
    },
  }),
  updateAgentFolder: define({
    method: "put",
    path: "/v1/agents/{id}/folder",
    operationId: "updateAgentFolder",
    description:
      "Replaces the profile and own skills, preserving host configuration and existing skill metadata. Requires revision.txt from the latest download; stale or missing revisions return 409. Omitted own skills are deleted. Accepts up to 512 files, 512 KiB per file and 8 MiB total UTF-8 content.",
    request: { params: id, body: body(agentFolderInput) },
    responses: { 200: json(agentResponse) },
  }),
  getAgent: define({
    method: "get",
    path: "/v1/agents/{id}",
    operationId: "getAgent",
    request: { params: id },
    responses: { 200: json(agentResponse) },
  }),
  updateAgent: define({
    method: "patch",
    path: "/v1/agents/{id}",
    operationId: "updateAgent",
    request: {
      params: id,
      body: body(patchInput(agentInput.extend({ expectedProfileRevision }))),
    },
    responses: { 200: json(z.union([agentResponse, z.null()])) },
  }),
  duplicateAgent: define({
    method: "post",
    path: "/v1/agents/{id}/duplicate",
    operationId: "duplicateAgent",
    request: { params: id },
    responses: { 201: json(z.union([agentResponse, z.null()])) },
  }),
  deleteAgent: define({
    method: "delete",
    path: "/v1/agents/{id}",
    operationId: "deleteAgent",
    request: { params: id },
    responses: { 204: empty },
  }),
  chat: define({
    method: "get",
    path: "/v1/agents/{id}/chat",
    operationId: "getChat",
    request: { params: id, query: snapshotInput },
    responses: { 200: json(chatSnapshotResponse) },
  }),
  history: define({
    method: "get",
    path: "/v1/agents/{id}/chat/history",
    operationId: "getChatHistory",
    request: { params: id, query: historyInput },
    responses: { 200: json(historyResponse) },
  }),
  codingJobs: define({
    method: "get",
    path: "/v1/agents/{id}/coding-jobs",
    operationId: "listCodingJobs",
    request: { params: id },
    responses: { 200: json(codingJobsResponse) },
  }),
  answerCodingJob: define({
    method: "post",
    path: "/v1/agents/{id}/coding-jobs/{name}/answer",
    operationId: "answerCodingJob",
    description:
      "Answers the coding job's open question, which resumes the job. 409 when the job no longer waits on that question.",
    request: {
      params: id.extend({ name: z.string() }),
      body: body(jobAnswerInput),
    },
    responses: { 204: empty },
  }),
  codingJobHistory: define({
    method: "get",
    path: "/v1/agents/{id}/coding-jobs/{name}/history",
    operationId: "getCodingJobHistory",
    request: { params: id.extend({ name: z.string() }), query: historyInput },
    responses: { 200: json(jobHistoryResponse) },
  }),
  desktopJobs: define({
    method: "get",
    path: "/v1/agents/{id}/desktop-jobs",
    operationId: "listDesktopJobs",
    request: { params: id },
    responses: { 200: json(desktopJobsResponse) },
  }),
  desktopControl: define({
    method: "get",
    path: "/v1/agents/{id}/desktop/control",
    operationId: "getDesktopControl",
    request: { params: id },
    responses: { 200: json(desktopControlResponse) },
  }),
  putDesktopControl: define({
    method: "put",
    path: "/v1/agents/{id}/desktop/control",
    operationId: "putDesktopControl",
    description:
      "Take control of the bot desktop (holder owner) or hand it back (holder bot). 409 when the bot has no bot desktop.",
    request: { params: id, body: body(desktopControlInput) },
    responses: { 200: json(desktopControlResponse) },
  }),
  desktopEvents: define({
    method: "get",
    path: "/v1/agents/{id}/desktop/events",
    operationId: "streamDesktopEvents",
    "x-sse-events": {
      control: { $ref: "#/components/schemas/DesktopControl" },
      heartbeat: { $ref: "#/components/schemas/HeartbeatEvent" },
    },
    description:
      "Server-sent events. A control event carries the DesktopControl JSON object in data, once on connect and on every change. Heartbeat events carry {} every 15 seconds. Authenticate with the Authorization header.",
    request: { params: id },
    responses: {
      200: {
        description: "SSE stream, not a JSON array",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  desktopStatus: define({
    method: "get",
    path: "/v1/agents/{id}/desktop/status",
    operationId: "getDesktopStatus",
    request: { params: id },
    responses: { 200: json(desktopStatusResponse) },
  }),
  createDesktopViewer: define({
    method: "post",
    path: "/v1/agents/{id}/desktop/viewer",
    operationId: "createDesktopViewer",
    description:
      "Issue a single-use viewer link for the bot desktop. The page and its WebSocket live outside /v1 and need no Authorization header: the link is the credential. With passive=true the link is watch-only: it neither boots the bot's machine nor keeps it awake, and its connection ends when the machine stops. 409 when the bot has no bot desktop.",
    request: { params: id, query: desktopViewerInput },
    responses: { 201: json(desktopViewerResponse) },
  }),
  desktopJobHistory: define({
    method: "get",
    path: "/v1/agents/{id}/desktop-jobs/{name}/history",
    operationId: "getDesktopJobHistory",
    request: { params: id.extend({ name: z.string() }), query: historyInput },
    responses: { 200: json(jobHistoryResponse) },
  }),
  sendMessage: define({
    method: "post",
    path: "/v1/agents/{id}/messages",
    operationId: "sendMessage",
    request: { params: id, body: body(messageInput) },
    responses: { 202: json(executionResponse) },
  }),
  uploadFile: define({
    method: "post",
    path: "/v1/agents/{id}/files",
    operationId: "uploadFile",
    request: { params: id, headers: fileHeaders, body: rawFileBody },
    responses: { 201: json(uploadFileResponse) },
  }),
  listFiles: define({
    method: "get",
    path: "/v1/agents/{id}/files",
    operationId: "listFiles",
    request: { params: id, query: filePageInput },
    responses: { 200: json(z.array(libraryFileResponse)) },
  }),
  getFile: define({
    method: "get",
    path: "/v1/agents/{id}/files/{fileId}",
    operationId: "getFile",
    request: { params: id.extend({ fileId: z.uuid() }) },
    responses: { 200: fileBytes },
  }),
  deleteFile: define({
    method: "delete",
    path: "/v1/agents/{id}/files/{fileId}",
    operationId: "deleteFile",
    request: { params: id.extend({ fileId: z.uuid() }) },
    responses: { 204: empty },
  }),
  attachment: define({
    method: "get",
    path: "/v1/agents/{id}/attachments/{entryId}/{index}",
    operationId: "getAttachment",
    request: {
      params: id.extend({
        entryId: z.string().openapi({
          description:
            "An owner message's entry, or a successful `desktop_screenshot` tool result's entry.",
        }),
        index: attachmentIndex.openapi({
          param: { name: "index", in: "path", required: true },
          description:
            "The attachment's index in the message's `attachments`, or the image's index in the tool result (0 for a desktop screenshot).",
        }),
      }),
    },
    responses: {
      200: {
        description:
          "Attachment or screenshot bytes; Content-Type identifies the image format",
        content: {
          "image/*": { schema: z.string().openapi({ format: "binary" }) },
        },
        headers: {
          "Cache-Control": {
            schema: { type: "string" },
            description: "private, max-age=31536000, immutable",
          },
        },
      },
    },
  }),
  abort: define({
    method: "post",
    path: "/v1/agents/{id}/abort",
    operationId: "abortChat",
    request: { params: id },
    responses: { 204: empty },
  }),
  compact: define({
    method: "post",
    path: "/v1/agents/{id}/compact",
    operationId: "compactChat",
    request: { params: id },
    responses: { 202: json(compactResponse) },
  }),
  chatEvents: define({
    method: "get",
    path: "/v1/agents/{id}/events",
    operationId: "streamChatEvents",
    "x-sse-events": {
      snapshot: { $ref: "#/components/schemas/ChatSnapshot" },
      heartbeat: { $ref: "#/components/schemas/HeartbeatEvent" },
    },
    description:
      "Server-sent events. Each snapshot event carries a ChatSnapshot JSON object in data. Heartbeat events carry {} every 15 seconds. Authenticate with the Authorization header. Reconnect by fetching the current snapshot; there is no Last-Event-ID replay.",
    request: { params: id, query: chatEventsInput },
    responses: {
      200: {
        description: "SSE stream, not a JSON array",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  events: define({
    method: "get",
    path: "/v1/events",
    operationId: "streamActivityEvents",
    "x-sse-events": {
      activity: { $ref: "#/components/schemas/ActivityEvent" },
      pins: { $ref: "#/components/schemas/PinsEvent" },
      "bot-status": { $ref: "#/components/schemas/BotStatusEvent" },
      heartbeat: { $ref: "#/components/schemas/HeartbeatEvent" },
    },
    description:
      "Server-sent events. Each activity event carries a ReplyEvent or ChatPreviewEvent JSON object in data. Each pins event carries a PinsEvent: the account's pinned conversations after a change, which the session also returns. Each bot-status event carries a BotStatusEvent: what a bot is doing or needs from the owner. Current chat previews and bot statuses replay on connection; finished replies and pins events are not replayed. Heartbeat events carry {} every 15 seconds. Authenticate with the Authorization header. No Last-Event-ID replay.",
    responses: {
      200: {
        description: "SSE stream, not a JSON array",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  }),
  agentCredentials: define({
    method: "get",
    path: "/v1/agents/{id}/credentials",
    operationId: "listAgentCredentials",
    description:
      "The bot's credentials and its requests for credentials the owner has not answered. Values are never returned.",
    request: { params: id },
    responses: { 200: json(credentialsResponse) },
  }),
  listBotRequests: define({
    method: "get",
    path: "/v1/agents/{id}/bot-requests",
    operationId: "listBotRequests",
    description:
      "Lists bot requests, newest first, including their current approval status.",
    request: { params: id },
    responses: { 200: json(z.array(botRequestResponse)) },
  }),
  approveBotRequest: define({
    method: "post",
    path: "/v1/agents/{id}/bot-requests/{requestId}/approve",
    operationId: "approveBotRequest",
    description:
      "Approves a pending bot request, optionally saving an edited proposal and creating the new bot.",
    request: {
      params: id.extend({ requestId: z.string() }),
      body: {
        required: false,
        content: {
          "application/json": {
            schema: botRequestApproval,
          },
        },
      },
    },
    responses: {
      200: json(
        z.object({
          request: botRequestResponse,
          agent: agentResponse,
        }),
      ),
    },
  }),
  declineBotRequest: define({
    method: "post",
    path: "/v1/agents/{id}/bot-requests/{requestId}/decline",
    operationId: "declineBotRequest",
    description: "Declines a pending bot request.",
    request: { params: id.extend({ requestId: z.string() }) },
    responses: { 200: json(botRequestResponse) },
  }),
  listCallRequests: define({
    method: "get",
    path: "/v1/agents/{id}/call-requests",
    operationId: "listCallRequests",
    description:
      "The bot's call requests, newest first: its proposals to phone someone other than the owner, and how each call went.",
    request: { params: id },
    responses: { 200: json(z.array(callRequestResponse)) },
  }),
  approveCallRequest: define({
    method: "post",
    path: "/v1/agents/{id}/call-requests/{requestId}/approve",
    operationId: "approveCallRequest",
    description:
      "Approves a pending call request and dials at once; returns once the voice gateway was asked to call, with the status calling. 409, with the request still pending, when the request is not pending, the number no longer passes the number rules, calls to other people are switched off for the line, no voice gateway that places calls is connected, or the line has a call.",
    request: { params: id.extend({ requestId: z.string() }) },
    responses: { 200: json(callRequestResponse) },
  }),
  declineCallRequest: define({
    method: "post",
    path: "/v1/agents/{id}/call-requests/{requestId}/decline",
    operationId: "declineCallRequest",
    description: "Declines a pending call request; the bot gets a notice.",
    request: { params: id.extend({ requestId: z.string() }) },
    responses: { 200: json(callRequestResponse) },
  }),
  callRequestTranscript: define({
    method: "get",
    path: "/v1/agents/{id}/call-requests/{requestId}/transcript",
    operationId: "getCallRequestTranscript",
    description:
      "The messages of the call's conversation: the callee's words as user messages and the bot's replies. Empty before the call, and when the callee objected to the call.",
    request: {
      params: id.extend({ requestId: z.string() }),
      query: historyInput,
    },
    responses: { 200: json(historyResponse) },
  }),
  saveAgentCredential: define({
    method: "put",
    path: "/v1/agents/{id}/credentials/{name}",
    operationId: "saveAgentCredential",
    description:
      "Creates or updates a credential. Saving one the bot requested answers the request and starts a bot turn with a notice. A new value applies from the next request; the placeholder stays the same.",
    request: { params: credentialParams, body: body(credentialSaveInput) },
    responses: { 200: json(credentialResponse) },
  }),
  deleteAgentCredential: define({
    method: "delete",
    path: "/v1/agents/{id}/credentials/{name}",
    operationId: "deleteAgentCredential",
    description:
      "Deletes a credential and its use records, or declines a request for one, which starts a bot turn with a notice.",
    request: { params: credentialParams },
    responses: { 204: empty },
  }),
  declineAgentCredential: define({
    method: "post",
    path: "/v1/agents/{id}/credentials/{name}/decline",
    operationId: "declineAgentCredential",
    description:
      "Declines a pending credential request without changing a saved credential.",
    request: { params: credentialParams },
    responses: { 204: empty },
  }),
  agentCredentialUses: define({
    method: "get",
    path: "/v1/agents/{id}/credentials/{name}/uses",
    operationId: "listAgentCredentialUses",
    description:
      "Requests sent with the credential's value in the last 90 days, newest first. Page with `before` set to the last use's ID.",
    request: { params: credentialParams, query: credentialUsesInput },
    responses: { 200: json(z.array(credentialUseResponse)) },
  }),
  agentLogins: define({
    method: "get",
    path: "/v1/agents/{id}/logins",
    operationId: "listAgentLogins",
    description:
      "The logins the bot's desktop jobs can fill into web pages, and its requests for logins the owner has not answered. Values are never returned.",
    request: { params: id },
    responses: { 200: json(loginsResponse) },
  }),
  saveAgentLogin: define({
    method: "put",
    path: "/v1/agents/{id}/logins/{name}",
    operationId: "saveAgentLogin",
    description:
      "Creates or updates a login. Saving one the bot requested answers the request and starts a bot turn with a notice. Each field is a value stored in Crumble or a password manager reference; a 1Password `item` fills every field. Every reference is read once to check it, and nothing is saved if one fails.",
    request: { params: credentialParams, body: body(loginSaveInput) },
    responses: { 200: json(loginResponse) },
  }),
  deleteAgentLogin: define({
    method: "delete",
    path: "/v1/agents/{id}/logins/{name}",
    operationId: "deleteAgentLogin",
    description:
      "Deletes a login and its fill records, or declines a request for one, which starts a bot turn with a notice.",
    request: { params: credentialParams },
    responses: { 204: empty },
  }),
  declineAgentLogin: define({
    method: "post",
    path: "/v1/agents/{id}/logins/{name}/decline",
    operationId: "declineAgentLogin",
    description:
      "Declines a pending login request without changing a saved login.",
    request: { params: credentialParams },
    responses: { 204: empty },
  }),
  agentLoginUses: define({
    method: "get",
    path: "/v1/agents/{id}/logins/{name}/uses",
    operationId: "listAgentLoginUses",
    description:
      "Fills of the login's fields in the last 90 days, newest first. Page with `before` set to the last use's ID.",
    request: { params: credentialParams, query: credentialUsesInput },
    responses: { 200: json(z.array(loginUseResponse)) },
  }),
  agentSkills: define({
    method: "get",
    path: "/v1/agents/{id}/skills",
    operationId: "listAgentSkills",
    description: "The bot's own skill packages.",
    request: { params: id },
    responses: { 200: json(z.array(skillPackageResponse)) },
  }),
  updateAgentSkill: define({
    method: "patch",
    path: "/v1/agents/{id}/skills/{skillId}",
    operationId: "updateAgentSkill",
    description: "Pins or unpins a skill so bots cannot change or delete it.",
    request: {
      params: skillParams,
      body: body(skillLifecycleInput),
    },
    responses: {
      200: json(z.union([skillPackageResponse, z.null()])),
    },
  }),
  deleteAgentSkill: define({
    method: "delete",
    path: "/v1/agents/{id}/skills/{skillId}",
    operationId: "deleteAgentSkill",
    request: { params: skillParams },
    responses: { 204: empty },
  }),
  changes: define({
    method: "get",
    path: "/v1/changes",
    operationId: "listChanges",
    description:
      "Skill and memory changes by owners, bots, and reviews, newest first, with the state before and after each. Page with `before` set to the last change's ID.",
    request: { query: changesInput },
    responses: { 200: json(z.array(learnedChangeResponse)) },
  }),
  revertChange: define({
    method: "post",
    path: "/v1/changes/{id}/revert",
    operationId: "revertChange",
    description:
      "Restores the state before the change, whatever happened since, and records the revert as a change of its own.",
    request: { params: id },
    responses: { 201: json(learnedChangeResponse) },
  }),
  skills: define({
    method: "get",
    path: "/v1/skills",
    operationId: "listSkills",
    responses: { 200: json(z.array(listedSkillResponse)) },
  }),
  schedules: define({
    method: "get",
    path: "/v1/schedules",
    operationId: "listSchedules",
    request: { query: z.object({ agentId: z.string().optional() }) },
    responses: { 200: json(z.array(scheduleResponse)) },
  }),
  updateSchedule: define({
    method: "patch",
    path: "/v1/schedules/{id}",
    operationId: "updateSchedule",
    description: "Pauses or resumes an automation.",
    request: {
      params: id,
      body: body(z.object({ enabled: z.boolean() })),
    },
    responses: {
      200: json(z.union([scheduleResponse, z.null()])),
    },
  }),
  deleteSchedule: define({
    method: "delete",
    path: "/v1/schedules/{id}",
    operationId: "deleteSchedule",
    request: { params: id },
    responses: { 204: empty },
  }),
  runSchedule: define({
    method: "post",
    path: "/v1/schedules/{id}/run",
    operationId: "runSchedule",
    request: { params: id },
    responses: { 202: json(scheduleRunResponse) },
  }),
  listScriptRuns: define({
    method: "get",
    path: "/v1/schedules/{id}/runs",
    operationId: "listScriptRuns",
    description:
      "Script task runs from the last 90 days, newest first. Page with `before` set to the last run's ID. An unknown ID returns an empty list.",
    request: { params: id, query: scriptRunsInput },
    responses: { 200: json(z.array(scriptRunResponse)) },
  }),
  executions: define({
    method: "get",
    path: "/v1/executions",
    operationId: "listExecutions",
    request: { query: z.object({ agentId: z.string().optional() }) },
    responses: { 200: json(z.array(executionResponse)) },
  }),
  activity: define({
    method: "get",
    path: "/v1/activity/feed",
    operationId: "getActivityFeed",
    description:
      "Bots' tool calls, tool results, MCP calls, and bot messages, and skill and memory changes, newest first. Page with `cursor` set to the previous page's `nextCursor`. A page may hold fewer than `limit` items while `hasMore` is true.",
    request: { query: activityInput },
    responses: { 200: json(activityFeedResponse) },
  }),
  providers: define({
    method: "get",
    path: "/v1/providers",
    operationId: "listProviders",
    responses: { 200: json(z.array(providerResponse)) },
  }),
  usage: define({
    method: "get",
    path: "/v1/usage",
    operationId: "getUsage",
    description:
      "Tokens and cost of each model and tool across all of the account's bots: their chats, jobs, and other conversations, since each started. Most tokens first. A deleted bot's usage is gone with it.",
    responses: { 200: json(usageResponse) },
  }),
  previewReasoning: define({
    method: "post",
    path: "/v1/reasoning/preview",
    operationId: "previewReasoning",
    request: { body: body(reasoningPreviewInput) },
    responses: { 200: json(reasoningPreviewResponse) },
  }),
  models: define({
    method: "get",
    path: "/v1/models",
    operationId: "listModels",
    request: { query: z.object({ provider: z.string().optional() }) },
    responses: { 200: json(z.array(modelResponse)) },
  }),
  startSomaOAuth: define({
    method: "post",
    path: "/v1/providers/soma/oauth",
    operationId: "startSomaOAuth",
    description:
      "Starts Soma device sign-in. Approve userCode at verificationUri, then poll using id. No device code or bearer token is returned.",
    request: { body: body(z.object({ baseUrl: z.string() })) },
    responses: {
      200: json(
        z.object({
          id: z.string(),
          userCode: z.string(),
          verificationUri: z.string(),
          expiresAt: z.number().openapi({
            description: "Sign-in expiry as milliseconds since the Unix epoch.",
          }),
          interval: z.number().openapi({
            description: "Minimum polling interval in seconds.",
          }),
        }),
      ),
    },
  }),
  pollSomaOAuth: define({
    method: "post",
    path: "/v1/providers/soma/oauth/{id}",
    operationId: "pollSomaOAuth",
    description:
      "Checks Soma device sign-in and stores the approved bearer token encrypted. Returns configured=false while approval is pending. No token is returned.",
    request: { params: id },
    responses: { 200: json(z.object({ configured: z.boolean() })) },
  }),
  cancelSomaOAuth: define({
    method: "delete",
    path: "/v1/providers/soma/oauth/{id}",
    operationId: "cancelSomaOAuth",
    description: "Cancels a pending Soma device sign-in.",
    request: { params: id },
    responses: { 204: empty },
  }),
  putProvider: define({
    method: "put",
    path: "/v1/providers/{provider}",
    operationId: "putProviderKey",
    description:
      "Saves the provider's API key, or a password manager reference to read it from, plus an optional server URL for providers that require one. A reference is read once to check it; 400 when it can't be read, keeping the previous credential.",
    request: {
      params: z.object({ provider: z.string() }),
      body: body(providerKeyInput),
    },
    responses: { 200: json(providerConfiguredResponse) },
  }),
  deleteProvider: define({
    method: "delete",
    path: "/v1/providers/{provider}",
    operationId: "deleteProviderKey",
    description: "Remove the provider's saved credential.",
    request: { params: z.object({ provider: z.string() }) },
    responses: { 204: empty },
  }),
  passwordManagers: define({
    method: "get",
    path: "/v1/password-managers",
    operationId: "listPasswordManagers",
    description:
      "Every password manager this server supports, whether it is connected, and which secrets read from it.",
    responses: { 200: json(passwordManagersResponse) },
  }),
  connectPasswordManager: define({
    method: "put",
    path: "/v1/password-managers/{id}",
    operationId: "connectPasswordManager",
    description:
      "Signs in with the token to check it, then connects the password manager or replaces its token. A new token drops the values read with the old one. 400 when the password manager rejects the token; 503 when it can't be reached.",
    request: {
      params: passwordManagerParams,
      body: body(passwordManagerTokenInput),
    },
    responses: { 200: json(passwordManagerResponse) },
  }),
  disconnectPasswordManager: define({
    method: "delete",
    path: "/v1/password-managers/{id}",
    operationId: "disconnectPasswordManager",
    description:
      "Disconnects the password manager and drops its token. 409 while any secret still reads from it; `usedBy` in the list names them.",
    request: { params: passwordManagerParams },
    responses: { 204: empty },
  }),
  pluginSettings: define({
    method: "get",
    path: "/v1/plugin-settings",
    operationId: "listPluginSettings",
    description:
      "Each plugin that has settings, and whether each setting has a value. Values are never returned.",
    responses: { 200: json(pluginSettingsResponse) },
  }),
  setPluginSetting: define({
    method: "put",
    path: "/v1/plugin-settings/{pluginId}/{key}",
    operationId: "setPluginSetting",
    description:
      "Sets a plugin setting to a `value` stored in Crumble, or to a `reference` read from a connected password manager, replacing the one before; send exactly one. A reference is checked by reading it once; 400 when it can't be read. 404 for a plugin or key the server doesn't have.",
    request: { params: pluginSettingParams, body: body(secretInput) },
    responses: { 200: json(pluginSettingResponse) },
  }),
  deletePluginSetting: define({
    method: "delete",
    path: "/v1/plugin-settings/{pluginId}/{key}",
    operationId: "deletePluginSetting",
    description:
      "Removes a plugin setting's value. 404 for a plugin or key the server doesn't have.",
    request: { params: pluginSettingParams },
    responses: { 200: json(pluginSettingResponse) },
  }),
  mcpServers: define({
    method: "get",
    path: "/v1/mcp-servers",
    operationId: "listMcpServers",
    responses: { 200: json(z.array(describedMcpServerResponse)) },
  }),
  oauth: define({
    method: "post",
    path: "/v1/mcp-servers/{id}/oauth",
    operationId: "startMcpOAuth",
    request: { params: id, body: body(oauthInput) },
    responses: { 200: json(oauthStartResponse) },
  }),
  oauthCallback: define({
    method: "post",
    path: "/v1/mcp-servers/{id}/oauth/callback",
    operationId: "finishMcpOAuth",
    request: { params: id, body: body(oauthCallbackInput) },
    responses: { 200: json(describedMcpServerResponse) },
  }),
  deleteOauth: define({
    method: "delete",
    path: "/v1/mcp-servers/{id}/oauth",
    operationId: "signOutMcpOAuth",
    request: { params: id },
    responses: { 200: json(describedMcpServerResponse) },
  }),
  createMcpServer: define({
    method: "post",
    path: "/v1/mcp-servers",
    operationId: "createMcpServer",
    request: { body: body(mcpCreateInput) },
    responses: { 201: json(mcpServerResponse) },
  }),
  updateMcpServer: define({
    method: "patch",
    path: "/v1/mcp-servers/{id}",
    operationId: "updateMcpServer",
    request: { params: id, body: body(patchInput(mcpInput)) },
    responses: { 200: json(z.union([mcpServerResponse, z.null()])) },
  }),
  deleteMcpServer: define({
    method: "delete",
    path: "/v1/mcp-servers/{id}",
    operationId: "deleteMcpServer",
    request: { params: id },
    responses: { 204: empty },
  }),
};

export function contractApp() {
  const app = new OpenAPIHono();
  app.openAPIRegistry.registerComponent("securitySchemes", "BearerAuth", {
    type: "http",
    scheme: "bearer",
    description:
      "Better Auth session token from /api/auth/sign-in/email. The legacy server token is not accepted.",
  });
  app.openAPIRegistry.registerComponent(
    "securitySchemes",
    "VoiceGatewayToken",
    {
      type: "http",
      scheme: "bearer",
      description:
        "The voice gateway token the owner issues in settings. It reaches only /v1/voice/ routes, which accept nothing else.",
    },
  );
  app.openAPIRegistry.registerComponent("securitySchemes", "RescueToken", {
    type: "http",
    scheme: "bearer",
    description:
      "Scoped rescue connection or task upload token for /v1/rescue/ routes, which accept nothing else.",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "SessionCookie", {
    type: "apiKey",
    in: "cookie",
    name: "better-auth.session_token",
    description:
      "Better Auth session cookie. HTTPS deployments use the __Secure- prefix. Cookie-authenticated writes require the configured Origin.",
  });

  for (const { component, schema } of eventSchemas) {
    if (component) {
      app.openAPIRegistry.register(component, schema);
    }
  }

  return app;
}

export function openAPIDocument() {
  const app = contractApp();

  for (const route of Object.values(routes)) {
    app.openAPIRegistry.registerPath(route);
  }

  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: {
      title: "Crumble API",
      version: "6.0.0",
      description:
        "Shared HTTP contract for Crumble clients. Provider availability and cross-field business rules are validated at runtime.",
    },
  });
}
