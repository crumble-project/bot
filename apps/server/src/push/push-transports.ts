import type { ReplyEvent } from "../contract/reply-event";
import { PUSH_TTL_SECONDS } from "../shared/push-devices";
import { existsSync, readFileSync } from "node:fs";
import { createHash, createPrivateKey } from "node:crypto";
import { ApnsClient, Host, Notification, Priority, PushType } from "apns2";
import { JWT } from "google-auth-library";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import { notificationPreview, notificationTitle } from "./push-model";
import type {
  PushDevice,
  PushDeviceInput,
  PushTransportName,
} from "./push-model";

export class PermanentRejection extends Schema.TaggedError<PermanentRejection>()(
  "PermanentRejection",
  { message: Schema.String },
) {}

export class TerminalResponse extends Schema.TaggedError<TerminalResponse>()(
  "TerminalResponse",
  { message: Schema.String },
) {}

export class TemporaryFailure extends Schema.TaggedError<TemporaryFailure>()(
  "TemporaryFailure",
  { message: Schema.String },
) {}

export type SendFailure =
  | PermanentRejection
  | TerminalResponse
  | TemporaryFailure;

export type PushTransport = {
  readonly send: (
    device: PushDevice,
    event: ReplyEvent,
  ) => Effect.Effect<"delivered" | "expired", SendFailure>;
  readonly canSend: (device: PushDeviceInput) => boolean;
};

export class PushConfigError extends Schema.TaggedError<PushConfigError>()(
  "PushConfigError",
  { message: Schema.String },
) {}

export class PushTransports extends Context.Service<
  PushTransports,
  Record<PushTransportName, PushTransport | undefined>
>()("crumble/push/PushTransports") {
  static readonly layer = Layer.effect(
    PushTransports,
    Effect.suspend(() => loadPushTransports(process.env)),
  );
}

const ServiceAccount = Schema.Struct({
  project_id: Schema.NonEmptyString,
  client_email: Schema.NonEmptyString,
  private_key: Schema.NonEmptyString,
});

type ServiceAccount = typeof ServiceAccount.Type;

export type ApnsSettings = {
  teamId: string;
  keyId: string;
  keyPath: string;
  topics: Set<string>;
};

const configError = (message: string) =>
  new PushConfigError({ message: `Push configuration: ${message}` });

const temporaryFailure = (cause: unknown) =>
  new TemporaryFailure({ message: String(cause) });

export const deliveryOutcome = (status: number): "delivered" | "expired" =>
  status >= 200 && status < 300 ? "delivered" : "expired";

const apnsTopics = (allowedTopics: string) =>
  new Set(
    allowedTopics
      .split(",")
      .map((topic) => topic.trim())
      .filter(Boolean),
  );

export const loadApnsSettings = Effect.fnUntraced(function* (
  env: Record<string, string | undefined>,
): Effect.fn.Return<ApnsSettings | undefined, PushConfigError> {
  const teamId = env["CRUMBLE_APNS_TEAM_ID"];
  const keyId = env["CRUMBLE_APNS_KEY_ID"];
  const keyPath = env["CRUMBLE_APNS_PRIVATE_KEY_PATH"];
  const allowedTopics = env["CRUMBLE_APNS_ALLOWED_TOPICS"];

  if (![teamId, keyId, keyPath, allowedTopics].some(Boolean)) {
    return undefined;
  }

  if (!(teamId && keyId && keyPath && allowedTopics)) {
    return yield* configError(
      "APNs requires TEAM_ID, KEY_ID, PRIVATE_KEY_PATH, and ALLOWED_TOPICS",
    );
  }

  const topics = apnsTopics(allowedTopics);

  if (!topics.size) {
    return yield* configError(
      "APNs ALLOWED_TOPICS must contain at least one topic",
    );
  }

  if (!existsSync(keyPath)) {
    return yield* configError("APNs private key file does not exist");
  }

  yield* Effect.try({
    try: () => createPrivateKey(readFileSync(keyPath)),
    catch: () => configError("APNs private key file is invalid"),
  });

  return { teamId, keyId, keyPath, topics };
});

export const loadFcmSettings = Effect.fnUntraced(function* (
  env: Record<string, string | undefined>,
): Effect.fn.Return<ServiceAccount | undefined, PushConfigError> {
  const path = env["CRUMBLE_FCM_SERVICE_ACCOUNT_PATH"];

  if (!path) {
    return undefined;
  }

  if (!existsSync(path)) {
    return yield* configError("FCM service account file does not exist");
  }

  const account = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(ServiceAccount),
  )(readFileSync(path, "utf8")).pipe(
    Effect.mapError(() => configError("FCM service account is incomplete")),
  );

  yield* Effect.try({
    try: () => createPrivateKey(account.private_key),
    catch: () => configError("FCM service account private key is invalid"),
  });

  return account;
});

export const loadPushTransports = Effect.fnUntraced(function* (
  env: Record<string, string | undefined>,
) {
  const apns = yield* loadApnsSettings(env);
  const fcm = yield* loadFcmSettings(env);

  return {
    apns: apns ? apnsTransport(apns) : undefined,
    fcm: fcm ? fcmTransport(fcm) : undefined,
  };
});

export const apnsHost = (environment: PushDevice["environment"]) =>
  environment === "development" ? Host.development : Host.production;

const replyFields = (event: ReplyEvent) => ({
  type: event.type,
  eventId: event.eventId,
  serverId: event.serverId,
  agentId: event.agentId,
  agentName: event.agentName,
  entryId: event.entryId,
  origin: event.origin,
  preview: event.preview,
  createdAt: event.createdAt,
  ...(event.jobName && { jobName: event.jobName }),
  ...(event.waitingFor && { waitingFor: event.waitingFor }),
});

export function apnsPayload(event: ReplyEvent) {
  return {
    aps: {
      alert: {
        title: notificationTitle(event),
        body: notificationPreview(event.preview),
      },
      sound: "default",
    },
    ...replyFields(event),
  };
}

export function apnsNotification(
  topic: string,
  device: PushDevice,
  event: ReplyEvent,
  seconds: number,
) {
  const payload = apnsPayload(event);

  return new Notification(device.token, {
    type: PushType.alert,
    priority: Priority.immediate,
    expiration: seconds + PUSH_TTL_SECONDS,
    collapseId: createHash("sha256")
      .update(`${event.serverId}:${event.agentId}`)
      .digest("hex")
      .slice(0, 64),
    topic,
    aps: payload.aps,
    data: replyFields(event),
  });
}

const apnsRejectedTokens = new Set([
  "BadDeviceToken",
  "Unregistered",
  "DeviceTokenNotForTopic",
]);

export function classifyApnsResponse(
  status: number,
  reason: string | undefined,
): SendFailure | undefined {
  if (
    status === 410 ||
    (reason !== undefined && apnsRejectedTokens.has(reason))
  ) {
    return new PermanentRejection({ message: "APNs rejected token" });
  }

  if (status >= 500 || status === 429) {
    return new TemporaryFailure({
      message: `APNs temporary failure ${status}`,
    });
  }

  if (status >= 400 && status !== 401 && status !== 403) {
    return new TerminalResponse({
      message: `APNs terminal response ${status}`,
    });
  }

  return undefined;
}

function apnsTransport(settings: ApnsSettings): PushTransport {
  const { topics } = settings;
  const signingKey = readFileSync(settings.keyPath);
  const clients = new Map<PushDevice["environment"], ApnsClient>();

  const clientFor = (environment: PushDevice["environment"]) => {
    let client = clients.get(environment);

    if (!client) {
      client = new ApnsClient({
        team: settings.teamId,
        keyId: settings.keyId,
        signingKey,
        host: apnsHost(environment),
        requestTimeout: 15_000,
        keepAlive: true,
      });
      clients.set(environment, client);
    }

    return client;
  };

  return {
    canSend: (device) => !!device.bundleId && topics.has(device.bundleId),
    send: Effect.fn("APNs.send")(function* (device, event) {
      const bundleId = device.bundleId;

      if (!bundleId) {
        return yield* new TerminalResponse({
          message: "The device has no bundle ID",
        });
      }

      const seconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const notification = apnsNotification(bundleId, device, event, seconds);

      const outcome = yield* Effect.tryPromise({
        try: async () => {
          await clientFor(device.environment).send(notification);

          return { status: 200, reason: undefined as string | undefined };
        },
        catch: (error: unknown) => {
          if (
            error &&
            typeof error === "object" &&
            "statusCode" in error &&
            typeof error.statusCode === "number"
          ) {
            const reason =
              "reason" in error && typeof error.reason === "string"
                ? error.reason
                : undefined;

            return (
              classifyApnsResponse(error.statusCode, reason) ??
              (error.statusCode === 401 || error.statusCode === 403
                ? ("expired" as const)
                : temporaryFailure(error))
            );
          }

          return temporaryFailure(error);
        },
      }).pipe(
        Effect.catch((error) =>
          error === "expired"
            ? Effect.succeed({ status: 401, reason: undefined })
            : Effect.fail(error),
        ),
      );

      return deliveryOutcome(outcome.status);
    }),
  };
}

const FcmError = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Struct({
      details: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ errorCode: Schema.optionalKey(Schema.String) }),
        ),
      ),
    }),
  ),
});

export function fcmData(event: ReplyEvent): Record<string, string> {
  return Object.fromEntries(
    Object.entries(replyFields(event)).map(([key, value]) => [
      key,
      value ?? "",
    ]),
  );
}

export function fcmMessage(device: PushDevice, event: ReplyEvent) {
  return {
    message: {
      token: device.token,
      data: fcmData(event),
      android: { priority: "HIGH", ttl: `${PUSH_TTL_SECONDS}s` },
    },
  };
}

const fcmRejectedTokens = new Set(["UNREGISTERED", "SENDER_ID_MISMATCH"]);

export function classifyFcmResponse(
  status: number,
  errorCode: string | undefined,
): SendFailure | undefined {
  if (errorCode !== undefined && fcmRejectedTokens.has(errorCode)) {
    return new PermanentRejection({ message: "FCM rejected token" });
  }

  if (status === 429 || status >= 500) {
    return new TemporaryFailure({ message: `FCM temporary failure ${status}` });
  }

  if (status >= 400 && status !== 401 && status !== 403) {
    return new TerminalResponse({ message: `FCM terminal response ${status}` });
  }

  return undefined;
}

export const fcmErrorCode = (
  response: Response,
): Effect.Effect<string | undefined> =>
  response.ok
    ? Effect.undefined
    : Effect.tryPromise(() => response.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(FcmError)),
        Effect.map(
          (body) =>
            body.error?.details?.find((detail) => detail.errorCode)?.errorCode,
        ),
        Effect.orElseSucceed(() => undefined),
      );

function fcmTransport(account: ServiceAccount): PushTransport {
  const auth = new JWT({
    email: account.client_email,
    key: account.private_key,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });

  return {
    canSend: () => true,
    send: Effect.fn("FCM.send")(function* (device, event) {
      const { token } = yield* Effect.tryPromise({
        try: () => auth.getAccessToken(),
        catch: temporaryFailure,
      });

      if (!token) {
        return yield* new TemporaryFailure({
          message: "FCM OAuth returned no access token",
        });
      }

      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(
            `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(fcmMessage(device, event)),
              signal: AbortSignal.timeout(15_000),
            },
          ),
        catch: temporaryFailure,
      });

      const errorCode = yield* fcmErrorCode(response);
      const failure = classifyFcmResponse(response.status, errorCode);

      if (failure) {
        return yield* failure;
      }

      return deliveryOutcome(response.status);
    }),
  };
}
