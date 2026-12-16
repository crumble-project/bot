import { spawn } from "node:child_process";
import path from "node:path";
import type { OpenGuest } from "../../src/axon/guest-relay";

export const LOCAL_AXON_BIN =
  process.env["CRUMBLE_AXON_TEST_BIN"] ??
  path.join(import.meta.dir, "..", "..", "..", "..", ".local", "axon");

// Runs the guest protocol fixture with Bun, for tests that must pass on a
// machine without the Axon binary, such as CI.
export const AXON_GUEST_FIXTURE = [
  process.execPath,
  path.join(import.meta.dir, "axon-guest-fixture.ts"),
];

export function localAxonGuest(
  directory: (agentId: string) => string,
  shellEnv: Record<string, string> = {},
  guest: Array<string> = [LOCAL_AXON_BIN, "guest"],
): OpenGuest {
  return async (agentId) => {
    const dir = directory(agentId);
    const child = spawn(
      "/usr/bin/env",
      [
        "-i",
        "PATH=/usr/bin:/bin",
        `HOME=${dir}`,
        ...Object.entries(shellEnv).map(([key, value]) => `${key}=${value}`),
        ...guest,
      ],
      { cwd: dir, stdio: ["pipe", "pipe", "ignore"] },
    );

    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });

    return {
      write: (data) =>
        new Promise<void>((resolve, reject) => {
          child.stdin.write(data, (error) =>
            error ? reject(error) : resolve(),
          );
        }),
      end: () =>
        new Promise<void>((resolve) => {
          child.stdin.end(resolve);
        }),
      output: child.stdout,
    };
  };
}
