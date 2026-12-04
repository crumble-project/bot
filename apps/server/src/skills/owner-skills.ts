import { Context, Effect, Layer } from "effect";
import type { z } from "zod";
import type { listedSkillResponse } from "../contract/api-responses";
import type { Skill, skillLifecycleInput } from "../contract/skills";
import { NotFound } from "../shared/errors";
import { DefaultSkills } from "./default-skills";
import { SkillRepository } from "./skill-repository";

export class OwnerSkills extends Context.Service<
  OwnerSkills,
  {
    readonly catalog: Effect.Effect<Array<z.infer<typeof listedSkillResponse>>>;
    readonly own: (
      agentId: string,
      skillId: string,
    ) => Effect.Effect<Skill, NotFound>;
    readonly updateOwn: (
      skillId: string,
      lifecycle: z.output<typeof skillLifecycleInput>,
    ) => Effect.Effect<Skill | null>;
  }
>()("crumble/skills/OwnerSkills") {
  static readonly layer = Layer.effect(
    OwnerSkills,
    Effect.gen(function* () {
      const skills = yield* SkillRepository;
      const defaults = yield* DefaultSkills;

      const catalog = Effect.gen(function* () {
        return (yield* defaults.list).map(
          ({ id, name, description, instructions, documents, path }) => ({
            id,
            name,
            description,
            instructions,
            documents,
            path,
            source: "bundled" as const,
          }),
        );
      });

      const own = Effect.fn("OwnerSkills.own")(function* (
        agentId: string,
        skillId: string,
      ) {
        const skill = yield* skills.get(skillId);

        if (!skill || skill.agentId !== agentId) {
          return yield* new NotFound({ message: "Skill not found" });
        }

        return skill;
      });

      const updateOwn = (
        skillId: string,
        lifecycle: z.output<typeof skillLifecycleInput>,
      ) =>
        skills.update(skillId, {
          ...(lifecycle.pinned !== undefined && { pinned: lifecycle.pinned }),
        });

      return OwnerSkills.of({
        catalog,
        own,
        updateOwn,
      });
    }),
  );
}
