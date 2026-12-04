import { z } from "zod";
import type {
  CHANGE_ACTIONS,
  CHANGE_TARGETS,
  ChangeActor,
  ChangeSource,
} from "../shared/domain";
import {
  MAX_INSTRUCTIONS_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_DOCUMENTS,
  MAX_SKILL_DOCUMENT_CHARS,
  MAX_SKILL_NAME_CHARS,
} from "../shared/limits";

export const skillDocumentInput = z.object({
  path: z
    .string()
    .regex(
      /^references\/[a-z0-9][a-z0-9._-]{0,99}\.md$/,
      "Document paths look like references/topic.md",
    ),
  content: z.string().min(1).max(MAX_SKILL_DOCUMENT_CHARS),
});

export const skillInput = z.object({
  name: z.string().trim().min(1).max(MAX_SKILL_NAME_CHARS),
  description: z.string().trim().max(MAX_SKILL_DESCRIPTION_CHARS).default(""),
  instructions: z.string().max(MAX_INSTRUCTIONS_CHARS),
  documents: z
    .array(skillDocumentInput)
    .max(MAX_SKILL_DOCUMENTS)
    .default([])
    .refine(
      (documents) =>
        new Set(documents.map((document) => document.path)).size ===
        documents.length,
      "Document paths must be unique",
    ),
});

export type SkillInput = z.infer<typeof skillInput>;

export const skillLifecycleInput = z.object({
  pinned: z.boolean().optional(),
});

export type Skill = SkillInput & {
  id: string;
  agentId: string | null;
  createdBy: "owner" | "bot";
  sourceExecutionId: string | null;
  useCount: number;
  lastUsedAt: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
};

export type LearnedChange = {
  id: string;
  agentId: string | null;
  actor: ChangeActor;
  target: (typeof CHANGE_TARGETS)[number];
  targetId: string;
  action: (typeof CHANGE_ACTIONS)[number];
  before: Skill | null;
  after: Skill | null;
  source: ChangeSource | null;
  revertsId: string | null;
  createdAt: string;
};
