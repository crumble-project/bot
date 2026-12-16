import { z } from "zod";
import { avatarDefinitionSchema } from "../shared/avatar-definition";
import {
  MAX_BOT_DESCRIPTION_CHARS,
  MAX_BOT_MCP_SERVERS,
  MAX_BOT_NAME_CHARS,
  MAX_BOT_TOOLS,
  MAX_INSTRUCTIONS_CHARS,
  MAX_MEMORY_CHARS,
  MAX_MODEL_ID_CHARS,
  MAX_PROVIDER_ID_CHARS,
  MAX_TOOL_ID_CHARS,
} from "../shared/limits";
import { WEB_SEARCH_PROVIDER_IDS } from "../shared/vendors";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const providerId = z
  .string()
  .trim()
  .min(1)
  .max(MAX_PROVIDER_ID_CHARS)
  .regex(/^[a-z0-9-]+$/);

const modelId = z.string().trim().min(1).max(MAX_MODEL_ID_CHARS);

export const UNAPPLIED_INFERENCE_SETTING =
  "Deprecated. Accepted and stored for compatibility, but bot chat runs on Axon and doesn't apply it.";

export const DEFAULT_BOT_INSTRUCTIONS =
  "You are a thoughtful, capable personal assistant.";

export const agentInput = z.object({
  name: z.string().trim().min(1).max(MAX_BOT_NAME_CHARS),
  avatar: avatarDefinitionSchema.optional(),
  description: z.string().max(MAX_BOT_DESCRIPTION_CHARS).default(""),
  instructions: z
    .string()
    .max(MAX_INSTRUCTIONS_CHARS)
    .default(DEFAULT_BOT_INSTRUCTIONS),
  memory: z.string().max(MAX_MEMORY_CHARS).optional(),
  provider: providerId.default("soma"),
  model: modelId.default("default"),
  webSearchProvider: z.enum(WEB_SEARCH_PROVIDER_IDS).nullable().optional(),
  tools: z
    .array(z.string().min(1).max(MAX_TOOL_ID_CHARS))
    .max(MAX_BOT_TOOLS)
    .default([])
    .describe(
      "Legacy field accepted for compatibility; does not control tool availability.",
    ),
  mcpServers: z.array(z.uuid()).max(MAX_BOT_MCP_SERVERS).default([]),
  delegates: z.array(z.uuid()).max(30).default([]),
  inference: z
    .object({
      thinkingLevel: z.enum(THINKING_LEVELS).default("off"),
      temperature: z.number().min(0).max(2).optional().meta({
        deprecated: true,
        description: UNAPPLIED_INFERENCE_SETTING,
      }),
      maxOutputTokens: z
        .number()
        .int()
        .min(1)
        .max(1_000_000)
        .optional()
        .meta({ deprecated: true, description: UNAPPLIED_INFERENCE_SETTING }),
    })
    .optional(),
});

export const expectedProfileRevision = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional();

export type AgentInput = z.infer<typeof agentInput>;

export type Agent = Omit<AgentInput, "avatar" | "memory"> & {
  avatar: z.infer<typeof avatarDefinitionSchema>;
  profileRevision?: string | undefined;
  memory: string;
  id: string;
  createdAt: string;
  updatedAt: string;
};
