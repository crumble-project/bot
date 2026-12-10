export function assertWorkspaceBackend(
  env: Record<string, string | undefined>,
) {
  const backend = env["CRUMBLE_WORKSPACE_BACKEND"];

  if (backend && backend !== "microsandbox") {
    throw new Error(
      `CRUMBLE_WORKSPACE_BACKEND=${backend} is not supported: Railway workspaces were removed and Microsandbox is the only workspace backend. Unset CRUMBLE_WORKSPACE_BACKEND.`,
    );
  }
}
