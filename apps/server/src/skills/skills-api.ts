import type { Env } from "hono";
import { routes } from "../contract/api-contract";
import type { Register } from "../contract/route";
import type { BotLookup } from "../bot-ports/bot-lookup";
import { OwnerSkills } from "./owner-skills";
import { SkillRepository } from "./skill-repository";

type SkillRoutesOptions = {
  register: Register<Env, OwnerSkills | SkillRepository>;
  service: BotLookup;
};

export const registerBotSkillRoutes = ({
  register,
  service,
}: SkillRoutesOptions) => {
  register(routes.agentSkills, function* (c) {
    const skills = yield* SkillRepository;

    return c.json(yield* skills.list(service.agent(c.req.param("id")).id), 200);
  });
  register(routes.updateAgentSkill, function* (c) {
    const agentId = service.agent(c.req.param("id")).id;
    const ownerSkills = yield* OwnerSkills;
    const old = yield* ownerSkills.own(agentId, c.req.param("skillId"));

    return c.json(
      yield* ownerSkills.updateOwn(old.id, c.req.valid("json")),
      200,
    );
  });
  register(routes.deleteAgentSkill, function* (c) {
    const agentId = service.agent(c.req.param("id")).id;
    const ownerSkills = yield* OwnerSkills;
    const skills = yield* SkillRepository;
    const skill = yield* ownerSkills.own(agentId, c.req.param("skillId"));

    yield* skills.delete(skill.id);

    return c.body(null, 204);
  });
};

export function registerSkillRoutes({ register }: SkillRoutesOptions) {
  register(routes.skills, function* (c) {
    const ownerSkills = yield* OwnerSkills;

    return c.json(yield* ownerSkills.catalog, 200);
  });
  register(routes.deleteSkill, function* (c) {
    const ownerSkills = yield* OwnerSkills;

    yield* ownerSkills.removeShared(c.req.param("id"));

    return c.body(null, 204);
  });
}
