import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { GitHubApps } from "../github-apps/github-apps";
import { GitHubAccounts } from "../github-apps/github-accounts";
import type { StationJob } from "./station-client";

export type StationTarget = {
  repository: string;
  baseRef: string;
  base: string;
};
export type StationPublication =
  | { kind: "no-change"; base: string }
  | {
      kind: "review";
      base: string;
      patch: string;
      sha256: string;
      reason: string;
    }
  | { kind: "published"; branch: string; url: string; commit: string };
export type StationPublishInput = {
  agentId: string;
  jobId: string;
  target: StationTarget;
  result: NonNullable<StationJob["result"]>;
  decision: "review" | "publish";
};
type Identity = {
  token: string;
  name: string;
  email: string;
  trailer?: string | undefined;
  sign?: ((data: Uint8Array) => string) | undefined;
};
type Dependencies = {
  identity: (agentId: string, repository: string) => Promise<Identity>;
  root?: string;
  remote?: (repository: string) => string;
  api?: string;
};
const execute = promisify(execFile);
const snapshotRef = "refs/heads/station-snapshot";
const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const repositorySchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/),
);
const hashSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const decodeRepository = Schema.decodeUnknownSync(repositorySchema);
const decodeHash = Schema.decodeUnknownSync(hashSchema);

const git = async (
  directory: string,
  identity: Identity,
  ...args: Array<string>
) => {
  const { stdout } = await execute(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args],
    {
      cwd: directory,
      maxBuffer: 128 * 1024 * 1024,
      timeout: 60_000,
      env: {
        PATH: process.env["PATH"],
        HOME: directory,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${identity.token}`).toString("base64")}`,
      },
    },
  );
  return stdout.trim();
};
const branchRef = async (
  directory: string,
  identity: Identity,
  ref: string,
) => {
  await git(directory, identity, "check-ref-format", `refs/heads/${ref}`);
  return `refs/remotes/origin/${ref}`;
};
export const makeStationGit = (dependencies: Dependencies) => {
  const temporary = async <T>(run: (directory: string) => Promise<T>) => {
    const root = dependencies.root ?? join(process.cwd(), ".station-tmp");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, "git-"));
    try {
      return await run(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  const clone = async (
    directory: string,
    identity: Identity,
    repository: string,
  ) => {
    const remote =
      dependencies.remote?.(repository) ??
      `https://github.com/${repository}.git`;
    await git(
      directory,
      identity,
      "clone",
      "--no-local",
      "--no-checkout",
      "--",
      remote,
      "repo",
    );
    return join(directory, "repo");
  };
  const snapshot = async (input: {
    agentId: string;
    repository: string;
    ref: string;
  }) => {
    const repository = decodeRepository(input.repository);
    const identity = await dependencies.identity(input.agentId, repository);
    return temporary(async (directory) => {
      const repo = await clone(directory, identity, repository);
      const ref = await branchRef(repo, identity, input.ref);
      const base = decodeHash(
        await git(repo, identity, "rev-parse", "--verify", `${ref}^{commit}`),
      );
      await git(repo, identity, "update-ref", snapshotRef, base);
      const path = join(directory, "snapshot.bundle");
      await git(repo, identity, "bundle", "create", path, snapshotRef);
      return { base, bundle: (await readFile(path)).toString("base64") };
    });
  };
  const publish = async (
    input: StationPublishInput,
  ): Promise<StationPublication> => {
    const { target, result } = input;
    const repository = decodeRepository(target.repository);
    decodeHash(target.base);
    if (result.base !== target.base) {
      throw new Error("Station result base does not match target");
    }
    if (result.kind === "no-change") {
      return { kind: "no-change", base: target.base };
    }
    const patch = Buffer.from(result.patch, "base64");
    if (
      patch.toString("base64") !== result.patch ||
      digest(patch) !== result.sha256
    ) {
      throw new Error("Station patch digest mismatch");
    }
    const review = (reason: string): StationPublication => ({
      kind: "review",
      base: result.base,
      patch: result.patch,
      sha256: result.sha256,
      reason,
    });
    if (input.decision !== "publish") {
      return review("Repository publication not authorized");
    }
    const identity = await dependencies.identity(input.agentId, repository);
    if (!identity.sign) {
      return review("Assigned identity has no server-side signing key");
    }
    const sign = identity.sign;
    if (/[\r\n<>]/.test(identity.name + identity.email)) {
      throw new Error("Invalid Git identity");
    }
    return temporary(async (directory) => {
      const repo = await clone(directory, identity, repository);
      const ref = await branchRef(repo, identity, target.baseRef);
      await git(
        repo,
        identity,
        "merge-base",
        "--is-ancestor",
        target.base,
        ref,
      );
      await git(repo, identity, "cat-file", "-e", `${target.base}^{commit}`);
      await git(repo, identity, "checkout", "--detach", target.base);
      const path = join(directory, "result.patch");
      await writeFile(path, patch);
      await git(repo, identity, "apply", "--index", "--binary", "--", path);
      const tree = await git(repo, identity, "write-tree");
      const timestamp =
        Number(
          await git(repo, identity, "show", "-s", "--format=%ct", target.base),
        ) + 1;
      const author = `${identity.name} <${identity.email}> ${timestamp} +0000`;
      const key = digest(input.jobId);
      const branch = `station/${key}`;
      const message = `Station job ${key}\n\nPatch-SHA256: ${result.sha256}\nTarget: ${repository}:${target.baseRef}\n${identity.trailer ? `\n${identity.trailer}\n` : ""}`;
      const headers = `tree ${tree}\nparent ${target.base}\nauthor ${author}\ncommitter ${author}\n`;
      const unsigned = `${headers}\n${message}`;
      const signature = sign(Buffer.from(unsigned))
        .trimEnd()
        .replaceAll("\n", "\n ");
      const object = join(directory, "commit");
      await writeFile(object, `${headers}gpgsig ${signature}\n\n${message}`);
      const commit = await git(
        repo,
        identity,
        "hash-object",
        "-t",
        "commit",
        "-w",
        object,
      );
      const existing = await git(
        repo,
        identity,
        "ls-remote",
        "origin",
        `refs/heads/${branch}`,
      );
      if (existing && existing.split(/\s/)[0] !== commit) {
        throw new Error("Station publication branch conflicts");
      }
      if (!existing) {
        await git(
          repo,
          identity,
          "push",
          "--force-with-lease=refs/heads/" + branch + ":",
          "origin",
          `${commit}:refs/heads/${branch}`,
        );
      }
      const endpoint = `${dependencies.api ?? "https://api.github.com"}/repos/${repository}/pulls`;
      const headersHttp = {
        Authorization: `Bearer ${identity.token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      };
      const query = `?state=all&head=${encodeURIComponent(repository.split("/")[0] + ":" + branch)}&base=${encodeURIComponent(target.baseRef)}`;
      const request = async (url: string, body?: unknown) => {
        const response = await fetch(url, {
          method: body ? "POST" : "GET",
          headers: headersHttp,
          body: body ? JSON.stringify(body) : null,
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          throw new Error(`GitHub publication HTTP ${response.status}`);
        }
        const json: unknown = await response.json();
        return Schema.decodeUnknownSync(
          Schema.Array(Schema.Struct({ html_url: Schema.String })),
        )(body ? [json] : json);
      };
      const pulls = await request(endpoint + query);
      const pull =
        pulls[0] ??
        (
          await request(endpoint, {
            title: `Station job ${key.slice(0, 12)}`,
            head: branch,
            base: target.baseRef,
            body: `Station job ${key}\n\nPatch SHA256: ${result.sha256}`,
          })
        )[0];
      if (!pull) {
        throw new Error("GitHub returned no pull request");
      }
      return { kind: "published", branch, commit, url: pull.html_url };
    });
  };
  return { snapshot, publish };
};

export class StationGit extends Context.Service<
  StationGit,
  ReturnType<typeof makeStationGit>
>()("crumble/jobs/StationGit") {
  static readonly layer = Layer.effect(
    StationGit,
    Effect.gen(function* () {
      const apps = yield* GitHubApps;
      const accounts = yield* GitHubAccounts;
      return makeStationGit({
        identity: async (agentId, repository) => {
          const owner = repository.split("/")[0]?.toLowerCase();
          const identities = await Effect.runPromise(apps.identities(agentId));
          const identity =
            identities.find((each) => each.account?.toLowerCase() === owner) ??
            identities.find((each) => each.account === null);
          if (!identity) {
            throw new Error(
              "Bot has no assigned GitHub identity for repository",
            );
          }
          const token = Redacted.value(
            await Effect.runPromise(
              apps.token(agentId, {
                host: "github.com",
                path: `/${repository}`,
              }),
            ),
          );
          const machine =
            identity.account === null
              ? await Effect.runPromise(accounts.ofBot(agentId))
              : undefined;
          return { ...identity, token, sign: machine?.sign };
        },
      });
    }),
  );
}
