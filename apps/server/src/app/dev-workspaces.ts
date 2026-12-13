export function devWorkspaceEnv(env: Record<string, string | undefined>) {
  return {
    ...env,
    CRUMBLE_WORKSPACES: env["CRUMBLE_WORKSPACES"] ?? "1",
  };
}
