import type { CrumblePlugin, PluginVendors } from "../plugins/plugins";
import { onePassword } from "../secrets/one-password";
import { microsandboxWorkspacesFromEnv } from "../workspaces/microsandbox-workspaces";
import { railwayWorkspacesFromEnv } from "../workspaces/railway/railway-workspaces";
import { somaPlugin } from "../providers/soma/plugin";
import { exaPlugin } from "../web-search/exa";
import { discordPlugin } from "../message-gateway/discord/plugin";
import { doorstepPlugin } from "../event-sources/plugin";
import type { Effect } from "effect";
import type { SecretUnavailable } from "../secrets/secret-values";

export const builtinVendors: Array<PluginVendors> = [
  { id: "1password", passwordManagers: [onePassword] },
  { id: "railway", workspaceBackends: [railwayWorkspacesFromEnv] },
  { id: "microsandbox", workspaceBackends: [microsandboxWorkspacesFromEnv] },
];

export type PluginHost = {
  secret: (key: string) => Effect.Effect<string | undefined, SecretUnavailable>;
  env: NodeJS.ProcessEnv;
};

export const builtinPlugins = (host: PluginHost): Array<CrumblePlugin> => [
  somaPlugin(host.env),
  exaPlugin(host.secret),
  discordPlugin(),
  doorstepPlugin(),
];
