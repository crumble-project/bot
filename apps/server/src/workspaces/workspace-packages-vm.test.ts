import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Effect } from "effect";
import { Sandbox } from "microsandbox";
import {
  VM_FIRST_BOOT_MS,
  VM_TESTS,
  vmDataDir,
  vmTemplate,
} from "../../test/fixtures/workspace-backends";
import { MicrosandboxWorkspaces } from "./microsandbox-workspaces";
import { WorkspacePackages } from "./workspace-packages";
import { rootDiskPath } from "./workspace-template";

const namePrefix = `crumble-packages-test-${process.pid}`;
const dataDir = path.join(vmDataDir(), namePrefix);
const packages = new WorkspacePackages(dataDir);

const make = () =>
  new MicrosandboxWorkspaces(vmTemplate(), {
    namePrefix,
    size: () => ({ cpus: 2, memoryMib: 4096 }),
    dataDir,
    guest: async (agentId) => ({
      files: [],
      commands: await packages.bootCommands(agentId),
    }),
  });

async function sh(env: ExecutionEnv, command: string) {
  let output = "";

  const result = await env.exec(
    command,
    { onOutput: (text) => (output += text) },
    BACKGROUND_CONTEXT,
  );

  assert(result.ok);

  return { exitCode: result.value.exitCode, output: output.trim() };
}

const set = (workspaces: MicrosandboxWorkspaces, names: Array<string>) =>
  packages.set(workspaces.env("bot"), "bot", names, BACKGROUND_CONTEXT);

describe.skipIf(!VM_TESTS)("declared packages in a workspace", () => {
  let workspaces = make();

  afterAll(async () => {
    await Effect.runPromise(workspaces.close());

    for (const agentId of ["bot", "other"]) {
      await Effect.runPromise(workspaces.remove(agentId));
    }

    rmSync(dataDir, { recursive: true, force: true });
  }, 120_000);

  test(
    "a declared package is on PATH at once, also in login shells, and only for that bot",
    async () => {
      await sh(workspaces.env("bot"), "echo started > /workspace/marker");
      await sh(
        workspaces.env("bot"),
        "setsid sleep 600 > /dev/null 2>&1 < /dev/null & echo $! > /tmp/job.pid",
      );
      await set(workspaces, ["hello"]);

      expect((await sh(workspaces.env("bot"), "hello")).output).toBe(
        "Hello, world!",
      );
      expect(
        (await sh(workspaces.env("bot"), "bash -lc 'command -v hello'")).output,
      ).toBe("/nix/var/nix/profiles/crumble-packages/bin/hello");
      expect(
        (await sh(workspaces.env("bot"), 'kill -0 "$(cat /tmp/job.pid)"'))
          .exitCode,
      ).toBe(0);
      expect(
        (await sh(workspaces.env("other"), "command -v hello || echo none"))
          .output,
      ).toBe("none");
    },
    VM_FIRST_BOOT_MS,
  );

  test("a set that does not build changes nothing and keeps the working tools", async () => {
    await expect(
      set(workspaces, ["hello", "crumbleNoSuchPackage"]),
    ).rejects.toThrow("crumbleNoSuchPackage is not a package");
    await expect(set(workspaces, ["lib"])).rejects.toThrow(
      "lib is not a package",
    );
    await sh(
      workspaces.env("bot"),
      "mkdir -p ~/.config/nixpkgs && echo '{ allowUnfree = true; }' > ~/.config/nixpkgs/config.nix",
    );
    await expect(set(workspaces, ["unrar"])).rejects.toThrow("unfree");

    expect(await packages.declared("bot")).toEqual(["hello"]);
    expect((await sh(workspaces.env("bot"), "hello")).exitCode).toBe(0);
  }, 600_000);

  test(
    "declared packages survive a restart and come back on a fresh root disk",
    async () => {
      await Effect.runPromise(workspaces.close());

      const restarted = make();

      expect((await sh(restarted.env("bot"), "hello")).exitCode).toBe(0);
      await Effect.runPromise(restarted.close());

      const name = restarted.name("bot");

      await Sandbox.remove(name);
      rmSync(rootDiskPath(path.join(dataDir, "workspace-disks"), name));

      workspaces = make();

      expect((await sh(workspaces.env("bot"), "hello")).output).toBe(
        "Hello, world!",
      );
      expect(
        (await sh(workspaces.env("bot"), "cat /workspace/marker")).output,
      ).toBe("started");
    },
    VM_FIRST_BOOT_MS,
  );

  test("removing a package takes it off PATH", async () => {
    await set(workspaces, []);

    expect(
      (await sh(workspaces.env("bot"), "command -v hello || echo none")).output,
    ).toBe("none");
  }, 600_000);
});
