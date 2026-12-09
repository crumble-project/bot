import type { Provider } from "@earendil-works/pi-ai";
import type { Extension } from "@earendil-works/pi-durable";
import type { Agent } from "../contract/agents";
import { Context } from "effect";
import { PLUGIN_CONTRIBUTIONS } from "../contract/plugins";
import type { ChatAdapter } from "../message-gateway/adapter";
import type { WebSearchProvider } from "../web-search/provider";
import type { PasswordManagerVendor } from "../secrets/password-manager";
import type { WorkspaceBackendOptions } from "../workspaces/machine-workspaces";
import type { ClosableWorkspaces } from "../workspaces/workspace";

export type ProviderContribution = {
  provider: Provider;
  requiresBaseUrl?: boolean;
};

export type JobExtensions = {
  chat: Array<Extension>;
  job: Array<Extension>;
};

export type JobKindContribution = {
  kind: string;
  enabled: (agent: Agent) => boolean;
  extensions: (agent: Agent) => JobExtensions;
};

export type WorkspaceBackend = (
  env: Record<string, string | undefined>,
  options: WorkspaceBackendOptions,
) => ClosableWorkspaces | undefined;

export type PluginVendors = {
  id: string;
  passwordManagers?: Array<PasswordManagerVendor>;
  workspaceBackends?: Array<WorkspaceBackend>;
};

export function assertVendorIds(
  kind: string,
  catalog: ReadonlyArray<string>,
  implemented: ReadonlyArray<string>,
) {
  const problems = [
    ...catalog.flatMap((id) => {
      const count = implemented.filter((other) => other === id).length;

      return count === 1 ? [] : [`${id} is implemented ${count} times`];
    }),
    ...implemented.flatMap((id) =>
      catalog.includes(id) ? [] : [`${id} is not in shared/vendors.ts`],
    ),
  ];

  if (problems.length) {
    throw new Error(`Plugin ${kind} IDs: ${problems.join("; ")}`);
  }
}

export const pluginPasswordManagers = (vendors: ReadonlyArray<PluginVendors>) =>
  vendors.flatMap((vendor) => vendor.passwordManagers ?? []);

export function pluginWorkspaces(
  vendors: ReadonlyArray<PluginVendors>,
  env: Record<string, string | undefined>,
  options: WorkspaceBackendOptions,
) {
  for (const backend of vendors.flatMap(
    (vendor) => vendor.workspaceBackends ?? [],
  )) {
    const workspaces = backend(env, options);

    if (workspaces) {
      return workspaces;
    }
  }

  return;
}

export type PluginSetting = {
  key: string;
  kind: "secret";
  label: string;
  whenMissing: string;
};

export type CrumblePlugin = {
  id: string;
  providers?: Array<ProviderContribution>;
  jobKinds?: Array<JobKindContribution>;
  webSearchProviders?: Array<WebSearchProvider>;
  settings?: Array<PluginSetting>;
  chatAdapters?: Array<ChatAdapter>;
};

export const pluginContributions = (plugin: CrumblePlugin) =>
  PLUGIN_CONTRIBUTIONS.filter((kind) => (plugin[kind]?.length ?? 0) > 0);

export const pluginProviders = (plugins: ReadonlyArray<CrumblePlugin>) =>
  plugins.flatMap((plugin) => plugin.providers ?? []);

export const pluginJobKinds = (plugins: ReadonlyArray<CrumblePlugin>) =>
  plugins.flatMap((plugin) => plugin.jobKinds ?? []);

export const pluginWebSearchProviders = (
  plugins: ReadonlyArray<CrumblePlugin>,
) => plugins.flatMap((plugin) => plugin.webSearchProviders ?? []);

export const pluginChatAdapters = (plugins: ReadonlyArray<CrumblePlugin>) =>
  plugins.flatMap((plugin) => plugin.chatAdapters ?? []);

export const jobExtensions = (
  kinds: ReadonlyArray<JobKindContribution>,
  agent: Agent,
): JobExtensions => {
  const enabled = kinds.flatMap((kind) =>
    kind.enabled(agent) ? [kind.extensions(agent)] : [],
  );

  return {
    chat: enabled.flatMap((extensions) => extensions.chat),
    job: enabled.flatMap((extensions) => extensions.job),
  };
};

export class Plugins extends Context.Service<
  Plugins,
  ReadonlyArray<CrumblePlugin>
>()("crumble/plugins/Plugins") {}
