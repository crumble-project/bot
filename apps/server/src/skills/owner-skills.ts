import { Context, Effect, Layer } from "effect";
import type { z } from "zod";
import { AgentRepository } from "../bot-store/agent-repository";
import type { listedSkillResponse } from "../contract/api-responses";
import type { Skill, skillLifecycleInput } from "../contract/skills";
import { NotFound, ReadOnly } from "../shared/errors";
import type { AppError } from "../shared/errors";
import { atomic, ProductDatabase } from "../shared/product-database";
import { DefaultSkills } from "./default-skills";
import { SkillRepository } from "./skill-repository";

const readOnly = () =>
  new ReadOnly({ message: "Bundled skills are read-only" });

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
    readonly removeShared: (skillId: string) => Effect.Effect<void, AppError>;
  }
>()("crumble/skills/OwnerSkills") {
  static readonly layer = Layer.effect(
    OwnerSkills,
    Effect.gen(function* () {
      const skills = yield* SkillRepository;
      const agents = yield* AgentRepository;
      const defaults = yield* DefaultSkills;
      const transaction = atomic(yield* ProductDatabase);

      const isDefault = (skillId: string) =>
        defaults.list.pipe(
          Effect.map((list) => list.some((skill) => skill.id === skillId)),
        );

      const catalog = Effect.gen(function* () {
        return [
          ...(yield* defaults.list).map(
            ({ id, name, description, instructions, documents, path }) => ({
              id,
              name,
              description,
              instructions,
              documents,
              path,
              source: "bundled" as const,
            }),
          ),
          ...(yield* skills.list(null)).map((skill) => ({
            ...skill,
            source: "shared" as const,
          })),
        ];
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
          ...(lifecycle.state && { state: lifecycle.state }),
          ...(lifecycle.pinned !== undefined && { pinned: lifecycle.pinned }),
        });

      const removeShared = Effect.fn("OwnerSkills.removeShared")(function* (
        skillId: string,
      ) {
        if (yield* isDefault(skillId)) {
          return yield* readOnly();
        }

        yield* transaction(
          Effect.gen(function* () {
            const skill = yield* skills.get(skillId);

            if (skill?.agentId || !(yield* skills.delete(skillId))) {
              return yield* new NotFound({ message: "Skill not found" });
            }

            for (const agent of yield* agents.list) {
              const sharedSkills = agent.sharedSkills ?? [];

              if (sharedSkills.includes(skillId)) {
                yield* agents.update(agent.id, {
                  sharedSkills: sharedSkills.filter((id) => id !== skillId),
                });
              }
            }
          }),
        );
      });

      return OwnerSkills.of({
        catalog,
        own,
        updateOwn,
        removeShared,
      });
    }),
  );
}
