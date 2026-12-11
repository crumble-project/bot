import { Effect } from "effect";
import { McpServerRepository } from "../integrations/mcp-server-repository";
import { AgentRepository } from "../bot-store/agent-repository";

export const duplicateAgent = Effect.fn("duplicateAgent")(function* (
  agentId: string,
  name?: string,
) {
  const agents = yield* AgentRepository;
  const servers = yield* McpServerRepository;
  const original = yield* agents.get(agentId);

  if (!original) {
    return null;
  }

  const mcpServers: Array<string> = [];

  for (const serverId of original.mcpServers) {
    if (!(yield* servers.get(serverId))?.agentId) {
      mcpServers.push(serverId);
    }
  }

  const copy = yield* agents.create({
    ...original,
    mcpServers,
    name: name ?? `${original.name} Copy`,
  });

  return yield* agents.get(copy.id);
});
