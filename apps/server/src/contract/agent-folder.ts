import { z } from "zod";

export const MAX_AGENT_FOLDER_JSON_BYTES = 6 * 8 * 1024 * 1024 + 1024 * 1024;

export const agentFolderInput = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(256),
            content: z.string().max(512 * 1024),
          })
          .strict(),
      )
      .min(1)
      .max(512),
  })
  .strict();
