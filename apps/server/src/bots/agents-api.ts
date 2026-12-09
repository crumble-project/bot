import { Conflict } from "../shared/errors";
import { Effect } from "effect";
import type { Env } from "hono";
import { routes } from "../contract/api-contract";
import type { Register } from "../contract/route";
import { agentInput, expectedProfileRevision } from "../contract/agents";
import type { McpServerRepository } from "../integrations/mcp-server-repository";
import type { McpServers } from "../integrations/mcp-servers";
import { SkillRepository } from "../skills/skill-repository";
import { encodeFolder } from "../bot-store/portable-folder";
import { importAgentFolder, updateAgentFolder } from "./agent-folder";
import { AgentRepository } from "../bot-store/agent-repository";
import { checkBotChoices } from "./bot-choices";
import { duplicateAgent } from "./agent-duplicate";
import type { BotsAccess } from "./bots";
import { usesDesktop } from "../contract/tools";
import type { Workspaces } from "../workspaces/workspace";

type AgentRoutesOptions = {
  register: Register<
    Env,
    AgentRepository | McpServerRepository | McpServers | SkillRepository
  >;
  service: BotsAccess;
  provider: { parse(value: string): string };
  workspaces: Workspaces | undefined;
};

function patchedFields<T extends object>(
  input: T,
  keys: Array<string>,
): Partial<T> {
  const fields: Partial<T> = {};
  for (const key in input) {
    if (keys.includes(key)) {
      fields[key] = input[key];
    }
  }
  return fields;
}

const registerAgentDefinitionRoutes = (options: AgentRoutesOptions) => {
  const { register, service, provider } = options;

  register.plain(routes.listAgents, async (c) =>
    c.json(
      (await service.agentPreviews()).map(({ agent, lastMessage, status }) => {
        return lastMessage
          ? { ...agent, lastMessage, status }
          : { ...agent, status };
      }),
      200,
    ),
  );
  register(routes.importAgentFolder, function* (c) {
    return c.json(yield* importAgentFolder(c.req.valid("json").files), 201);
  });
  register(routes.downloadAgentFolder, function* (c) {
    const agent = service.agent(c.req.param("id"));
    const skills = yield* SkillRepository;
    const files = encodeFolder(agent, yield* skills.list(agent.id));
    const archive = new Bun.Archive(
      Object.fromEntries(files.map(({ path, content }) => [path, content])),
    );
    const bytes = yield* Effect.promise(() => archive.bytes());
    return c.body(bytes, 200, {
      "Content-Type": "application/x-tar",
      "Content-Disposition": 'attachment; filename="bot-profile.tar"',
      "X-Content-Type-Options": "nosniff",
    });
  });
  register(routes.updateAgentFolder, function* (c) {
    service.agent(c.req.param("id"));
    return c.json(
      yield* updateAgentFolder(c.req.param("id"), c.req.valid("json").files),
      200,
    );
  });
  register(routes.createAgent, function* (c) {
    const input = c.req.valid("json");

    yield* checkBotChoices(provider, input, null);
    const agents = yield* AgentRepository;

    return c.json(yield* agents.create(input), 201);
  });
  register.plain(routes.getAgent, (c) =>
    c.json(service.agent(c.req.param("id")), 200),
  );
  register(routes.updateAgent, function* (c) {
    const old = service.agent(c.req.param("id"));
    const patch = c.req.valid("json");
    const revision = expectedProfileRevision.parse(
      patch["expectedProfileRevision"],
    );
    const input = agentInput.parse({ ...old, ...patch });

    yield* checkBotChoices(provider, input, old.id);

    const agents = yield* AgentRepository;
    const updated = yield* agents
      .update(old.id, patchedFields(input, Object.keys(patch)), revision)
      .pipe(
        Effect.catchTag("ProfileConflict", () =>
          Effect.fail(
            new Conflict({
              message:
                "The bot profile changed. Compare the latest profile with your draft before saving again.",
            }),
          ),
        ),
      );

    if (!input.enabled && old.enabled) {
      yield* Effect.promise(() => service.stopAgent(old.id));
    }

    if (options.workspaces && usesDesktop(old) !== usesDesktop(input)) {
      yield* options.workspaces.restart(old.id);
    }

    return c.json(updated, 200);
  });
};

const registerAgentLifecycleRoutes = (options: AgentRoutesOptions) => {
  const { register, service } = options;

  register(routes.duplicateAgent, function* (c) {
    service.agent(c.req.param("id"));

    return c.json(yield* duplicateAgent(c.req.param("id")), 201);
  });
  register.plain(routes.deleteAgent, async (c) => {
    await service.deleteAgent(c.req.param("id"));

    return c.body(null, 204);
  });
};

export function registerAgentRoutes(options: AgentRoutesOptions) {
  registerAgentDefinitionRoutes(options);
  registerAgentLifecycleRoutes(options);
}
