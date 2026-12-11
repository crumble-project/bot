import { z } from "zod";
import { secretStatusResponse } from "./api-responses";
import { secretInput } from "./secrets";
import { CONNECTION_STATUSES } from "../shared/domain";

export const relayUrlInput = z
  .object({
    url: z
      .url({ protocol: /^https?$/ })
      .max(2000)
      .nullable(),
  })
  .strict();

export const MAX_EVENT_SOURCE_NAME_CHARS = 200;

export const signatureScheme = z.enum([
  "github",
  "stripe",
  "standard-webhooks",
]);
export type SignatureScheme = z.infer<typeof signatureScheme>;

export const eventSourceInput = z
  .object({
    name: z.string().trim().min(1).max(MAX_EVENT_SOURCE_NAME_CHARS),
    signatureScheme: signatureScheme.nullable().optional(),
    signingSecret: secretInput.optional(),
  })
  .strict();

export const relayStatusResponse = z.object({
  url: z.string().nullable(),
  tokenConfigured: z.boolean(),
  status: z.enum(CONNECTION_STATUSES),
  error: z.string().nullable(),
});

export const eventSourceResponse = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  signatureScheme: signatureScheme.nullable(),
  rejectedCount: z.number().int().nonnegative(),
  signingSecret: secretStatusResponse,
  usedBy: z.number().int().nonnegative(),
});

export const eventSourcesResponse = z.object({
  sources: z.array(eventSourceResponse),
});

export const createdEventSourceResponse = eventSourceResponse.extend({
  address: z.string(),
});

export type RelayStatusResponse = z.infer<typeof relayStatusResponse>;

export type EventSourceResponse = z.infer<typeof eventSourceResponse>;
