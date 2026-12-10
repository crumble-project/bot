import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { GitHubApps } from "../github-apps/github-apps";
import { GitHubAccounts } from "../github-apps/github-accounts";
import { noreplyEmail } from "../github-apps/github-api";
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
  summary?: string | null;
  target: StationTarget;
  result: NonNullable<StationJob["result"]>;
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
  machine: (agentId: string) => Promise<Identity | undefined>;
  root?: string;
  remote?: (repository: string) => string;
  api?: string;
};
const execute = promisify(execFile);
const snapshotRef = "refs/heads/station-snapshot";
const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const pullSchema = Schema.Struct({ html_url: Schema.String });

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
export const makeStationGit = (dependencies: Dependencies) => {
  const request = async <A>(
    schema: Schema.Codec<A, unknown>,
    identity: Identity,
    repository: string,
    path = "",
    body?: unknown,
  ): Promise<A> => {
    const response = await fetch(
      `${dependencies.api ?? "https://api.github.com"}/repos/${repository}${path}`,
      {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${identity.token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : null,
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub publication HTTP ${response.status}`);
    }
    return Schema.decodeUnknownSync(schema)(await response.json());
  };
  const withRepository = async <T>(
    identity: Identity,
    repository: string,
    run: (
      git: (...args: Array<string>) => Promise<string>,
      directory: string,
    ) => Promise<T>,
  ) => {
    const root = dependencies.root ?? tmpdir();
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, "git-"));
    try {
      await git(
        directory,
        identity,
        "clone",
        "--no-local",
        "--no-checkout",
        "--",
        dependencies.remote?.(repository) ??
          `https://github.com/${repository}.git`,
        "repo",
      );
      return await run(
        (...args) => git(join(directory, "repo"), identity, ...args),
        directory,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  const snapshot = async (input: {
    agentId: string;
    repository: string;
    ref?: string;
  }) => {
    const { repository } = input;
    const identity =
      (await dependencies.machine(input.agentId)) ??
      (await dependencies.identity(input.agentId, repository));
    return withRepository(identity, repository, async (git, directory) => {
      if (!(await git("rev-list", "--all", "--max-count=1"))) {
        throw new Error(
          `Cannot start a coding job on ${repository}: the repository has no commits yet. Push an initial commit, then try again.`,
        );
      }
      const defaultRef = await git(
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
      ).catch((error: unknown) => {
        throw new Error(
          `Cannot determine the default branch of ${repository} from origin/HEAD. Set a default branch in GitHub and try again.`,
          { cause: error },
        );
      });
      const defaultBranch = defaultRef.slice("refs/remotes/origin/".length);
      const baseRef = input.ref ?? defaultBranch;
      let base: string;
      try {
        await git("check-ref-format", `refs/heads/${baseRef}`);
        base = await git(
          "rev-parse",
          "--verify",
          `refs/remotes/origin/${baseRef}^{commit}`,
        );
      } catch (error) {
        throw new Error(
          `Cannot resolve branch "${baseRef}" in ${repository}. The repository's default branch is "${defaultBranch}". Omit ref to use it, or choose an existing branch.`,
          { cause: error },
        );
      }
      await git("update-ref", snapshotRef, base);
      const path = join(directory, "snapshot.bundle");
      await git("bundle", "create", path, snapshotRef);
      return {
        baseRef,
        base,
        bundle: (await readFile(path)).toString("base64"),
      };
    });
  };
  const publish = async (
    input: StationPublishInput & { authority: Identity | null },
  ): Promise<StationPublication> => {
    const { target, result, authority: identity } = input;
    const repository = target.repository;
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
    if (!identity?.sign) {
      return {
        kind: "review",
        base: result.base,
        patch: result.patch,
        sha256: result.sha256,
        reason:
          "Repository publication not authorized with a signing machine account",
      };
    }
    const sign = identity.sign;
    if (/[\r\n<>]/.test(identity.name + identity.email)) {
      throw new Error("Invalid Git identity");
    }
    return withRepository(identity, repository, async (git, directory) => {
      await git("check-ref-format", `refs/heads/${target.baseRef}`);
      await git(
        "merge-base",
        "--is-ancestor",
        target.base,
        `refs/remotes/origin/${target.baseRef}`,
      );
      await git("checkout", "--detach", target.base);
      const path = join(directory, "result.patch");
      await writeFile(path, patch);
      await git("apply", "--index", "--binary", "--", path);
      const tree = await git("write-tree");
      const timestamp =
        Number(await git("show", "-s", "--format=%ct", target.base)) + 1;
      const author = `${identity.name} <${identity.email}> ${timestamp} +0000`;
      const key = digest(input.jobId);
      const legacyBranch = `station/${key}`;
      const legacyExists = await git(
        "ls-remote",
        "origin",
        `refs/heads/${legacyBranch}`,
      );
      const branch = legacyExists
        ? legacyBranch
        : `station/${key.slice(0, 12)}`;
      const firstLine = (input.summary ?? "").split(/[\r\n]/)[0] ?? "";
      const readable = firstLine
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replaceAll(/\s+/g, " ")
        .trim();
      const subject =
        readable.length > 70
          ? `${readable.slice(0, 69).trimEnd()}…`
          : readable || "Station coding job";
      const body = `${input.summary?.trim() ? `${input.summary.trim()}\n\n` : ""}Station-Job: ${input.jobId}\nPatch-SHA256: ${result.sha256}`;
      const defaultRef = await git("symbolic-ref", "refs/remotes/origin/HEAD");
      if (
        defaultRef === `refs/remotes/origin/${branch}` ||
        branch === target.baseRef
      ) {
        throw new Error("Station publication branch is a protected target");
      }
      const message = legacyExists
        ? `Station job ${key}\n\nPatch-SHA256: ${result.sha256}\nTarget: ${repository}:${target.baseRef}\n${identity.trailer ? `\n${identity.trailer}\n` : ""}`
        : `${subject}\n\n${body}\n${identity.trailer ? `\n${identity.trailer}\n` : ""}`;
      const headers = `tree ${tree}\nparent ${target.base}\nauthor ${author}\ncommitter ${author}\n`;
      const signature = sign(Buffer.from(`${headers}\n${message}`))
        .trimEnd()
        .replaceAll("\n", "\n ");
      const object = join(directory, "commit");
      await writeFile(object, `${headers}gpgsig ${signature}\n\n${message}`);
      const commit = await git("hash-object", "-t", "commit", "-w", object);
      const publicationRef = `refs/heads/${branch}`;
      const existing = await git("ls-remote", "origin", publicationRef);
      if (existing && existing.split(/\s/)[0] !== commit) {
        throw new Error("Station publication branch conflicts");
      }
      if (!existing) {
        await git(
          "push",
          `--force-with-lease=${publicationRef}:`,
          "origin",
          `${commit}:${publicationRef}`,
        );
      }
      const query = `?state=all&head=${encodeURIComponent(repository.split("/")[0] + ":" + branch)}&base=${encodeURIComponent(target.baseRef)}`;
      const findPull = async () =>
        (
          await request(
            Schema.Array(pullSchema),
            identity,
            repository,
            `/pulls${query}`,
          )
        )[0];
      let pull = await findPull();
      if (!pull) {
        try {
          pull = await request(pullSchema, identity, repository, "/pulls", {
            title: subject,
            head: branch,
            base: target.baseRef,
            body,
          });
        } catch (error) {
          pull = await findPull();
          if (!pull) {
            throw error;
          }
        }
      }
      return { kind: "published", branch, commit, url: pull.html_url };
    });
  };
  const publishResult = async (
    input: StationPublishInput,
  ): Promise<StationPublication> => {
    if (input.result.kind === "no-change") {
      return publish({ ...input, authority: null });
    }
    const machine = await dependencies
      .machine(input.agentId)
      .catch(() => undefined);
    const permissions = machine?.sign
      ? await request(
          Schema.Struct({
            permissions: Schema.Struct({ push: Schema.Boolean }),
            default_branch: Schema.String,
          }),
          machine,
          input.target.repository,
        ).catch(() => undefined)
      : undefined;
    const authority =
      machine &&
      permissions?.permissions.push &&
      ![
        `station/${digest(input.jobId)}`,
        `station/${digest(input.jobId).slice(0, 12)}`,
      ].includes(permissions.default_branch)
        ? machine
        : null;
    return publish({ ...input, authority });
  };
  return { snapshot, publish, publishResult };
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
        machine: async (agentId) => {
          const machine = await Effect.runPromise(accounts.ofBot(agentId));
          return (
            machine && {
              name: machine.login,
              email: noreplyEmail(machine.userId, machine.login),
              token: Redacted.value(await Effect.runPromise(machine.token)),
              sign: machine.sign,
            }
          );
        },
        identity: async (agentId, repository) => {
          const identities = await Effect.runPromise(apps.identities(agentId));
          const owner = repository.split("/")[0]?.toLowerCase();
          const identity = identities.find(
            (each) => each.account?.toLowerCase() === owner,
          );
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
          return { ...identity, token };
        },
      });
    }),
  );
}
