import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { makeStationGit } from "./station-git";
import { Effect, ManagedRuntime } from "effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ProductDatabase } from "../shared/product-database";
import { stationStore } from "./station-store";
import { makeStationBackend } from "./station-backend";
import { StationClient } from "./station-client";
import type { StationStartInput } from "./station-client";
import type { StationPublishInput } from "./station-git";
import {
  newSigningKey,
  sshPublicKey,
  sshSign,
} from "../github-apps/ssh-signing";

const execute = promisify(execFile);
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});
const executeGit = async (cwd: string, ...args: Array<string>) =>
  execute(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd,
      encoding: "buffer",
      env: {
        PATH: process.env["PATH"],
        HOME: process.env["HOME"],
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
const git = async (cwd: string, ...args: Array<string>) =>
  (await executeGit(cwd, ...args)).stdout.toString("utf8").trim();
const fixture = async (defaultBranch = "main") => {
  const root = await mkdtemp(join(tmpdir(), "station-test-"));
  cleanups.push(async () => {
    try {
      expect(
        (await readdir(root)).filter((name) => name.startsWith("git-")),
      ).toEqual([]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
  const source = join(root, "source");
  await mkdir(source);
  await git(source, "init", "-b", defaultBranch);
  await git(source, "config", "user.name", "Fixture");
  await git(source, "config", "user.email", "fixture@example.test");
  await writeFile(join(source, "file.txt"), "initial\n");
  await git(source, "add", ".");
  await git(source, "commit", "-m", "initial");
  await writeFile(join(source, "file.txt"), "before\n");
  await git(source, "add", ".");
  await git(source, "commit", "-m", "base");
  const base = await git(source, "rev-parse", "HEAD");
  const bare = join(root, "remote.git");
  await git(root, "clone", "--bare", source, bare);
  await writeFile(join(source, "file.txt"), "after\n");
  await writeFile(join(source, "binary"), Buffer.from([0, 1, 0, 255]));
  await git(source, "add", ".");
  const patchBytes = (await executeGit(source, "diff", "--cached", "--binary"))
    .stdout;
  const patch = Buffer.from(patchBytes).toString("base64");
  const sha256 = createHash("sha256").update(patchBytes).digest("hex");
  const privateKey = newSigningKey();
  const pulls: Array<{ html_url: string; head: string; base: string }> = [];
  const failure = {
    nextCreate: false,
    push: true,
    defaultBranch,
    acceptedCreate: false,
  };
  const starts: StationStartInput[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.headers.get("authorization") !== "Bearer fixture-token")
        return new Response(null, { status: 401 });
      const url = new URL(request.url);
      if (url.pathname === "/v1/jobs" && request.method === "POST") {
        const input = (await request.json()) as StationStartInput;
        starts.push(input);
        return Response.json({
          id: input.id,
          sessionId: null,
          status: "running",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          question: null,
          result: null,
          summary: null,
          failure: null,
        });
      }
      if (url.pathname === "/repos/owner/repo")
        return Response.json({
          permissions: { push: failure.push },
          default_branch: failure.defaultBranch,
        });
      if (url.pathname !== "/repos/owner/repo/pulls")
        return new Response(null, { status: 404 });
      if (request.method === "GET")
        return Response.json(
          pulls.filter(
            (pull) =>
              url.searchParams.get("head") === `owner:${pull.head}` &&
              url.searchParams.get("base") === pull.base,
          ),
        );
      if (failure.nextCreate) {
        failure.nextCreate = false;
        return new Response(null, { status: 503 });
      }
      const input = (await request.json()) as { head: string; base: string };
      const pull = {
        ...input,
        html_url: `https://example.test/pulls/${pulls.length + 1}`,
      };
      pulls.push(pull);
      if (failure.acceptedCreate) return new Response(null, { status: 503 });
      return Response.json(pull, { status: 201 });
    },
  });
  cleanups.push(async () => {
    await server.stop(true);
  });
  const identity = {
    token: "fixture-token",
    name: "assigned-bot",
    email: "bot@example.test",
    sign: (data: Uint8Array) => sshSign(privateKey, data, "git"),
  };
  const options = {
    root,
    remote: () => bare,
    api: server.url.toString().replace(/\/$/, ""),
    identity: async () => identity,
    machine: async () => identity,
  };
  const publisher = makeStationGit(options);
  const input: StationPublishInput & { authority: typeof identity | null } = {
    agentId: "bot",
    jobId: "stable-job",
    target: { repository: "owner/repo", baseRef: defaultBranch, base },
    result: { kind: "patch", base, patch, sha256 },
    summary: "Fix binary file handling\n\nPreserve the binary contents.",
    authority: identity,
  };
  return {
    root,
    source,
    bare,
    base,
    publisher,
    input,
    privateKey,
    pulls,
    failure,
    options,
    starts,
    start: async (ref?: string, repositoryGit = publisher) => {
      const runtime = ManagedRuntime.make(
        ProductDatabase.layer(join(root, "data")),
      );
      try {
        const store = await runtime.runPromise(stationStore);
        const backend = makeStationBackend({
          owner: "account",
          store,
          git: repositoryGit,
          client: new StationClient(server.url.toString(), "fixture-token"),
          deliver: async () => "unused",
        });
        await backend.io.start(
          {
            action: "start",
            id: "job",
            owner: "owner",
            repo: "repo",
            prompt: "Task",
            model: "chatgpt/gpt-6.1-sol",
            reporter: undefined,
            ...(ref !== undefined && { ref }),
          },
          {
            agentId: "bot",
            taskId: "task",
            conversationId: "chat",
            context: BACKGROUND_CONTEXT,
          },
        );
        return await Effect.runPromise(store.get("account", "job"));
      } finally {
        await runtime.dispose();
      }
    },
  };
};

test.each(["success", "clone failure", "snapshot failure"])(
  "default snapshot scratch stays in OS temporary storage and is removed after %s",
  async (outcome) => {
    const f = await fixture();
    const temporary = join(f.root, "os-tmp");
    const working = join(f.root, "working");
    await mkdir(temporary);
    await mkdir(working, { mode: 0o555 });
    const script = `
      import { readdirSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { makeStationGit } from ${JSON.stringify(new URL("./station-git.ts", import.meta.url).href)};
      let allocated = [];
      const publisher = makeStationGit({
        machine: async () => ({ token: "fixture-token", name: "Fixture", email: "fixture@example.test" }),
        identity: async () => { throw new Error("Must use machine"); },
        remote: () => {
          allocated = readdirSync(tmpdir());
          return ${JSON.stringify(outcome === "clone failure" ? join(f.root, "missing.git") : f.bare)};
        },
      });
      let base, error;
      try {
        ({ base } = await publisher.snapshot({ agentId: "bot", repository: "owner/repo", ref: ${JSON.stringify(outcome === "snapshot failure" ? "missing" : "main")} }));
      } catch (cause) {
        error = String(cause);
      }
      console.log(JSON.stringify({ allocated, remaining: readdirSync(tmpdir()), base, error }));
    `;
    const { stdout } = await execute(process.execPath, ["-e", script], {
      cwd: working,
      env: {
        ...process.env,
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
      },
    });
    const result = JSON.parse(stdout);
    expect(result.allocated).toHaveLength(1);
    expect(result.remaining).toEqual([]);
    if (outcome === "success") {
      expect(result.base).toBe(f.base);
      expect(result.error).toBeUndefined();
    } else {
      expect(result.error).toContain(
        outcome === "clone failure" ? "clone" : "Cannot resolve branch",
      );
    }
  },
);

test("inherited Git repository variables cannot redirect fixtures or snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "station-git-env-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const foreign = join(root, "foreign.git");
  const working = join(root, "working");
  await mkdir(working);
  await git(root, "init", "--bare", foreign);
  const config = await readFile(join(foreign, "config"), "utf8");
  const head = await readFile(join(foreign, "HEAD"), "utf8");
  await execute(
    process.execPath,
    [
      "test",
      import.meta.path,
      "-t",
      "snapshot bundles an explicitly requested branch",
    ],
    {
      env: {
        ...process.env,
        GIT_DIR: foreign,
        GIT_WORK_TREE: working,
        GIT_INDEX_FILE: join(foreign, "index"),
        GIT_COMMON_DIR: foreign,
        GIT_OBJECT_DIRECTORY: join(foreign, "objects"),
        GIT_PREFIX: "poison/",
      },
    },
  );
  expect(await readFile(join(foreign, "config"), "utf8")).toBe(config);
  expect(await readFile(join(foreign, "HEAD"), "utf8")).toBe(head);
  expect(await git(root, "--git-dir", foreign, "for-each-ref")).toBe("");
});

test("an omitted ref records the non-main default branch for publication", async () => {
  const f = await fixture("trunk");
  expect(await f.start()).toMatchObject({ ref: "trunk", base: f.base });
  expect(f.starts).toEqual([
    {
      owner: "account",
      id: "job",
      base: f.base,
      bundle: expect.any(String),
      prompt: "Task",
      model: "chatgpt/gpt-6.1-sol",
    },
  ]);
});

test("a missing ref names the default branch without sending anything to Station", async () => {
  const f = await fixture("trunk");
  await expect(f.start("missing")).rejects.toThrow('default branch is "trunk"');
  expect(f.starts).toEqual([]);
});

test("an empty repository fails with instructions to push an initial commit", async () => {
  const f = await fixture();
  const empty = join(f.root, "empty.git");
  await git(f.root, "init", "--bare", "-b", "main", empty);
  const publisher = makeStationGit({ ...f.options, remote: () => empty });
  await expect(f.start(undefined, publisher)).rejects.toThrow(
    "the repository has no commits yet",
  );
  expect(f.starts).toEqual([]);
});

test("snapshot bundles an explicitly requested branch even when it is not the default", async () => {
  const f = await fixture("trunk");
  await git(f.bare, "update-ref", "refs/heads/main", f.base);
  await git(f.source, "switch", "-c", "main");
  const snapshot = await f.publisher.snapshot({
    agentId: "bot",
    repository: "owner/repo",
    ref: "main",
  });
  expect(snapshot.base).toBe(f.base);
  expect(snapshot.baseRef).toBe("main");
  await git(f.source, "commit", "-m", "later");
  await git(f.source, "push", f.bare, "main");
  const bundle = join(f.root, "snapshot.bundle");
  await writeFile(bundle, Buffer.from(snapshot.bundle, "base64"));
  const copy = join(f.root, "copy");
  await git(f.root, "clone", "-b", "station-snapshot", bundle, copy);
  expect(await git(copy, "rev-parse", "station-snapshot")).toBe(f.base);
  expect(await git(copy, "show", "station-snapshot:file.txt")).toBe("before");
  expect(await git(copy, "rev-list", "--count", "station-snapshot")).toBe("2");
  expect((await readFile(bundle)).includes(Buffer.from("fixture-token"))).toBe(
    false,
  );
});

test("publication produces a verifiable signed binary change and reuses its PR on retry", async () => {
  const f = await fixture();
  const first = await f.publisher.publishResult(f.input);
  expect(first.kind).toBe("published");
  if (first.kind !== "published") throw new Error("Expected publication");
  expect(await f.publisher.publishResult(f.input)).toEqual(first);
  expect(f.pulls).toHaveLength(1);
  expect(f.pulls[0]).toMatchObject({
    head: first.branch,
    base: "main",
    html_url: first.url,
  });
  expect(await git(f.bare, "rev-parse", "main")).toBe(f.base);
  expect(await git(f.bare, "show", `${first.commit}:file.txt`)).toBe("after");
  const binary = await executeGit(f.bare, "show", `${first.commit}:binary`);
  expect(binary.stdout).toEqual(Buffer.from([0, 1, 0, 255]));
  expect(await git(f.bare, "rev-parse", `${first.commit}^`)).toBe(f.base);
  const allowed = join(f.root, "allowed");
  await writeFile(
    allowed,
    `bot@example.test ${sshPublicKey(f.privateKey, "fixture")}\n`,
  );
  const verified = await git(
    f.bare,
    "-c",
    `gpg.ssh.allowedSignersFile=${allowed}`,
    "verify-commit",
    first.commit,
  );
  expect(verified).toBe("");
  expect(
    await git(f.bare, "show", "-s", "--format=%an <%ae>", first.commit),
  ).toBe("assigned-bot <bot@example.test>");
});

test("publication uses the summary for its subject and retains traceability in the body", async () => {
  const f = await fixture();
  const result = await f.publisher.publishResult(f.input);
  if (result.kind !== "published") throw new Error("Expected publication");
  const key = createHash("sha256").update(f.input.jobId).digest("hex");
  expect(result.branch).toBe(`station/${key.slice(0, 12)}`);
  expect(await git(f.bare, "show", "-s", "--format=%s", result.commit)).toBe(
    "Fix binary file handling",
  );
  expect(f.pulls[0]).toMatchObject({
    title: "Fix binary file handling",
    body: `${f.input.summary}\n\nStation-Job: ${f.input.jobId}\nPatch-SHA256: ${f.input.result.kind === "patch" ? f.input.result.sha256 : ""}`,
  });
});

test.each([
  ["# Fix   binary handling\r\nDetails", "Fix binary handling"],
  ["", "Station coding job"],
  [null, "Station coding job"],
  ["A".repeat(90), "A".repeat(69) + "…"],
])(
  "publication derives a bounded readable subject from %j",
  async (summary, subject) => {
    const f = await fixture();
    const result = await f.publisher.publishResult({ ...f.input, summary });
    if (result.kind !== "published") throw new Error("Expected publication");
    expect(f.pulls[0]).toMatchObject({ title: subject });
    expect(await git(f.bare, "show", "-s", "--format=%s", result.commit)).toBe(
      subject,
    );
  },
);

test("publication resumes a previously signed long branch without creating another", async () => {
  const f = await fixture();
  if (f.input.result.kind !== "patch") throw new Error("Expected patch");
  const key = createHash("sha256").update(f.input.jobId).digest("hex");
  const branch = `station/${key}`;
  const tree = await git(f.source, "write-tree");
  const timestamp =
    Number(await git(f.bare, "show", "-s", "--format=%ct", f.base)) + 1;
  const author = `assigned-bot <bot@example.test> ${timestamp} +0000`;
  const headers = `tree ${tree}\nparent ${f.base}\nauthor ${author}\ncommitter ${author}\n`;
  const message = `Station job ${key}\n\nPatch-SHA256: ${f.input.result.sha256}\nTarget: owner/repo:main\n`;
  const signature = sshSign(
    f.privateKey,
    Buffer.from(`${headers}\n${message}`),
    "git",
  )
    .trimEnd()
    .replaceAll("\n", "\n ");
  const object = join(f.root, "legacy-commit");
  await writeFile(object, `${headers}gpgsig ${signature}\n\n${message}`);
  const commit = await git(f.bare, "hash-object", "-t", "commit", "-w", object);
  await git(f.source, "commit", "-m", "fixture patch objects");
  await git(f.source, "push", f.bare, "HEAD:refs/test/patch");
  await git(f.bare, "update-ref", `refs/heads/${branch}`, commit);
  f.pulls.push({
    head: branch,
    base: "main",
    html_url: "https://example.test/pulls/old",
  });
  expect(await f.publisher.publishResult(f.input)).toEqual({
    kind: "published",
    branch,
    commit,
    url: "https://example.test/pulls/old",
  });
  expect(
    await git(
      f.bare,
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/station/",
    ),
  ).toBe(`refs/heads/${branch}`);
  expect(f.pulls).toHaveLength(1);
});

test("unauthorized publication returns reviewable patch without GitHub writes", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    identity: async () => {
      throw new Error("Must not request credentials");
    },
  });
  const result = await publisher.publish({ ...f.input, authority: null });
  expect(result).toMatchObject({
    ...f.input.result,
    kind: "review",
    base: f.base,
  });
  expect(f.pulls).toEqual([]);
  expect(
    await git(
      f.bare,
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/station/",
    ),
  ).toBe("");
});

test("publication rejects a modified digest without GitHub writes", async () => {
  const f = await fixture();
  if (f.input.result.kind !== "patch") throw new Error("Expected patch");
  await expect(
    f.publisher.publish({
      ...f.input,
      result: { ...f.input.result, sha256: "0".repeat(64) },
    }),
  ).rejects.toThrow("digest mismatch");
  expect(f.pulls).toEqual([]);
});

test("publication rejects a result from another base", async () => {
  const f = await fixture();
  await expect(
    f.publisher.publish({
      ...f.input,
      result: { ...f.input.result, base: "0".repeat(40) },
    }),
  ).rejects.toThrow("base does not match");
});

test("missing signing authority preserves the patch for review", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    identity: async () => ({
      token: "fixture-token",
      name: "app[bot]",
      email: "app@example.test",
    }),
  });
  expect(
    await publisher.publish({
      ...f.input,
      authority: {
        token: "fixture-token",
        name: "app[bot]",
        email: "app@example.test",
      },
    }),
  ).toMatchObject({ kind: "review" });
  expect(f.pulls).toEqual([]);
});

test("no-change returns without requesting credentials", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    machine: async () => {
      throw new Error("Must not request credentials");
    },
    identity: async () => {
      throw new Error("Must not request credentials");
    },
  });
  expect(
    await publisher.publish({
      ...f.input,
      result: { kind: "no-change", base: f.base },
    }),
  ).toEqual({ kind: "no-change", base: f.base });
});

test("a changed retry cannot overwrite the published branch", async () => {
  const f = await fixture();
  const first = await f.publisher.publish(f.input);
  if (f.input.result.kind !== "patch") throw new Error("Expected patch");
  const bytes = Buffer.from(
    Buffer.from(f.input.result.patch, "base64")
      .toString()
      .replace("+after", "+different"),
  );
  await expect(
    f.publisher.publish({
      ...f.input,
      result: {
        ...f.input.result,
        patch: bytes.toString("base64"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }),
  ).rejects.toThrow("branch conflicts");
  expect(await f.publisher.publish(f.input)).toEqual(first);
});

test("publication cannot fast-forward an existing job branch", async () => {
  const f = await fixture();
  const branch = `station/${createHash("sha256").update(f.input.jobId).digest("hex")}`;
  await git(f.bare, "update-ref", `refs/heads/${branch}`, f.base);
  await expect(f.publisher.publish(f.input)).rejects.toThrow(
    "branch conflicts",
  );
  expect(await git(f.bare, "rev-parse", branch)).toBe(f.base);
  expect(f.pulls).toEqual([]);
});

test("creation-only publication rejects a ref created during receive", async () => {
  const f = await fixture();
  const branch = `station/${createHash("sha256").update(f.input.jobId).digest("hex").slice(0, 12)}`;
  await writeFile(
    join(f.bare, "hooks", "pre-receive"),
    `#!/bin/sh\nunset GIT_QUARANTINE_PATH\ngit update-ref refs/heads/${branch} ${f.base}\n`,
    { mode: 0o755 },
  );
  await expect(f.publisher.publish(f.input)).rejects.toThrow();
  expect(await git(f.bare, "rev-parse", branch)).toBe(f.base);
  expect(f.pulls).toEqual([]);
});

test("publication resumes the same signed branch after the PR endpoint fails", async () => {
  const f = await fixture();
  f.failure.nextCreate = true;
  await expect(f.publisher.publishResult(f.input)).rejects.toThrow("HTTP 503");
  const before = await git(
    f.bare,
    "for-each-ref",
    "--format=%(objectname)",
    "refs/heads/station/",
  );
  const result = await f.publisher.publishResult(f.input);
  expect(result.kind).toBe("published");
  if (result.kind !== "published") throw new Error("Expected publication");
  expect(result.commit).toBe(before);
  expect(f.pulls).toHaveLength(1);
  expect(f.pulls[0]).toMatchObject({
    html_url: result.url,
    head: result.branch,
  });
});

test("current push permission is required even after a successful publication", async () => {
  const f = await fixture();
  const first = await f.publisher.publishResult(f.input);
  f.failure.push = false;
  expect(await f.publisher.publishResult(f.input)).toMatchObject({
    kind: "review",
    base: f.base,
  });
  expect(f.pulls).toHaveLength(1);
  if (first.kind !== "published") throw new Error("Expected publication");
  expect(await git(f.bare, "rev-parse", first.branch)).toBe(first.commit);
});

test("read App identity cannot publish without an assigned machine", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    machine: async () => undefined,
  });
  expect(await publisher.publishResult(f.input)).toMatchObject({
    kind: "review",
    patch: f.input.result.kind === "patch" ? f.input.result.patch : "",
  });
  expect(f.pulls).toEqual([]);
  expect(
    await git(
      f.bare,
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/station/",
    ),
  ).toBe("");
});

test("unavailable machine credentials retain the patch for review", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    machine: async () => {
      throw new Error("Token unavailable");
    },
  });
  expect(await publisher.publishResult(f.input)).toMatchObject({
    kind: "review",
    base: f.base,
  });
  expect(f.pulls).toEqual([]);
});

test("push denial leaves only the unchanged default branch", async () => {
  const f = await fixture();
  f.failure.push = false;
  expect(await f.publisher.publishResult(f.input)).toMatchObject({
    kind: "review",
  });
  expect(
    await git(
      f.bare,
      "for-each-ref",
      "--format=%(refname):%(objectname)",
      "refs/heads/",
    ),
  ).toBe(`refs/heads/main:${f.base}`);
  expect(f.pulls).toEqual([]);
});

test("a lost PR response recovers the single accepted PR", async () => {
  const f = await fixture();
  f.failure.acceptedCreate = true;
  const result = await f.publisher.publishResult(f.input);
  expect(result.kind).toBe("published");
  expect(await f.publisher.publishResult(f.input)).toEqual(result);
  expect(f.pulls).toHaveLength(1);
});

test("snapshot prefers the machine rather than requesting a read App token", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    identity: async () => {
      throw new Error("Must use machine");
    },
  });
  expect(
    (
      await publisher.snapshot({
        agentId: "bot",
        repository: "owner/repo",
        ref: "main",
      })
    ).base,
  ).toBe(f.base);
});

test("snapshot falls back to the read App when no machine is assigned", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    machine: async () => undefined,
  });
  expect(
    (
      await publisher.snapshot({
        agentId: "bot",
        repository: "owner/repo",
        ref: "main",
      })
    ).base,
  ).toBe(f.base);
});

test("snapshot fails when neither machine nor read App identity exists", async () => {
  const f = await fixture();
  const publisher = makeStationGit({
    ...f.options,
    machine: async () => undefined,
    identity: async () => {
      throw new Error("No assigned GitHub identity");
    },
  });
  await expect(
    publisher.snapshot({
      agentId: "bot",
      repository: "owner/repo",
      ref: "main",
    }),
  ).rejects.toThrow("No assigned GitHub identity");
});

test("publication refuses a job branch that GitHub reports as default", async () => {
  const f = await fixture();
  f.failure.defaultBranch = `station/${createHash("sha256").update(f.input.jobId).digest("hex")}`;
  expect(await f.publisher.publishResult(f.input)).toMatchObject({
    kind: "review",
  });
  expect(f.pulls).toEqual([]);
  expect(await git(f.bare, "rev-parse", "main")).toBe(f.base);
});

test("a digest-valid patch that cannot apply leaves no publication branch", async () => {
  const f = await fixture();
  const bytes = Buffer.from("not a git patch\n");
  await expect(
    f.publisher.publish({
      ...f.input,
      result: {
        kind: "patch",
        base: f.base,
        patch: bytes.toString("base64"),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }),
  ).rejects.toThrow();
  expect(
    await git(
      f.bare,
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads/station/",
    ),
  ).toBe("");
  expect(f.pulls).toEqual([]);
});
