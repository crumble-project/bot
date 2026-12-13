const REMOVED_IMAGES = [
  "CRUMBLE_WORKSPACE_IMAGE",
  "CRUMBLE_WORKSPACE_DESKTOP_IMAGE",
];

export function assertWorkspaceBackend(
  env: Record<string, string | undefined>,
) {
  const backend = env["CRUMBLE_WORKSPACE_BACKEND"];

  if (backend && backend !== "microsandbox") {
    throw new Error(
      `CRUMBLE_WORKSPACE_BACKEND=${backend} is not supported: Railway workspaces were removed and Microsandbox is the only workspace backend. Unset CRUMBLE_WORKSPACE_BACKEND.`,
    );
  }

  const images = REMOVED_IMAGES.filter((name) => env[name]);

  if (images.length) {
    throw new Error(
      `${images.join(" and ")} ${images.length > 1 ? "are" : "is"} no longer read: workspaces boot NixOS from the template in apps/server/workspace-image, with the bot desktop. Unset ${images.join(" and ")} and set CRUMBLE_WORKSPACES=1 to keep workspaces.`,
    );
  }

  const workspaces = env["CRUMBLE_WORKSPACES"];

  if (workspaces && workspaces !== "1" && workspaces !== "0") {
    throw new Error(
      `CRUMBLE_WORKSPACES=${workspaces} is not supported: set it to 1 to enable workspaces, or 0 to turn them off.`,
    );
  }
}
