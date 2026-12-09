import { Context, Effect, Layer, ManagedRuntime, Scope } from "effect";
import type { AgentRepository } from "../bot-store/agent-repository";
import type { BotDeletion } from "../bot-ports/bot-deletion";
import type { Secrets } from "../secrets/secrets";
import type { SecretRepository } from "../secrets/secret-repository";
import type { Runner } from "../shared/runner";
import { McpIntegrations } from "./integrations";
import type { IntegrationsOptions } from "./integrations";
import type { McpServerRepository } from "./mcp-server-repository";
import { McpServers } from "./mcp-servers";

type IntegrationServices =
  | McpServerRepository
  | AgentRepository
  | SecretRepository
  | Secrets;

export function standaloneIntegrations(
  core: Runner<IntegrationServices>,
  options: IntegrationsOptions = {},
) {
  const runtime = ManagedRuntime.make(
    McpIntegrations.layer(options).pipe(
      Layer.provide(
        Layer.succeedContext(
          core.runSync(Effect.context<IntegrationServices>()),
        ),
      ),
    ),
  );

  return {
    integrations: runtime.runSync(
      Effect.flatMap(McpIntegrations, Effect.succeed),
    ),
    close: () => runtime.dispose(),
  };
}

export const mcpServersOver = (
  context: Context.Context<IntegrationServices | BotDeletion>,
  integrations: McpIntegrations["Service"],
) =>
  Context.get(
    Effect.runSync(
      Layer.buildWithScope(
        McpServers.layer.pipe(
          Layer.provide(Layer.succeed(McpIntegrations, integrations)),
          Layer.provide(Layer.succeedContext(context)),
        ),
        Scope.makeUnsafe(),
      ),
    ),
    McpServers,
  );
