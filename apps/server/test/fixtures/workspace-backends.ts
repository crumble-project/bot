import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Sandbox as MicrosandboxSandbox } from "microsandbox";
import { TEMPLATE_SOURCE } from "../../workspace-image/guest";
import type { MachineWorkspaces } from "../../src/workspaces/machine-workspaces";
import { MicrosandboxWorkspaces } from "../../src/workspaces/microsandbox-workspaces";
import {
  bundledTemplate,
  prebuiltTemplate,
} from "../../src/workspaces/template-builder";

export type BackendWorkspacesOptions = {
  namePrefix: string;
  idleTimeoutMs?: number;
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

export const VM_TESTS = process.env["CRUMBLE_VM_TESTS"] === "1";

export const VM_FIRST_BOOT_MS = 30 * 60_000;

export const vmDataDir = () => {
  const dir = path.join(tmpdir(), "crumble-vm-tests");

  mkdirSync(dir, { recursive: true });

  return dir;
};

export const vmTemplate = () => {
  const prebuilt = process.env["CRUMBLE_WORKSPACE_TEMPLATE"];

  return prebuilt
    ? prebuiltTemplate(prebuilt)
    : bundledTemplate({
        source: TEMPLATE_SOURCE,
        cacheDir: path.join(tmpdir(), "crumble-vm-template"),
        builderName: "crumble.test-template-builder",
      });
};

const size = () => ({ cpus: 2, memoryMib: 4096 });

const microsandbox: WorkspaceBackend = {
  name: "Microsandbox",
  enabled: VM_TESTS,
  firstBootTimeoutMs: VM_FIRST_BOOT_MS,
  create: (options) => {
    const workspaces = new MicrosandboxWorkspaces(vmTemplate(), {
      ...options,
      size,
      dataDir: vmDataDir(),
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
