export function devWorkspaceEnv(env: Record<string, string | undefined>) {
  return {
    ...env,
    CRUMBLE_WORKSPACE_IMAGE:
      env["CRUMBLE_WORKSPACE_IMAGE"] ??
      "ghcr.io/crumble-project/crumble-workspace:main",
    CRUMBLE_WORKSPACE_DESKTOP_IMAGE:
      env["CRUMBLE_WORKSPACE_DESKTOP_IMAGE"] ??
      "ghcr.io/crumble-project/crumble-workspace-desktop:main",
  };
}
