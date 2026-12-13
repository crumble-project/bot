import { createHash } from "node:crypto";
import {
  constants,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { copyFile, mkdir, rename, rm, truncate } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  BASE_ENV,
  GUEST_CONTRACT,
  GUEST_CONTRACT_MARKER,
  PACKAGES_PROFILE,
} from "../../workspace-image/guest";

export const TEMPLATE_MANIFEST = "crumble-template.json";

export const TEMPLATE_DISK = "root.raw";

export const ROOT_DISK_BYTES = 16 * 2 ** 30;

export const BOOT_COMMANDS = [
  "bash",
  "chmod",
  "flock",
  "git",
  "mount",
  "sync",
  "update-ca-certificates",
];

export const GUEST_ENV = {
  PATH: [
    "/usr/local/bin",
    "/root/.nix-profile/bin",
    `${PACKAGES_PROFILE}/bin`,
    "/nix/var/nix/profiles/default/bin",
    "/run/wrappers/bin",
    "/run/current-system/sw/bin",
  ].join(":"),
  HOME: "/root",
  LANG: "C.UTF-8",
  LOCALE_ARCHIVE: "/run/current-system/sw/lib/locale/locale-archive",
  SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  NIX_SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  ...BASE_ENV,
} satisfies Record<string, string>;

const SYSTEMS: Partial<Record<NodeJS.Architecture, string>> = {
  arm64: "aarch64-linux",
  x64: "x86_64-linux",
};

export function guestSystem(arch: NodeJS.Architecture = process.arch) {
  const system = SYSTEMS[arch];

  if (!system) {
    throw new Error(`Workspaces need an arm64 or x64 server, not ${arch}`);
  }

  return system;
}

const STORE_PATH = /^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9+._?=-]+$/;

const manifest = z.object({
  contract: z.number().int(),
  system: z.string(),
  toplevel: z.string().regex(STORE_PATH),
});

export type BuiltTemplate = {
  disk: string;
  toplevel: string;
};

export function loadTemplate(
  directory: string,
  arch: NodeJS.Architecture = process.arch,
): BuiltTemplate {
  const fail = (reason: string): never => {
    throw new Error(
      `${directory} is not a usable workspace template: ${reason}`,
    );
  };

  if (!path.isAbsolute(directory)) {
    fail("the path must be absolute");
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(
      readFileSync(path.join(directory, TEMPLATE_MANIFEST), "utf8"),
    );
  } catch (error) {
    return fail(`${TEMPLATE_MANIFEST} is unreadable (${String(error)})`);
  }

  const result = manifest.safeParse(parsed);

  if (!result.success) {
    return fail(`${TEMPLATE_MANIFEST} is malformed`);
  }

  const { contract, system, toplevel } = result.data;

  if (contract !== GUEST_CONTRACT) {
    fail(
      `it promises guest contract ${contract}, but this server needs ${GUEST_CONTRACT}`,
    );
  }

  if (system !== SYSTEMS[arch]) {
    fail(`it is built for ${system}, but this server runs ${arch} guests`);
  }

  let disk: string;

  try {
    disk = realpathSync(path.join(directory, TEMPLATE_DISK));
  } catch {
    return fail(`${TEMPLATE_DISK} is missing`);
  }

  const info = statSync(disk);

  if (!info.isFile() || info.size === 0) {
    fail(`${TEMPLATE_DISK} is not a disk image file`);
  }

  if (info.size > ROOT_DISK_BYTES) {
    fail(
      `${TEMPLATE_DISK} is larger than the ${ROOT_DISK_BYTES / 2 ** 30} GiB root disk`,
    );
  }

  return { disk, toplevel };
}

export function templateSourceHash(source: string) {
  const hash = createHash("sha256");

  const walk = (relative: string) => {
    const entries = readdirSync(path.join(source, relative), {
      withFileTypes: true,
    }).toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const file = path.posix.join(relative, entry.name);

      if (entry.name.startsWith(".")) {
        continue;
      }

      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile() && !entry.name.endsWith(".ts")) {
        const full = path.join(source, file);
        const executable = (statSync(full).mode & 0o111) !== 0;

        hash.update(`${file}\0${executable ? "x" : "-"}\0`);
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };

  walk("");

  return hash.digest("hex").slice(0, 32);
}

export function rootDiskPath(directory: string, name: string) {
  return path.join(directory, `${name}.raw`);
}

export async function createRootDisk(template: BuiltTemplate, disk: string) {
  const partial = `${disk}.partial`;

  await mkdir(path.dirname(disk), { recursive: true, mode: 0o700 });
  await rm(partial, { force: true });

  try {
    await copyFile(template.disk, partial, constants.COPYFILE_FICLONE);
    await truncate(partial, ROOT_DISK_BYTES);
    await rename(partial, disk);
  } finally {
    await rm(partial, { force: true });
  }
}

export async function removeRootDisk(disk: string) {
  await rm(disk, { force: true });
}

export type GuestExec = (
  command: string,
  args: ReadonlyArray<string>,
) => Promise<{ ok: boolean; stdout: string }>;

const SYSTEM_BIN = "/nix/var/nix/profiles/system/sw/bin";

const ACTIVATED = "test -e /run/current-system && test -e /bin/sh";

export type ReadinessOptions = {
  timeoutMs?: number;
  intervalMs?: number;
};

export async function awaitGuest(
  exec: GuestExec,
  { timeoutMs = 60_000, intervalMs = 25 }: ReadinessOptions = {},
) {
  const deadline = Date.now() + timeoutMs;

  while (
    !(await exec(`${SYSTEM_BIN}/sh`, ["-c", ACTIVATED]).catch(() => undefined))
      ?.ok
  ) {
    if (Date.now() >= deadline) {
      throw new Error(`NixOS did not activate within ${timeoutMs / 1000}s`);
    }

    await Bun.sleep(intervalMs);
  }

  const marker = await exec(`${SYSTEM_BIN}/cat`, [GUEST_CONTRACT_MARKER]);
  const contract = guestContract(marker.ok ? marker.stdout : "");

  if (contract !== GUEST_CONTRACT) {
    throw new Error(
      `The guest does not keep Crumble's contract ${GUEST_CONTRACT} (${GUEST_CONTRACT_MARKER} says ${contract ?? "nothing"})`,
    );
  }

  const missing = await exec("/bin/sh", [
    "-c",
    `for c in ${BOOT_COMMANDS.join(" ")}; do command -v "$c" >/dev/null || echo "$c"; done`,
  ]);

  const absent = missing.stdout.split(/\s+/).filter(Boolean);

  if (!missing.ok || absent.length) {
    throw new Error(
      `The guest lacks commands Crumble needs: ${absent.join(", ") || "the check failed"}`,
    );
  }
}

function guestContract(text: string): number | undefined {
  try {
    return z.object({ contract: z.number().int() }).safeParse(JSON.parse(text))
      .data?.contract;
  } catch {
    return undefined;
  }
}
