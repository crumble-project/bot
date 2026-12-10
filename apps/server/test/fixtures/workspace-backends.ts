import { Sandbox as MicrosandboxSandbox } from "microsandbox";
import type { MachineWorkspaces } from "../../src/workspaces/machine-workspaces";
import { MicrosandboxWorkspaces } from "../../src/workspaces/microsandbox-workspaces";

export type BackendWorkspacesOptions = {
  namePrefix: string;
  idleTimeoutMs?: number;
  wantsDesktop: (agentId: string) => boolean;
};

export type WorkspaceBackend = {
  name: string;
  enabled: boolean;
  firstBootTimeoutMs: number;
  create(options: BackendWorkspacesOptions): BackendWorkspaces;
  cleanup(namePrefix: string): Promise<void>;
};

export type BackendWorkspaces = {
  workspaces: MachineWorkspaces;
  isRunning: (agentId: string) => Promise<boolean>;
};

const size = () => ({ cpus: 2, memoryMib: 4096 });

const IMAGE = process.env["CRUMBLE_WORKSPACE_IMAGE"] ?? "";
const DESKTOP_IMAGE = process.env["CRUMBLE_WORKSPACE_DESKTOP_IMAGE"] ?? "";

const microsandbox: WorkspaceBackend = {
  name: "Microsandbox",
  enabled:
    process.env["CRUMBLE_VM_TESTS"] === "1" &&
    IMAGE !== "" &&
    DESKTOP_IMAGE !== "",
  firstBootTimeoutMs: 120_000,
  create: (options) => {
    const workspaces = new MicrosandboxWorkspaces(IMAGE, {
      ...options,
      size,
      desktopImage: DESKTOP_IMAGE,
    });

    return {
      workspaces,
      isRunning: async (agentId) =>
        (await MicrosandboxSandbox.get(workspaces.name(agentId))).status ===
        "running",
    };
  },
  cleanup: async () => {},
};

export const WORKSPACE_BACKENDS = [microsandbox];

export async function eventually(
  check: () => Promise<boolean>,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;

  while (!(await check())) {
    if (Date.now() > deadline) {
      return false;
    }

    await Bun.sleep(500);
  }

  return true;
}
