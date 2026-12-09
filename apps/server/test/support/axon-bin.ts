import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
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

function git(repoDir: string, args: Array<string>): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repoDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  return result.exitCode === 0 ? result.stdout.toString() : "";
}

function checkoutRevision(repoDir: string): string {
  const head = git(repoDir, ["rev-parse", "HEAD"]).trim() || "nogit";
  const changes =
    git(repoDir, ["diff", "HEAD"]) + git(repoDir, ["status", "--porcelain"]);
  return changes ? `${head}-${Bun.hash(changes).toString(16)}` : head;
}

function buildAxon(repoDir: string): string {
  const cacheDir = path.join(tmpdir(), "crumble-axon-test-bin");
  mkdirSync(cacheDir, { recursive: true });
  const axonBin = path.join(cacheDir, `axon-${checkoutRevision(repoDir)}`);
  const lock = `${axonBin}.lock`;
  const deadline = Date.now() + 300_000;
  while (!existsSync(axonBin)) {
    let owner = false;
    try {
      mkdirSync(lock);
      owner = true;
    } catch {
      if (
        Date.now() -
          (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) >
        120_000
      ) {
        rmSync(lock, { recursive: true, force: true });
      }
    }
    if (owner) {
      try {
        if (existsSync(axonBin)) {
          break;
        }
        const partial = `${axonBin}.${process.pid}.tmp`;
        const build = Bun.spawnSync(
          ["go", "build", "-o", partial, "./cmd/axon"],
          { cwd: repoDir, stdout: "pipe", stderr: "pipe" },
        );
        if (build.exitCode !== 0) {
          rmSync(partial, { force: true });
          throw new Error(
            `Failed to build axon binary: ${build.stderr.toString()}`,
          );
        }
        renameSync(partial, axonBin);
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    } else if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the axon binary build");
    } else {
      Bun.sleepSync(100);
    }
  }
  return axonBin;
}

export function resolveRealAxonBin(_prefix?: string): ResolvedAxonBin {
  const configured = process.env["CRUMBLE_AXON_BIN"];
  if (configured && existsSync(configured)) {
    return { axonBin: configured, tempDir: null };
  }
  const repoDir = axonRepoDir();
  if (existsSync(repoDir) && Bun.which("go") !== null) {
    return { axonBin: buildAxon(repoDir), tempDir: null };
  }
  const onPath = Bun.which("axon");
  if (onPath) {
    return { axonBin: onPath, tempDir: null };
  }
  throw new Error("Axon binary or source repository not available");
}
