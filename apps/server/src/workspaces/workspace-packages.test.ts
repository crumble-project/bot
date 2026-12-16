import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { APPLY_PACKAGES, PACKAGES_APPLIED } from "../../workspace-image/guest";
import {
  MAX_PACKAGES,
  WorkspacePackages,
  workspacePackagesExtension,
} from "./workspace-packages";
import { FileError } from "./workspace-env";
import type { WorkspaceEnv } from "./workspace-env";
import type { ConversationId } from "../chat-log/records";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const dataDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crumble-packages-"));

  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
};

function guest(nixpkgs = ["git", "jq", "python3Packages.requests", "ripgrep"]) {
  const state = { applied: undefined as string | undefined, runs: 0 };

  const env = {
    exec: async (
      command: string | ReadonlyArray<string>,
      options: { onOutput?: (text: string) => void } | undefined,
    ) => {
      state.runs += 1;
      const [shell, flag, script, , wanted = ""] = command;

      if (shell !== "/bin/sh" || flag !== "-c" || script !== APPLY_PACKAGES) {
        throw new Error(`unexpected command ${String(command)}`);
      }

      const missing = (JSON.parse(wanted) as Array<string>).filter(
        (name) => !nixpkgs.includes(name),
      );

      if (missing.length) {
        options?.onOutput?.(
          `error: crumble: ${missing[0]} is not a package in the workspace's nixpkgs\n`,
        );

        return { ok: true, value: { exitCode: 1 } };
      }

      state.applied = wanted;

      return { ok: true, value: { exitCode: 0 } };
    },
    readTextFile: async (file: string) =>
      file === PACKAGES_APPLIED && state.applied !== undefined
        ? { ok: true, value: state.applied }
        : { ok: false, error: new FileError("not_found", file, file) },
  };

  return { env: env as unknown as WorkspaceEnv, state };
}

function tool(packages: WorkspacePackages, env: WorkspaceEnv) {
  const extension = workspacePackagesExtension("bot", packages);
  const workspacePackages = extension.tools![0]!;

  return async (args: { packages?: Array<string> }) => {
    const result = await workspacePackages.execute(
      args,
      { env, conversationId: 1 as ConversationId, callId: "call-1" },
      BACKGROUND_CONTEXT,
    );
    const first = result.output?.[0];

    return first?.type === "text" ? first.text : "";
  };
}

test("a declared set is installed in the workspace and kept by the server across restarts", async () => {
  const dir = dataDir();
  const { env, state } = guest();

  const reply = await tool(
    new WorkspacePackages(dir),
    env,
  )({ packages: ["ripgrep", "jq", "ripgrep"] });

  expect(reply).toBe("Installed. Declared packages: jq, ripgrep.");
  expect(state.applied).toBe('["jq","ripgrep"]');
  expect(await new WorkspacePackages(dir).declared("bot")).toEqual([
    "jq",
    "ripgrep",
  ]);
});

test("names that could be Nix code, flags, or paths are refused before the workspace runs anything", async () => {
  const packages = new WorkspacePackages(dataDir());
  const { env, state } = guest();
  const set = tool(packages, env);

  for (const name of [
    "--option",
    "./evil.nix",
    "/nix/store/x",
    "pkgs; builtins.exec",
    "${builtins.readFile /etc/shadow}",
    "rip grep",
    "github:owner/repo#pkg",
    "a.b.c.d.e",
  ]) {
    await expect(set({ packages: [name] })).rejects.toThrow(
      /not a package name.*Nothing changed/s,
    );
  }

  expect(state.runs).toBe(0);
  expect(await packages.declared("bot")).toBeUndefined();
});

test("a set over the limit is refused", async () => {
  const { env, state } = guest();
  const names = Array.from(
    { length: MAX_PACKAGES + 1 },
    (_, index) => `p${index}`,
  );

  await expect(
    new WorkspacePackages(dataDir()).set(env, "bot", names, BACKGROUND_CONTEXT),
  ).rejects.toThrow(`at most ${MAX_PACKAGES} packages`);
  expect(state.runs).toBe(0);
});

test("a set that does not build keeps the previous declaration and shows the build error", async () => {
  const packages = new WorkspacePackages(dataDir());
  const { env, state } = guest();
  const set = tool(packages, env);

  await set({ packages: ["git"] });

  await expect(set({ packages: ["git", "nope"] })).rejects.toThrow(
    /keeps its previous packages[\s\S]*nope is not a package/,
  );
  expect(await packages.declared("bot")).toEqual(["git"]);
  expect(state.applied).toBe('["git"]');
});

test("an empty set removes every declared package", async () => {
  const packages = new WorkspacePackages(dataDir());
  const { env, state } = guest();
  const set = tool(packages, env);

  await set({ packages: ["git"] });

  expect(await set({ packages: [] })).toBe(
    "Installed. Declared packages: none.",
  );
  expect(state.applied).toBe("[]");
  expect(await packages.declared("bot")).toEqual([]);
});

test("asking for the set tells the bot when the workspace could not install it", async () => {
  const dir = dataDir();
  const { env } = guest();

  await tool(new WorkspacePackages(dir), env)({ packages: ["git"] });

  expect(await tool(new WorkspacePackages(dir), env)({})).toBe(
    "Declared packages: git. The workspace has them installed.",
  );

  const fresh = guest().env;

  expect(await tool(new WorkspacePackages(dir), fresh)({})).toMatch(
    /^Declared packages: git\. The workspace has none of them installed: .*Call workspace_packages with the set to try again\.$/,
  );
});

test("a bot that never declared packages gets no boot step", async () => {
  expect(await new WorkspacePackages(dataDir()).bootCommands("bot")).toEqual(
    [],
  );
});

test("an unreadable declaration does not stop the workspace from booting", async () => {
  const dir = dataDir();

  mkdirSync(path.join(dir, "workspace-packages"));
  writeFileSync(path.join(dir, "workspace-packages", "bot.json"), "{");

  expect(await new WorkspacePackages(dir).bootCommands("bot")).toEqual([]);
});

test("the boot step hands the declared set to the guest's script as one shell word, as an optional step", async () => {
  const packages = new WorkspacePackages(dataDir());

  await packages.set(
    guest().env,
    "bot",
    ["python3Packages.requests", "git"],
    BACKGROUND_CONTEXT,
  );

  const [step] = await packages.bootCommands("bot");

  expect(step?.optional).toBe(true);

  const words = Bun.spawnSync([
    "/bin/sh",
    "-c",
    `set -- ${step!.command}; for word; do printf '%s\\0' "$word"; done`,
  ])
    .stdout.toString()
    .split("\0")
    .slice(0, -1);

  expect(words).toEqual([
    "/bin/sh",
    "-c",
    APPLY_PACKAGES,
    "crumble-packages",
    '["git","python3Packages.requests"]',
  ]);
});

test("a deleted bot's declaration is gone", async () => {
  const packages = new WorkspacePackages(dataDir());

  await packages.set(guest().env, "bot", ["git"], BACKGROUND_CONTEXT);
  await packages.remove("bot");

  expect(await packages.declared("bot")).toBeUndefined();
});

test("another bot's declaration can't be named", async () => {
  await expect(
    new WorkspacePackages(dataDir()).declared("../other"),
  ).rejects.toThrow("Invalid agent id");
});
