import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Effect } from "effect";
import {
  Sandbox,
  SandboxHandle,
  SandboxNotFoundError,
  Volume,
  VolumeNotFoundError,
} from "microsandbox";
import type { MountBuilder } from "microsandbox";
import {
  MicrosandboxWorkspaces,
  microsandboxWorkspacesFromEnv,
} from "./microsandbox-workspaces";
import type { MicrosandboxWorkspacesOptions } from "./microsandbox-workspaces";
import {
  DESKTOP_PROGRAMS,
  GUEST_CONTRACT,
  GUEST_PROGRAMS,
  WORKSPACE_PATH,
} from "../../workspace-image/guest";
import { prebuiltTemplate } from "./template-builder";
import type { WorkspaceEnv } from "./workspace-env";
import { rootDiskPath } from "./workspace-template";
import {
  VM_FIRST_BOOT_MS,
  VM_TESTS,
  vmDataDir,
  vmTemplate,
} from "../../test/fixtures/workspace-backends";

const namePrefix = `crumble-test-${process.pid}`;
const size = () => ({ cpus: 2, memoryMib: 4096 });

const TOPLEVEL =
  "/nix/store/asz0kj70150a3ksnidk306kryhyigiy5-nixos-system-unnamed-26.11";

const scratchDirs: Array<string> = [];

afterAll(() => {
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const scratch = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crumble-microsandbox-test-"));

  scratchDirs.push(dir);

  return dir;
};

function builtTemplate() {
  const dir = scratch();

  writeFileSync(path.join(dir, "root.raw"), "ext4");
  writeFileSync(
    path.join(dir, "crumble-template.json"),
    JSON.stringify({
      contract: GUEST_CONTRACT,
      system: process.arch === "arm64" ? "aarch64-linux" : "x86_64-linux",
      toplevel: TOPLEVEL,
    }),
  );

  return dir;
}

const backendOptions = () => ({
  namePrefix,
  size,
  dataDir: scratch(),
  templateCacheDir: scratch(),
});

async function sh(env: WorkspaceEnv, command: string) {
  let output = "";

  const result = await env.exec(
    command,
    { onOutput: (text) => (output += text) },
    BACKGROUND_CONTEXT,
  );

  assert(result.ok);

  return { exitCode: result.value.exitCode, output: output.trim() };
}

async function readText(env: WorkspaceEnv, file: string) {
  const result = await env.readTextFile(file, BACKGROUND_CONTEXT);

  assert(result.ok, result.ok ? "" : result.error.message);

  return result.value;
}

describe("workspace configuration", () => {
  test("workspaces are off unless CRUMBLE_WORKSPACES is 1", () => {
    for (const env of [{}, { CRUMBLE_WORKSPACES: "0" }])
      expect(
        microsandboxWorkspacesFromEnv(env, backendOptions()),
      ).toBeUndefined();
  });

  test("every bot boots the template, with the bot desktop", () => {
    const workspaces = microsandboxWorkspacesFromEnv(
      {
        CRUMBLE_WORKSPACES: "1",
        CRUMBLE_WORKSPACE_TEMPLATE: builtTemplate(),
      },
      backendOptions(),
    )!;

    expect(workspaces.desktop).toBe(true);
    expect(workspaces.imageFor("desk")).toBe(TOPLEVEL);
    expect(workspaces.imageFor("plain")).toBe(TOPLEVEL);
  });

  test("the bundled template is named by its source, before it is built", () => {
    const workspaces = microsandboxWorkspacesFromEnv(
      { CRUMBLE_WORKSPACES: "1" },
      backendOptions(),
    )!;

    expect(workspaces.imageFor("bot")).toMatch(/^template:[0-9a-f]{32}$/);
  });

  test("an unusable prebuilt template stops startup", () => {
    expect(() =>
      microsandboxWorkspacesFromEnv(
        { CRUMBLE_WORKSPACES: "1", CRUMBLE_WORKSPACE_TEMPLATE: scratch() },
        backendOptions(),
      ),
    ).toThrow("is not a usable workspace template");
  });

  test("agent ids cannot name another machine", () => {
    const workspaces = new MicrosandboxWorkspaces(
      prebuiltTemplate(builtTemplate()),
      { namePrefix, size, dataDir: scratch() },
    );

    for (const agentId of ["", "../other", "a/b", "x".repeat(65)])
      expect(() => workspaces.env(agentId)).toThrow("Invalid agent id");
  });
});

describe("removing a workspace", () => {
  const dataDir = scratch();
  const workspaces = new MicrosandboxWorkspaces(
    prebuiltTemplate(builtTemplate()),
    { namePrefix, size, dataDir },
  );

  const volume = `${namePrefix}-bot`;
  const machine = `${volume}.nixos`;
  const disk = rootDiskPath(path.join(dataDir, "workspace-disks"), machine);

  test("stops machines a dead server left running, then deletes them, the root disk, and the volume", async () => {
    const calls: string[] = [];

    const handle: SandboxHandle = Object.create(SandboxHandle.prototype, {
      status: { value: "running" },
      stopWithTimeout: { value: async () => void calls.push("stop") },
      kill: { value: async () => void calls.push("kill") },
    });

    mkdirSync(path.dirname(disk), { recursive: true });
    writeFileSync(disk, "root");
    spyOn(Sandbox, "get").mockResolvedValue(handle);
    spyOn(Sandbox, "remove").mockImplementation(
      async (each) => void calls.push(`remove ${each}`),
    );
    spyOn(Volume, "remove").mockImplementation(async (each) => {
      calls.push(`disk ${await Bun.file(disk).exists()}`);
      calls.push(`volume ${each}`);
    });

    await Effect.runPromise(workspaces.remove("bot"));

    expect(calls).toEqual([
      "stop",
      `remove ${machine}`,
      "stop",
      `remove ${volume}`,
      "disk false",
      `volume ${volume}`,
    ]);
    mock.restore();
  });

  test("a bot that never booted has nothing to delete", async () => {
    spyOn(Sandbox, "get").mockRejectedValue(
      new SandboxNotFoundError("no sandbox"),
    );
    spyOn(Volume, "remove").mockRejectedValue(
      new VolumeNotFoundError("no volume"),
    );

    await Effect.runPromise(workspaces.remove("bot"));
    mock.restore();
  });

  test("any other failure is reported, with the volume untouched", async () => {
    spyOn(Sandbox, "get").mockRejectedValue(new Error("database locked"));
    const removeVolume = spyOn(Volume, "remove");

    await expect(Effect.runPromise(workspaces.remove("bot"))).rejects.toThrow(
      "database locked",
    );
    expect(removeVolume).not.toHaveBeenCalled();
    mock.restore();
  });
});

const make = (options: Partial<MicrosandboxWorkspacesOptions> = {}) =>
  new MicrosandboxWorkspaces(vmTemplate(), {
    namePrefix,
    size,
    dataDir: vmDataDir(),
    ...options,
  });

describe.skipIf(!VM_TESTS)("Microsandbox VM workspaces", () => {
  const workspaces = make();

  beforeAll(async () => {
    await sh(workspaces.env("conformance"), "true");
  }, VM_FIRST_BOOT_MS);

  afterAll(() => Effect.runPromise(workspaces.close()));

  const env = () => workspaces.env("conformance");

  const clean = () => sh(env(), `find ${WORKSPACE_PATH} -mindepth 1 -delete`);
  const file = (name: string) => `${WORKSPACE_PATH}/${name}`;

  test("the workspace reads, writes, and appends files, by stream too", async () => {
    await clean();
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const binary = file("dir/data.bin");

    assert(
      (
        await env().createDir(
          file("dir"),
          { recursive: true },
          BACKGROUND_CONTEXT,
        )
      ).ok,
    );
    assert((await env().writeFile(binary, bytes, BACKGROUND_CONTEXT)).ok);
    assert(
      (await env().appendFile(binary, new Uint8Array([7]), BACKGROUND_CONTEXT))
        .ok,
    );
    assert(
      (await env().writeFile(file("text.txt"), "héllo", BACKGROUND_CONTEXT)).ok,
    );

    expect(await readText(env(), file("text.txt"))).toBe("héllo");
    expect(await env().readBinaryFile(binary, BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: new Uint8Array([0, 1, 2, 255, 7]),
    });

    const reader = await env().openBinaryReader(
      binary,
      undefined,
      BACKGROUND_CONTEXT,
    );
    assert(reader.ok);
    const info = await reader.value.info(BACKGROUND_CONTEXT);
    assert(info.ok);
    expect(info.value).toMatchObject({ kind: "file", size: 5 });
    expect(await reader.value.read(1, 3, BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: new Uint8Array([1, 2, 255]),
    });
    expect(await reader.value.read(5, 8, BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: new Uint8Array(),
    });
    await reader.value.close(BACKGROUND_CONTEXT);
  }, 60_000);

  test("the workspace reports missing files, directories, and symbolic links by code", async () => {
    await clean();
    await sh(
      env(),
      `mkdir -p ${file("dir/sub")} && echo x > ${file("dir/a.txt")} && ln -s dir/a.txt ${file("link")}`,
    );

    const missing = await env().readTextFile(
      file("missing"),
      BACKGROUND_CONTEXT,
    );
    expect(missing.ok ? undefined : missing.error.code).toBe("not_found");

    const directory = await env().openBinaryReader(
      file("dir"),
      undefined,
      BACKGROUND_CONTEXT,
    );
    expect(directory.ok ? undefined : directory.error.code).toBe(
      "is_directory",
    );

    const link = await env().fileInfo(file("link"), BACKGROUND_CONTEXT);
    assert(link.ok);
    expect(link.value.kind).toBe("symlink");
    expect(
      (
        await env().openBinaryReader(
          file("link"),
          { noFollow: true },
          BACKGROUND_CONTEXT,
        )
      ).ok,
    ).toBe(false);
    expect(await env().canonicalPath(file("link"), BACKGROUND_CONTEXT)).toEqual(
      {
        ok: true,
        value: file("dir/a.txt"),
      },
    );

    const listing = await env().openDirReader(file("dir"), BACKGROUND_CONTEXT);
    assert(listing.ok);
    const page = await listing.value.next(10, BACKGROUND_CONTEXT);
    assert(page.ok);
    expect(page.value.done).toBe(true);
    expect(
      page.value.entries.map(({ name, kind }) => [name, kind]).toSorted(),
    ).toEqual([
      ["a.txt", "file"],
      ["sub", "directory"],
    ]);
    await listing.value.close(BACKGROUND_CONTEXT);
  }, 60_000);

  test("a command runs in its working directory with its environment, streams its output, and returns its exit code", async () => {
    await clean();
    await sh(env(), `mkdir -p ${file("here")}`);
    const streams: Array<[string, string]> = [];

    const result = await env().exec(
      ["/bin/sh", "-c", 'pwd; echo "$GREETING" >&2; exit 3'],
      {
        cwd: file("here"),
        env: { GREETING: "hi" },
        onOutput: (text, _context, info) => streams.push([info.stream, text]),
      },
      BACKGROUND_CONTEXT,
    );

    expect(result).toEqual({ ok: true, value: { exitCode: 3 } });
    expect(
      streams
        .filter(([stream]) => stream === "stdout")
        .map(([, text]) => text)
        .join(""),
    ).toBe(`${file("here")}\n`);
    expect(
      streams
        .filter(([stream]) => stream === "stderr")
        .map(([, text]) => text)
        .join(""),
    ).toBe("hi\n");
  }, 60_000);

  test("a command stops at its timeout or when its context aborts", async () => {
    const timedOut = await env().exec(
      "sleep 30",
      { timeout: 1 },
      BACKGROUND_CONTEXT,
    );
    expect(timedOut.ok ? undefined : timedOut.error.code).toBe("timeout");

    const abort = new AbortController();
    const running = env().exec("sleep 30", undefined, {
      ...BACKGROUND_CONTEXT,
      abortSignal: abort.signal,
    });
    setTimeout(() => abort.abort(), 500);
    const aborted = await running;
    expect(aborted.ok ? undefined : aborted.error.code).toBe("aborted");
  }, 60_000);

  test("every boot allows memory overcommit, and Node is on the path", async () => {
    expect(await sh(env(), "cat /proc/sys/vm/overcommit_memory")).toEqual({
      exitCode: 0,
      output: "1",
    });
    expect((await sh(env(), "node --version")).exitCode).toBe(0);
  }, 120_000);

  test("files survive a restart on the same volume", async () => {
    const first = make();

    await sh(first.env("persist"), "echo kept > /workspace/note");
    await Effect.runPromise(first.close());

    const second = make();

    try {
      expect(await readText(second.env("persist"), "/workspace/note")).toBe(
        "kept\n",
      );
    } finally {
      await Effect.runPromise(second.close());
    }
  }, 120_000);

  test("a machine left behind by a killed server is taken over on the next boot", async () => {
    const module = path.join(import.meta.dir, "microsandbox-workspaces.ts");
    const fixtures = path.join(
      import.meta.dir,
      "../../test/fixtures/workspace-backends.ts",
    );

    const owner = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { MicrosandboxWorkspaces } = await import(${JSON.stringify(module)});
         const { vmDataDir, vmTemplate } = await import(${JSON.stringify(fixtures)});
         const workspaces = new MicrosandboxWorkspaces(vmTemplate(), { namePrefix: ${JSON.stringify(namePrefix)}, size: () => ({ cpus: 2, memoryMib: 4096 }), dataDir: vmDataDir() });
         const result = await workspaces.env("orphaned").exec("echo kept > /workspace/note && echo installed > /usr/local/bin/marker && sync", {}, (await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT);
         console.log(result.ok ? "ready" : "failed");
         setInterval(() => {}, 1000);`,
      ],
      {
        cwd: path.join(import.meta.dir, "../.."),
        stdout: "pipe",
        stderr: "inherit",
      },
    );

    const reader = owner.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "ready",
    );
    owner.kill("SIGKILL");
    await owner.exited;

    const next = make();

    try {
      expect(await readText(next.env("orphaned"), "/workspace/note")).toBe(
        "kept\n",
      );
      expect(
        await readText(next.env("orphaned"), "/usr/local/bin/marker"),
      ).toBe("installed\n");
    } finally {
      await Effect.runPromise(next.close());
    }
  }, 180_000);

  test("programs outside the workspace survive an idle stop and a server restart", async () => {
    const first = make({ idleTimeoutMs: 500 });

    try {
      await sh(
        first.env("keeps"),
        "echo installed > /usr/local/bin/marker && sync",
      );
      await Bun.sleep(5_000);
      expect((await Sandbox.get(first.name("keeps"))).status).toBe("stopped");
      expect(await readText(first.env("keeps"), "/usr/local/bin/marker")).toBe(
        "installed\n",
      );
    } finally {
      await Effect.runPromise(first.close());
    }

    const second = make();

    try {
      expect(await readText(second.env("keeps"), "/usr/local/bin/marker")).toBe(
        "installed\n",
      );

      const https = await sh(
        second.env("keeps"),
        "curl -sS -m 20 -o /dev/null -w '%{http_code}' https://example.com",
      );

      expect(https.output).toBe("200");
    } finally {
      await Effect.runPromise(second.close());
    }
  }, 180_000);

  test("a new template replaces the machine but keeps the workspace", async () => {
    const first = make();

    try {
      await sh(
        first.env("swap"),
        "echo kept > /workspace/note && echo installed > /usr/local/bin/marker && sync",
      );
    } finally {
      await Effect.runPromise(first.close());
    }

    const template = vmTemplate();
    const second = new MicrosandboxWorkspaces(
      { id: `${template.id}-next`, built: () => template.built() },
      { namePrefix, size, dataDir: vmDataDir() },
    );

    try {
      const result = await sh(
        second.env("swap"),
        "cat /workspace/note; cat /usr/local/bin/marker 2>/dev/null || echo none",
      );

      expect(result.output).toBe("kept\nnone");
    } finally {
      await Effect.runPromise(second.close());
    }
  }, 180_000);

  test("an idle workspace stops and starts again with its files", async () => {
    const idle = make({ idleTimeoutMs: 500 });

    try {
      await sh(idle.env("idle"), "echo kept > /workspace/note");
      await Bun.sleep(5_000);
      expect((await Sandbox.get(idle.name("idle"))).status).toBe("stopped");

      expect(await readText(idle.env("idle"), "/workspace/note")).toBe(
        "kept\n",
      );
    } finally {
      await Effect.runPromise(idle.close());
    }
  }, 120_000);

  test("a machine that died restarts on the next operation", async () => {
    const dying = make();

    try {
      await sh(dying.env("died"), "echo kept > /workspace/note && sync");
      await (await Sandbox.get(dying.name("died"))).kill();
      expect((await Sandbox.get(dying.name("died"))).status).not.toBe(
        "running",
      );

      expect(await readText(dying.env("died"), "/workspace/note")).toBe(
        "kept\n",
      );
    } finally {
      await Effect.runPromise(dying.close());
    }
  }, 120_000);

  test("sync is a no-op for a stopped workspace", async () => {
    await Effect.runPromise(workspaces.sync("never-started"));
  });

  test("UDP leaves the machine only as DNS to its resolver", async () => {
    const udp = (address: string, port: number) =>
      sh(
        env(),
        `python3 -c "
import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(3)
s.sendto(b'x', ('${address}', ${port}))
try: print('reply', len(s.recv(512)))
except OSError: print('none')"`,
      );

    expect((await udp("1.1.1.1", 443)).output).toBe("none");
    expect((await sh(env(), "getent hosts example.com")).exitCode).toBe(0);
  }, 60_000);

  test("a machine created before the UDP rule is created anew, keeping the workspace", async () => {
    const first = make();

    try {
      await sh(
        first.env("older"),
        `echo kept > /workspace/note && echo installed > /usr/local/bin/marker &&
         python3 -c "import json; p = '/etc/crumble-workspace.json'; r = json.load(open(p)); del r['network']; json.dump(r, open(p, 'w'))" && sync`,
      );
    } finally {
      await Effect.runPromise(first.close());
    }

    const second = make();

    try {
      const result = await sh(
        second.env("older"),
        "cat /workspace/note; cat /usr/local/bin/marker 2>/dev/null || echo none",
      );

      expect(result.output).toBe("kept\nnone");
    } finally {
      await Effect.runPromise(second.close());
    }
  }, 180_000);
  test("the guest has the programs Crumble, computer use, and skills call", async () => {
    const missing = await sh(
      env(),
      `. /run/crumble-desktop.env 2>/dev/null; for c in ${[...GUEST_PROGRAMS, ...DESKTOP_PROGRAMS].join(" ")}; do command -v "$c" >/dev/null || echo "$c"; done`,
    );

    expect(missing.output).toBe("");
  }, 120_000);

  test("default skills, the git template, and bash are where Crumble expects them", async () => {
    const result = await sh(
      env(),
      "test -f /usr/local/share/crumble/skills/tasks/SKILL.md && test -x /opt/crumble/git-template/hooks/prepare-commit-msg && /bin/bash -c 'echo ok'",
    );

    expect(result.output).toBe("ok");
  }, 120_000);

  test(
    "a bot's Debian machine from before stays stopped, can't run beside the new one, and keeps its files",
    async () => {
      const volume = `${namePrefix}-legacy`;

      await Volume.builder(volume).disk().size(1024).create();

      const legacy = await Sandbox.builder(volume)
        .image("debian:trixie-slim")
        .volume(WORKSPACE_PATH, (mount: InstanceType<typeof MountBuilder>) =>
          mount.named(volume),
        )
        .create();

      await legacy.shell(
        "echo kept > /workspace/note && echo installed > /usr/local/bin/marker && sync",
      );
      await legacy.stop();

      const next = make();

      try {
        expect(await readText(next.env("legacy"), "/workspace/note")).toBe(
          "kept\n",
        );
        expect((await Sandbox.get(volume)).status).toBe("stopped");
        await expect((await Sandbox.get(volume)).start()).rejects.toThrow(
          "already attached",
        );
        await Effect.runPromise(next.close());

        const kept = await (await Sandbox.get(volume)).start();
        const before = await kept.shell("cat /usr/local/bin/marker");

        await kept.stop();
        expect(before.stdout().trim()).toBe("installed");
      } finally {
        await Effect.runPromise(next.close());
        await Effect.runPromise(next.remove("legacy"));
      }
    },
    VM_FIRST_BOOT_MS,
  );
});
