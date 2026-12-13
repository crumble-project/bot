import {
  mkdir,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Sandbox } from "microsandbox";
import type { MountBuilder, NetworkBuilder } from "microsandbox";
import { z } from "zod";
import { TCP_THROUGH_PROXY } from "./microsandbox-network";
import { startWorkspaceProxy } from "./workspace-proxy";
import {
  ROOT_DISK_BYTES,
  TEMPLATE_DISK,
  TEMPLATE_MANIFEST,
  guestSystem,
  loadTemplate,
  templateSourceHash,
} from "./workspace-template";
import type { BuiltTemplate } from "./workspace-template";

export const BUILDER_IMAGE = "nixos/nix:2.31.2";

const BUILDER_CPUS = 4;
const BUILDER_MEMORY_MIB = 4096;
const BUILDER_DISK_MIB = 40 * 1024;
const STOP_TIMEOUT_MS = 10_000;
const DISK_SIZE = "root.size";

export type TemplateSource = {
  readonly id: string;
  built(): Promise<BuiltTemplate>;
};

export function prebuiltTemplate(directory: string): TemplateSource {
  const template = loadTemplate(directory);

  return {
    id: template.toplevel,
    built: async () => template,
  };
}

export type TemplateBuilderOptions = {
  source: string;
  cacheDir: string;
  builderName: string;
  log?: (message: string) => void;
};

const builds = new Map<string, Promise<BuiltTemplate>>();

export function bundledTemplate(
  options: TemplateBuilderOptions,
): TemplateSource {
  const hash = templateSourceHash(options.source);
  const output = path.join(options.cacheDir, hash);

  return {
    id: `template:${hash}`,
    built: () => {
      let build = builds.get(output);

      if (!build) {
        build = buildOnce(options, output).finally(() => builds.delete(output));
        builds.set(output, build);
      }

      return build;
    },
  };
}

async function buildOnce(
  options: TemplateBuilderOptions,
  output: string,
): Promise<BuiltTemplate> {
  const existing = tryLoad(output);

  if (existing) {
    return existing;
  }

  const staging = path.join(options.cacheDir, "staging");

  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });

  const disk = path.join(staging, TEMPLATE_DISK);

  await writeFile(disk, "");
  await truncate(disk, ROOT_DISK_BYTES);

  options.log?.(
    "Building the workspace template; the first build takes a few minutes",
  );

  const { builder, proxy } = await openBuilder(options, staging);

  try {
    const result = await builder.exec("/bin/sh", [
      "-c",
      buildScript(guestSystem()),
    ]);

    if (!result.success) {
      throw new Error(
        `Building the workspace template failed: ${tail(result.stderr() || result.stdout())}`,
      );
    }
  } finally {
    await builder.stopWithTimeout(STOP_TIMEOUT_MS).catch(() => builder.kill());
    await proxy.close();
  }

  const size = Number(await readFile(path.join(staging, DISK_SIZE), "utf8"));

  if (!Number.isSafeInteger(size) || size <= 0 || size > ROOT_DISK_BYTES) {
    throw new Error(`The template build reported a disk of ${size} bytes`);
  }

  await truncate(disk, size);
  await rm(path.join(staging, DISK_SIZE));
  await rm(output, { recursive: true, force: true });
  await rename(staging, output);

  return loadTemplate(output);
}

function tryLoad(directory: string) {
  try {
    return loadTemplate(directory);
  } catch {
    return undefined;
  }
}

export function buildScript(system: string) {
  return `set -eu
conf=/etc/nix/nix.conf
mkdir -p /etc/nix
grep -q '^experimental-features' "$conf" 2>/dev/null || echo 'experimental-features = nix-command flakes' >> "$conf"
rm -rf /tmp/template
cp -r /template /tmp/template
find /tmp/template -mindepth 1 -name '.*' -prune -exec rm -rf {} +
cd /tmp/template
out=$(nix build .#packages.${system}.default --no-link --print-out-paths --no-update-lock-file)
dd if="$out/${TEMPLATE_DISK}" of=/out/${TEMPLATE_DISK} bs=4M conv=notrunc,sparse status=none
stat -L -c %s "$out/${TEMPLATE_DISK}" > /out/${DISK_SIZE}
cp "$out/${TEMPLATE_MANIFEST}" /out/${TEMPLATE_MANIFEST}
sync`;
}

const builderRecord = z.object({
  source: z.string(),
  staging: z.string(),
  image: z.string(),
  proxyPort: z.number().int(),
});

type BuilderRecord = z.infer<typeof builderRecord>;

async function openBuilder(options: TemplateBuilderOptions, staging: string) {
  const recordPath = path.join(options.cacheDir, "builder.json");
  const recorded = await readFile(recordPath, "utf8")
    .then((text) => builderRecord.safeParse(JSON.parse(text)).data)
    .catch(() => undefined);

  if (
    recorded?.source === options.source &&
    recorded.staging === staging &&
    recorded.image === BUILDER_IMAGE
  ) {
    const proxy = await startWorkspaceProxy({ port: recorded.proxyPort }).catch(
      () => undefined,
    );
    const builder = proxy && (await resume(options.builderName));

    if (proxy && builder) {
      return { builder, proxy };
    }

    await proxy?.close();
  }

  const proxy = await startWorkspaceProxy({});

  try {
    const builder = await Sandbox.builder(options.builderName)
      .image(BUILDER_IMAGE)
      .rootDisk(BUILDER_DISK_MIB)
      .cpus(BUILDER_CPUS)
      .memory(BUILDER_MEMORY_MIB)
      .volume("/template", (mount: InstanceType<typeof MountBuilder>) =>
        mount.bind(options.source).readonly(),
      )
      .volume("/out", (mount: InstanceType<typeof MountBuilder>) =>
        mount.bind(staging),
      )
      .proxy((outbound) => outbound.httpConnect(proxy.address))
      .network((network: InstanceType<typeof NetworkBuilder>) =>
        network.policy(TCP_THROUGH_PROXY),
      )
      .replace()
      .create();

    const record: BuilderRecord = {
      source: options.source,
      staging,
      image: BUILDER_IMAGE,
      proxyPort: Number(proxy.address.split(":").at(-1)),
    };

    await writeFile(recordPath, JSON.stringify(record));

    return { builder, proxy };
  } catch (error) {
    await proxy.close();
    throw error;
  }
}

async function resume(name: string) {
  try {
    const handle = await Sandbox.get(name);

    if (handle.status !== "stopped" && handle.status !== "created") {
      await handle.stopWithTimeout(STOP_TIMEOUT_MS).catch(() => handle.kill());
    }

    return await (await Sandbox.get(name)).start();
  } catch {
    return undefined;
  }
}

const tail = (text: string) => text.trim().split("\n").slice(-20).join("\n");
