import { z } from "zod";
import { mascotDefinition, materialIds, validateAvatar } from "./mascot";

export const avatarDefinitionSchema = z.object({
  definition: mascotDefinition.superRefine((definition, ctx) => {
    const result = validateAvatar(definition);

    if (!result.ok) {
      for (const message of result.errors) {
        ctx.addIssue({ code: "custom", message });
      }
    }
  }),
  color: z
    .string()
    .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Use #rgb or #rrggbb"),
  eyeColor: z
    .string()
    .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Use #rgb or #rrggbb"),
  material: z.enum(materialIds).optional(),
});
