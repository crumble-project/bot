import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_AXON_REPO_DIR = "/Users/leonhardbreuer/Developer/axon";

function axonRepoDir(): string {
  return process.env["AXON_REPO"] ?? DEFAULT_AXON_REPO_DIR;
}

export function canRunRealAxonTests(): boolean {
  const configured = process.env["CRUMBLE_AXON_BIN"];
  if (configured && existsSync(configured)) {
    return true;
  }
  if (existsSync(axonRepoDir()) && Bun.which("go") !== null) {
    return true;
  }
  return Bun.which("axon") !== null;
}

export type ResolvedAxonBin = {
  axonBin: string;
  tempDir: string | null;
};

export function resolveRealAxonBin(prefix: string): ResolvedAxonBin {
  const configured = process.env["CRUMBLE_AXON_BIN"];
  if (configured && existsSync(configured)) {
    return { axonBin: configured, tempDir: null };
  }
  const repoDir = axonRepoDir();
  if (existsSync(repoDir) && Bun.which("go") !== null) {
    const tempDir = mkdtempSync(path.join(tmpdir(), prefix));
    const axonBin = path.join(tempDir, "axon");
    const build = Bun.spawnSync(["go", "build", "-o", axonBin, "./cmd/axon"], {
      cwd: repoDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (build.exitCode !== 0) {
      throw new Error(
        `Failed to build axon binary: ${build.stderr.toString()}`,
      );
    }
    return { axonBin, tempDir };
  }
  const onPath = Bun.which("axon");
  if (onPath) {
    return { axonBin: onPath, tempDir: null };
  }
  throw new Error("Axon binary or source repository not available");
}
