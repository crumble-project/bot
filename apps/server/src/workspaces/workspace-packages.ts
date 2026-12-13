import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { z } from "zod";
import { APPLY_PACKAGES, PACKAGES_APPLIED } from "../../workspace-image/guest";
import { WORKSPACE_PACKAGES_TOOL } from "../contract/tools";
import { assertAgentId } from "./machine-workspaces";
import type { GuestCommand } from "./machine-workspaces";

export const MAX_PACKAGES = 64;

const ATTRIBUTE_PATH =
  /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*){0,3}$/;

const packageName = z.string().max(100).regex(ATTRIBUTE_PATH);

const declaration = z.object({ packages: z.array(packageName) });

const APPLY_TIMEOUT_SECONDS = 1300;

const OUTPUT_LINES = 30;

export function packageSet(names: ReadonlyArray<string>): Array<string> {
  const invalid = names.filter((name) => !packageName.safeParse(name).success);

  if (invalid.length) {
    throw new Error(
      `${invalid.map((name) => JSON.stringify(name)).join(", ")} ${invalid.length > 1 ? "are not package names" : "is not a package name"}. Use nixpkgs attribute names, such as ripgrep or python3Packages.requests. Nothing changed.`,
    );
  }

  const unique = [...new Set(names)].toSorted();

  if (unique.length > MAX_PACKAGES) {
    throw new Error(
      `A workspace keeps at most ${MAX_PACKAGES} packages; this set has ${unique.length}. Nothing changed.`,
    );
  }

  return unique;
}

export class WorkspacePackages {
  private readonly dir: string;
  private readonly changes = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "workspace-packages");
  }

  async declared(agentId: string): Promise<Array<string> | undefined> {
    const file = Bun.file(this.file(agentId));

    if (!(await file.exists())) {
      return undefined;
    }

    return declaration.parse(await file.json()).packages;
  }

  async bootCommands(agentId: string): Promise<Array<GuestCommand>> {
    const packages = await this.declared(agentId).catch(() => undefined);

    return packages
      ? [
          {
            step: "Installing the bot's declared packages",
            command: applyCommand(packages),
            optional: true,
          },
        ]
      : [];
  }

  async set(
    env: ExecutionEnv,
    agentId: string,
    names: ReadonlyArray<string>,
    context: Context,
  ) {
    const packages = packageSet(names);

    return this.exclusive(agentId, async () => {
      await applyIn(env, packages, context);
      await this.write(agentId, packages);

      return packages;
    });
  }

  async remove(agentId: string) {
    await rm(this.file(agentId), { force: true });
  }

  private file(agentId: string) {
    assertAgentId(agentId);

    return path.join(this.dir, `${agentId}.json`);
  }

  private async write(agentId: string, packages: Array<string>) {
    const file = this.file(agentId);
    const partial = `${file}.partial`;

    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(partial, JSON.stringify({ packages }));
    await rename(partial, file);
  }

  private exclusive<A>(agentId: string, change: () => Promise<A>) {
    const next = (this.changes.get(agentId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(change);

    this.changes.set(agentId, next);

    return next.finally(() => {
      if (this.changes.get(agentId) === next) {
        this.changes.delete(agentId);
      }
    });
  }
}

const applyArgs = (packages: Array<string>) => [
  "/bin/sh",
  "-c",
  APPLY_PACKAGES,
  "crumble-packages",
  JSON.stringify(packages),
];

function applyCommand(packages: Array<string>) {
  return applyArgs(packages)
    .map((word) => `'${word.replaceAll("'", `'\\''`)}'`)
    .join(" ");
}

async function applyIn(
  env: ExecutionEnv,
  packages: Array<string>,
  context: Context,
) {
  let output = "";

  const result = await env.exec(
    applyArgs(packages),
    {
      timeout: APPLY_TIMEOUT_SECONDS,
      onOutput: (text) => (output += text),
    },
    context,
  );

  if (!result.ok) {
    throw new Error(
      `Installing the packages did not finish: ${result.error.message}. The workspace keeps its previous packages.`,
    );
  }

  if (result.value.exitCode !== 0) {
    const tail = output.trim().split("\n").slice(-OUTPUT_LINES).join("\n");

    throw new Error(
      `The packages did not build, so the workspace keeps its previous packages and nothing changed:\n${tail}`,
    );
  }
}

async function appliedIn(env: ExecutionEnv, context: Context) {
  const read = await env.readTextFile(PACKAGES_APPLIED, context);

  if (!read.ok) {
    return undefined;
  }

  try {
    return z.array(z.string()).parse(JSON.parse(read.value));
  } catch {
    return undefined;
  }
}

const list = (packages: ReadonlyArray<string>) =>
  packages.length ? packages.join(", ") : "none";

async function describe(
  packages: WorkspacePackages,
  agentId: string,
  env: ExecutionEnv,
  context: Context,
) {
  const declared = (await packages.declared(agentId)) ?? [];
  const applied = await appliedIn(env, context);
  const installed =
    applied !== undefined && applied.join() === declared.join()
      ? "The workspace has them installed."
      : `The workspace has ${applied ? list(applied) : "none of them"} installed: it could not install the set when it last started. Call ${WORKSPACE_PACKAGES_TOOL} with the set to try again.`;

  return `Declared packages: ${list(declared)}. ${declared.length || applied?.length ? installed : ""}`.trim();
}

export function workspacePackagesExtension(
  agentId: string,
  packages: WorkspacePackages,
) {
  return defineExtension({
    name: "workspace-packages",
    tools: [
      defineTool({
        name: WORKSPACE_PACKAGES_TOOL,
        description:
          "Show or change the packages your workspace keeps installed. Declared packages come from the workspace's pinned nixpkgs, are on PATH in every command, and are installed again whenever the workspace gets a fresh system, such as after a server update. " +
          "Without packages, shows the declared set. With packages, replaces the whole set with the nixpkgs attribute names you give, such as ripgrep or python3Packages.requests, and installs it now without restarting the workspace; pass [] to remove them all. " +
          "A set that fails to build changes nothing. Call it with the current set to install it again.",
        parameters: Type.Object({
          packages: Type.Optional(
            Type.Array(Type.String({ maxLength: 100 }), {
              maxItems: MAX_PACKAGES,
            }),
          ),
        }),
        callers: ["model"],
        replay: "safe",
        execute: async (args, api, context) => {
          const env = api.env;

          if (!env) {
            throw new Error(
              "Declared packages need a workspace, and this server has none.",
            );
          }

          const text = args.packages
            ? `Installed. Declared packages: ${list(await packages.set(env, agentId, args.packages, context))}.`
            : await describe(packages, agentId, env, context);

          return { output: [{ type: "text" as const, text }] };
        },
      }),
    ],
  });
}
