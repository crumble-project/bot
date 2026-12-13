import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  GUEST_CONTRACT,
  GUEST_CONTRACT_MARKER,
  TEMPLATE_SOURCE,
} from "../../workspace-image/guest";
import { bundledTemplate } from "./template-builder";
import {
  ROOT_DISK_BYTES,
  awaitGuest,
  createRootDisk,
  loadTemplate,
  rootDiskPath,
  templateSourceHash,
} from "./workspace-template";
import type { GuestExec } from "./workspace-template";

const TOPLEVEL =
  "/nix/store/asz0kj70150a3ksnidk306kryhyigiy5-nixos-system-unnamed-26.11.20261212.ff8c166";

const dirs: Array<string> = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const scratch = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crumble-template-test-"));

  dirs.push(dir);

  return dir;
};

function writeTemplate(
  dir: string,
  manifest: object = {
    contract: GUEST_CONTRACT,
    system: "aarch64-linux",
    toplevel: TOPLEVEL,
  },
  disk: string | null = "ext4 bytes",
) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "crumble-template.json"),
    JSON.stringify(manifest),
  );

  if (disk !== null) {
    writeFileSync(path.join(dir, "root.raw"), disk);
  }

  return dir;
}

const templateDir = (manifest?: object, disk?: string | null) =>
  writeTemplate(scratch(), manifest, disk);

describe("loading a built workspace template", () => {
  test("a built template names its root disk and system", () => {
    const dir = templateDir();

    expect(loadTemplate(dir, "arm64")).toEqual({
      disk: realpathSync(path.join(dir, "root.raw")),
      toplevel: TOPLEVEL,
    });
  });

  test("a relative path is refused", () => {
    expect(() => loadTemplate("result", "arm64")).toThrow(
      "the path must be absolute",
    );
  });

  test("a template for another architecture is refused", () => {
    expect(() => loadTemplate(templateDir(), "x64")).toThrow(
      "built for aarch64-linux, but this server runs x64 guests",
    );
  });

  test("a template that promises another guest contract is refused", () => {
    const dir = templateDir({
      contract: GUEST_CONTRACT + 1,
      system: "aarch64-linux",
      toplevel: TOPLEVEL,
    });

    expect(() => loadTemplate(dir, "arm64")).toThrow(
      `this server needs ${GUEST_CONTRACT}`,
    );
  });

  test("a system path that is not a Nix store path is refused", () => {
    for (const toplevel of [
      "/bin/sh",
      `${TOPLEVEL}; reboot`,
      "/nix/store/../../etc/passwd",
    ]) {
      const dir = templateDir({
        contract: GUEST_CONTRACT,
        system: "aarch64-linux",
        toplevel,
      });

      expect(() => loadTemplate(dir, "arm64")).toThrow("is malformed");
    }
  });

  test("a template without its root disk is refused", () => {
    expect(() => loadTemplate(templateDir(undefined, null), "arm64")).toThrow(
      "root.raw is missing",
    );
  });

  test("an empty root disk is refused", () => {
    expect(() => loadTemplate(templateDir(undefined, ""), "arm64")).toThrow(
      "root.raw is not a disk image file",
    );
  });
});

describe("the template's source hash", () => {
  const copy = () => {
    const dir = scratch();

    cpSync(TEMPLATE_SOURCE, dir, { recursive: true });

    return dir;
  };

  test("changes when a file the build reads changes", () => {
    const dir = copy();
    const before = templateSourceHash(dir);

    writeFileSync(
      path.join(dir, "workspace.nix"),
      `${readFileSync(path.join(dir, "workspace.nix"), "utf8")}\n# changed\n`,
    );

    expect(templateSourceHash(dir)).not.toBe(before);
  });

  test("changes when a script loses its executable bit", () => {
    const dir = copy();
    const before = templateSourceHash(dir);

    chmodSync(path.join(dir, "desktop", "desktop-start.sh"), 0o644);

    expect(templateSourceHash(dir)).not.toBe(before);
  });

  test("ignores the server's TypeScript and hidden files", () => {
    const dir = copy();
    const before = templateSourceHash(dir);

    writeFileSync(path.join(dir, "guest.ts"), "export {};\n");
    writeFileSync(path.join(dir, "desktop", ".DS_Store"), "finder");

    expect(templateSourceHash(dir)).toBe(before);
  });
});

test("a template already built for this source is used without building", async () => {
  const cacheDir = scratch();
  const hash = templateSourceHash(TEMPLATE_SOURCE);
  const system = process.arch === "arm64" ? "aarch64-linux" : "x86_64-linux";

  writeTemplate(path.join(cacheDir, hash), {
    contract: GUEST_CONTRACT,
    system,
    toplevel: TOPLEVEL,
  });

  const template = bundledTemplate({
    source: TEMPLATE_SOURCE,
    cacheDir,
    builderName: "unused",
  });

  expect(template.id).toBe(`template:${hash}`);
  expect((await template.built()).toplevel).toBe(TOPLEVEL);
});

const head = (file: string) => Bun.file(file).slice(0, 10).text();

describe("a bot's private root disk", () => {
  test("starts as the template's bytes and is sized to the root disk", async () => {
    const template = loadTemplate(templateDir(), "arm64");
    const disk = rootDiskPath(scratch(), "crumble-bot");

    await createRootDisk(template, disk);

    expect(await head(disk)).toBe("ext4 bytes");
    expect((await stat(disk)).size).toBe(ROOT_DISK_BYTES);
  });

  test("writes to a bot's disk leave the template and other bots untouched", async () => {
    const template = loadTemplate(templateDir(), "arm64");
    const disks = scratch();
    const mine = rootDiskPath(disks, "crumble-a");
    const theirs = rootDiskPath(disks, "crumble-b");

    await createRootDisk(template, mine);
    await createRootDisk(template, theirs);
    await writeFile(mine, "changed");

    expect(readFileSync(template.disk, "utf8")).toBe("ext4 bytes");
    expect(await head(theirs)).toBe("ext4 bytes");
  });

  test("recreating a disk starts over from the template", async () => {
    const template = loadTemplate(templateDir(), "arm64");
    const disk = rootDiskPath(scratch(), "crumble-bot");

    await createRootDisk(template, disk);
    await writeFile(disk, "drifted!!!");
    await createRootDisk(template, disk);

    expect(await head(disk)).toBe("ext4 bytes");
  });
});

const SYSTEM_SH = "/nix/var/nix/profiles/system/sw/bin/sh";
const SYSTEM_CAT = "/nix/var/nix/profiles/system/sw/bin/cat";

function guest({
  activatesAfter = 0,
  marker = JSON.stringify({ contract: GUEST_CONTRACT }),
  missing = [] as Array<string>,
} = {}): GuestExec {
  let polls = 0;

  return async (command, args) => {
    if (command === SYSTEM_SH) {
      polls += 1;

      return { ok: polls > activatesAfter, stdout: "" };
    }

    if (command === SYSTEM_CAT && args[0] === GUEST_CONTRACT_MARKER) {
      return { ok: true, stdout: marker };
    }

    if (command === "/bin/sh" && polls > activatesAfter) {
      return { ok: true, stdout: missing.join("\n") };
    }

    throw new Error(`${command} does not exist yet`);
  };
}

describe("waiting for the guest", () => {
  test("waits until NixOS has activated its system", async () => {
    await awaitGuest(guest({ activatesAfter: 3 }), { intervalMs: 1 });
  });

  test("gives up when the system never activates", async () => {
    await expect(
      awaitGuest(guest({ activatesAfter: Infinity }), {
        timeoutMs: 20,
        intervalMs: 1,
      }),
    ).rejects.toThrow("NixOS did not activate");
  });

  test("refuses a guest without Crumble's contract marker", async () => {
    await expect(awaitGuest(guest({ marker: "" }))).rejects.toThrow(
      "does not keep Crumble's contract",
    );
  });

  test("refuses a guest that keeps another contract", async () => {
    await expect(
      awaitGuest(guest({ marker: JSON.stringify({ contract: 99 }) })),
    ).rejects.toThrow("says 99");
  });

  test("names the commands the guest lacks", async () => {
    await expect(
      awaitGuest(guest({ missing: ["update-ca-certificates"] })),
    ).rejects.toThrow("lacks commands Crumble needs: update-ca-certificates");
  });
});

test("the template promises the guest contract this server checks", () => {
  const flake = readFileSync(path.join(TEMPLATE_SOURCE, "flake.nix"), "utf8");

  expect(/\bcontract = (\d+);/.exec(flake)?.[1]).toBe(String(GUEST_CONTRACT));
});
