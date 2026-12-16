import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import {
  MachineEnv,
  fileErrorCode,
  parseListing,
  parseStat,
} from "./machine-env";
import type { MachineEvent, MachineProcess, MachineSpawn } from "./machine-env";
import { WorkspaceStreamFailed } from "./workspace-errors";

// The machine is this host: commands run as local processes, so the tests
// need no VM. File operations use GNU tools, as the guest has; hosts
// without them (macOS without Homebrew's coreutils and findutils) skip those.

const GNU_PATHS = [
  "/opt/homebrew/opt/coreutils/libexec/gnubin",
  "/opt/homebrew/opt/findutils/libexec/gnubin",
];

const MACHINE_ENV = {
  PATH: [...GNU_PATHS, process.env["PATH"] ?? "/usr/bin:/bin"].join(":"),
  FROM_MACHINE: "1",
};

const gnu = (program: string) =>
  Bun.spawnSync([program, "--version"], { env: MACHINE_ENV, stderr: "ignore" })
    .stdout.toString()
    .includes("GNU");

const GNU_COREUTILS = gnu("stat") && gnu("dd") && gnu("realpath");

const GNU_FIND = gnu("find");

async function* merged(
  child: Bun.Subprocess<"pipe", "pipe", "pipe">,
): AsyncGenerator<MachineEvent> {
  const queue: Array<MachineEvent> = [];
  let wake = () => {};
  let open = 2;

  const pump = async (
    stream: ReadableStream<Uint8Array>,
    kind: "stdout" | "stderr",
  ) => {
    for await (const data of stream) {
      queue.push({ kind, data });
      wake();
    }
    open -= 1;
    wake();
  };

  void pump(child.stdout, "stdout");
  void pump(child.stderr, "stderr");
  void child.exited.then(() => {
    queue.push({
      kind: "exited",
      code: child.exitCode ?? 128 + signalNumber(String(child.signalCode)),
    });
    wake();
  });

  let exited = false;

  // Like a machine: ends once the process exited and its pipes closed.
  while (!exited || open > 0 || queue.length > 0) {
    const event = queue.shift();

    if (event) {
      exited ||= event.kind === "exited";
      yield event;
    } else {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
}

const signalNumber = (signal: string) =>
  ({ SIGKILL: 9, SIGTERM: 15 })[signal] ?? 0;

function hostMachine(options: { vanish?: boolean } = {}) {
  const spawned: Array<Array<string>> = [];

  const spawn: MachineSpawn = async (command, args, { cwd, env }) => {
    spawned.push([command, ...args]);

    let child: Bun.Subprocess<"pipe", "pipe", "pipe">;

    try {
      child = Bun.spawn([command, ...args], {
        cwd: cwd ?? process.cwd(),
        env: { ...MACHINE_ENV, ...env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (cause) {
      throw new WorkspaceStreamFailed({
        message: `${command} did not start`,
        cause,
      });
    }

    async function* vanishing() {
      // The machine stops: the stream ends without an exit.
      child.kill("SIGKILL");
    }

    return {
      pid: child.pid,
      write: async (data) => {
        child.stdin.write(data);
        await child.stdin.flush();
      },
      end: async () => {
        await child.stdin.end();
      },
      kill: async () => {
        child.kill("SIGKILL");
      },
      events: options.vanish ? vanishing() : merged(child),
    } satisfies MachineProcess;
  };

  return { spawn, spawned };
}

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function workspace(options: { vanish?: boolean } = {}) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "crumble-machine-env-")),
  );

  directories.push(root);

  const machine = hostMachine(options);
  const env = new MachineEnv({
    id: "test:bot",
    cwd: root,
    home: root,
    spawn: machine.spawn,
    shellEnv: { FROM_SHELL_ENV: "1" },
  });

  return { root, env, machine };
}

const aborting = (controller: AbortController) =>
  withAbortSignal(controller.signal, BACKGROUND_CONTEXT);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

async function untilDead(pid: number) {
  for (let tries = 0; tries < 50 && alive(pid); tries++) {
    await Bun.sleep(20);
  }

  return !alive(pid);
}

describe("commands", () => {
  test("a command runs in its working directory with its environment, and reports each stream and its exit code", async () => {
    const { root, env } = workspace();
    mkdirSync(join(root, "here"));
    const output: Array<[string, string]> = [];

    const result = await env.exec(
      'pwd; echo "$GREETING $FROM_SHELL_ENV $FROM_MACHINE" >&2; exit 3',
      {
        cwd: "here",
        env: { GREETING: "hi" },
        onOutput: (text, _context, info) => output.push([info.stream, text]),
      },
      BACKGROUND_CONTEXT,
    );

    expect(result).toEqual({ ok: true, value: { exitCode: 3 } });
    const stream = (name: string) =>
      output
        .filter(([kind]) => kind === name)
        .map(([, text]) => text)
        .join("");
    expect(stream("stdout")).toBe(`${join(root, "here")}\n`);
    expect(stream("stderr")).toBe("hi 1 1\n");
  });

  test("an argv command runs without a shell, and without inheritEnv sees only its own environment", async () => {
    const { env } = workspace();
    let output = "";

    const result = await env.exec(
      [
        "/bin/sh",
        "-c",
        'echo "[$1] ${FROM_MACHINE-none} ${FROM_SHELL_ENV-none} $OWN"',
        "sh",
        "$HOME *",
      ],
      {
        inheritEnv: false,
        env: { OWN: "own" },
        onOutput: (text) => (output += text),
      },
      BACKGROUND_CONTEXT,
    );

    expect(result).toEqual({ ok: true, value: { exitCode: 0 } });
    expect(output).toBe("[$HOME *] none none own\n");
  });

  test("a multibyte character split across chunks reaches the caller whole", async () => {
    const { env } = workspace();
    let output = "";

    await env.exec(
      "printf '\\303'; sleep 0.1; printf '\\251\\n'",
      { onOutput: (text) => (output += text) },
      BACKGROUND_CONTEXT,
    );

    expect(output).toBe("é\n");
  });

  test("a timeout stops the command and every process it started", async () => {
    const { root, env } = workspace();

    const result = await env.exec(
      `sleep 30 & echo $! > ${root}/child; wait`,
      { timeout: 0.5 },
      BACKGROUND_CONTEXT,
    );

    expect(result.ok ? undefined : result.error.code).toBe("timeout");
    expect(
      await untilDead(Number(readFileSync(join(root, "child"), "utf8"))),
    ).toBe(true);
  });

  test("an abort stops the command, and an aborted context runs nothing", async () => {
    const { root, env, machine } = workspace();
    const controller = new AbortController();

    const running = env.exec(
      `echo $$ > ${root}/pid; sleep 30`,
      undefined,
      aborting(controller),
    );
    setTimeout(() => controller.abort(), 300);
    const result = await running;

    expect(result.ok ? undefined : result.error.code).toBe("aborted");
    expect(
      await untilDead(Number(readFileSync(join(root, "pid"), "utf8"))),
    ).toBe(true);

    const before = machine.spawned.length;
    const late = await env.exec("true", undefined, aborting(controller));
    expect(late.ok ? undefined : late.error.code).toBe("aborted");
    expect(machine.spawned.length).toBe(before);
  });

  test("cleanup kills running commands, which settle with their killed status", async () => {
    const { env } = workspace();

    const running = env.exec("sleep 30", undefined, BACKGROUND_CONTEXT);
    await Bun.sleep(300);
    await env.cleanup(BACKGROUND_CONTEXT);

    expect(await running).toEqual({ ok: true, value: { exitCode: 137 } });
  });

  test("an output callback that throws fails the command as callback_error", async () => {
    const { env } = workspace();

    const result = await env.exec(
      "echo one; sleep 30",
      {
        onOutput: () => {
          throw new Error("no room");
        },
      },
      BACKGROUND_CONTEXT,
    );

    expect(result.ok ? undefined : result.error).toMatchObject({
      code: "callback_error",
      message: "no room",
    });
  });

  test("a background job that keeps the pipes open does not hold the command after it exits", async () => {
    const { env } = workspace();
    const started = performance.now();

    const result = await env.exec(
      "sleep 2 & echo done",
      undefined,
      BACKGROUND_CONTEXT,
    );

    expect(result).toEqual({ ok: true, value: { exitCode: 0 } });
    expect(performance.now() - started).toBeLessThan(1500);
  });

  test("a missing working directory is a spawn error, invalid timeouts are refused, and a vanished machine is unknown", async () => {
    const { env } = workspace();

    const missing = await env.exec(
      "true",
      { cwd: "/nonexistent/dir" },
      BACKGROUND_CONTEXT,
    );
    expect(missing.ok ? undefined : missing.error.code).toBe("spawn_error");

    const invalid = await env.exec("true", { timeout: -1 }, BACKGROUND_CONTEXT);
    expect(invalid.ok ? undefined : invalid.error.code).toBe("timeout");

    const vanished = await workspace({ vanish: true }).env.exec(
      "true",
      undefined,
      BACKGROUND_CONTEXT,
    );
    expect(vanished.ok ? undefined : vanished.error.code).toBe("unknown");
  });
});

describe.skipIf(!GNU_COREUTILS)("files", () => {
  test("binary content survives a write, an append, and reads, and a write creates parents", async () => {
    const { root, env } = workspace();
    const bytes = new Uint8Array(700 * 1024).map((_, index) => index % 256);

    expect(
      await env.writeFile("dir/sub/data.bin", bytes, BACKGROUND_CONTEXT),
    ).toEqual({
      ok: true,
      value: undefined,
    });
    expect(
      (
        await env.appendFile(
          "dir/sub/data.bin",
          new Uint8Array([0, 255]),
          BACKGROUND_CONTEXT,
        )
      ).ok,
    ).toBe(true);

    const expected = new Uint8Array([...bytes, 0, 255]);
    expect(
      new Uint8Array(readFileSync(join(root, "dir/sub/data.bin"))),
    ).toEqual(expected);
    expect(
      await env.readBinaryFile("dir/sub/data.bin", BACKGROUND_CONTEXT),
    ).toEqual({
      ok: true,
      value: expected,
    });

    await env.writeFile("text.txt", "héllo\n", BACKGROUND_CONTEXT);
    expect(
      await env.readTextFile(`${root}/text.txt`, BACKGROUND_CONTEXT),
    ).toEqual({
      ok: true,
      value: "héllo\n",
    });
  });

  test("a write whose stdin breaks reports the guest's error, or the write's own when the guest gave none", async () => {
    const { root, machine } = workspace();
    // A write breaks once the guest exited, as a closed pipe implies, or at
    // once, as when the transport fails under a guest that still runs.
    const broken = (whenGuestExited: boolean) =>
      new MachineEnv({
        id: "test:bot",
        cwd: root,
        home: root,
        spawn: async (command, args, options) => {
          const process = await machine.spawn(command, args, options);
          const exited = Promise.withResolvers<void>();

          return {
            ...process,
            events: (async function* () {
              for await (const event of process.events) {
                if (event.kind === "exited") exited.resolve();
                yield event;
              }
            })(),
            write: async () => {
              if (whenGuestExited) await exited.promise;
              throw new Error("broken pipe");
            },
          };
        },
      });
    mkdirSync(join(root, "dir"));

    const guest = await broken(true).writeFile(
      "dir",
      "data",
      BACKGROUND_CONTEXT,
    );
    expect(guest.ok ? undefined : guest.error.code).toBe("is_directory");
    expect(guest.ok ? undefined : guest.error.message).toContain(
      "Is a directory",
    );

    const own = await broken(false).writeFile(
      "fine.txt",
      "data",
      BACKGROUND_CONTEXT,
    );
    expect(own.ok ? undefined : own.error).toMatchObject({
      code: "unknown",
      message: "broken pipe",
    });
  });

  test("a binary reader reads ranges, ends at the end of the file, and refuses use after close", async () => {
    const { root, env } = workspace();
    writeFileSync(join(root, "data.bin"), new Uint8Array([0, 1, 2, 255, 7]));

    const opened = await env.openBinaryReader(
      "data.bin",
      undefined,
      BACKGROUND_CONTEXT,
    );
    if (!opened.ok) throw opened.error;
    const reader = opened.value;

    expect(await reader.info(BACKGROUND_CONTEXT)).toMatchObject({
      ok: true,
      value: {
        name: "data.bin",
        path: join(root, "data.bin"),
        kind: "file",
        size: 5,
      },
    });
    expect(await reader.read(1, 3, BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: new Uint8Array([1, 2, 255]),
    });
    expect(await reader.read(3, 100, BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: new Uint8Array([255, 7]),
    });
    expect(await reader.read(9, 4, BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: new Uint8Array(),
    });
    expect((await reader.read(-1, 4, BACKGROUND_CONTEXT)).ok).toBe(false);

    await reader.close(BACKGROUND_CONTEXT);
    const closed = await reader.read(0, 1, BACKGROUND_CONTEXT);
    expect(closed.ok ? undefined : closed.error.code).toBe("invalid");
  });

  test("errors carry Node's codes: missing, a directory, a file as a directory, and a link refused without following", async () => {
    const { root, env } = workspace();
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "file"), "x");
    symlinkSync("file", join(root, "link"));

    const code = (result: { ok: boolean; error?: { code: string } }) =>
      result.ok ? "ok" : result.error?.code;

    expect(code(await env.readTextFile("missing", BACKGROUND_CONTEXT))).toBe(
      "not_found",
    );
    expect(code(await env.readBinaryFile("dir", BACKGROUND_CONTEXT))).toBe(
      "is_directory",
    );
    expect(
      code(await env.openBinaryReader("dir", undefined, BACKGROUND_CONTEXT)),
    ).toBe("is_directory");
    expect(code(await env.openDirReader("file", BACKGROUND_CONTEXT))).toBe(
      "not_directory",
    );
    expect(code(await env.openDirReader("missing", BACKGROUND_CONTEXT))).toBe(
      "not_found",
    );
    expect(code(await env.fileInfo("file/below", BACKGROUND_CONTEXT))).toBe(
      "not_directory",
    );
    expect(code(await env.writeFile("dir", "x", BACKGROUND_CONTEXT))).toBe(
      "is_directory",
    );
    expect(
      code(
        await env.openBinaryReader(
          "link",
          { noFollow: true },
          BACKGROUND_CONTEXT,
        ),
      ),
    ).toBe("invalid");
    expect(
      code(await env.openBinaryReader("link", undefined, BACKGROUND_CONTEXT)),
    ).toBe("ok");

    const failed = await env.readTextFile("missing", BACKGROUND_CONTEXT);
    expect(failed.ok ? undefined : failed.error.path).toBe(
      join(root, "missing"),
    );
  });

  test("file info does not follow links, and the canonical path does", async () => {
    const { root, env } = workspace();
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir/a.txt"), "abc");
    symlinkSync("dir/a.txt", join(root, "link"));

    expect(await env.fileInfo("link", BACKGROUND_CONTEXT)).toMatchObject({
      ok: true,
      value: { kind: "symlink", path: join(root, "link") },
    });
    const file = await env.fileInfo("dir/a.txt", BACKGROUND_CONTEXT);
    expect(file).toMatchObject({ ok: true, value: { kind: "file", size: 3 } });
    expect(file.ok && Math.abs(file.value.mtimeMs - Date.now()) < 60_000).toBe(
      true,
    );
    expect(await env.canonicalPath("link", BACKGROUND_CONTEXT)).toEqual({
      ok: true,
      value: join(root, "dir/a.txt"),
    });
    const missing = await env.canonicalPath("nowhere", BACKGROUND_CONTEXT);
    expect(missing.ok ? undefined : missing.error.code).toBe("not_found");
  });

  test.skipIf(!GNU_FIND)(
    "a directory reader pages through every entry, odd names included, and a link to a directory lists it",
    async () => {
      const { root, env } = workspace();
      mkdirSync(join(root, "dir/sub"), { recursive: true });
      writeFileSync(join(root, "dir/a b.txt"), "x");
      writeFileSync(join(root, "dir/line\nbreak"), "");
      symlinkSync("a b.txt", join(root, "dir/link"));
      symlinkSync("dir", join(root, "to-dir"));

      const opened = await env.openDirReader("to-dir", BACKGROUND_CONTEXT);
      if (!opened.ok) throw opened.error;

      const first = await opened.value.next(3, BACKGROUND_CONTEXT);
      const rest = await opened.value.next(3, BACKGROUND_CONTEXT);
      if (!first.ok || !rest.ok) throw new Error("listing failed");

      expect(first.value.entries).toHaveLength(3);
      expect(first.value.done).toBe(false);
      expect(rest.value.done).toBe(true);
      expect(
        [...first.value.entries, ...rest.value.entries]
          .map(({ name, kind, path }) => [name, kind, path])
          .toSorted(),
      ).toEqual([
        ["a b.txt", "file", join(root, "to-dir/a b.txt")],
        ["line\nbreak", "file", join(root, "to-dir/line\nbreak")],
        ["link", "symlink", join(root, "to-dir/link")],
        ["sub", "directory", join(root, "to-dir/sub")],
      ]);
    },
  );

  test("directories are made with or without their parents, and an aborted context touches nothing", async () => {
    const { root, env, machine } = workspace();

    expect((await env.createDir("a/b", undefined, BACKGROUND_CONTEXT)).ok).toBe(
      true,
    );
    const flat = await env.createDir(
      "x/y",
      { recursive: false },
      BACKGROUND_CONTEXT,
    );
    expect(flat.ok ? undefined : flat.error.code).toBe("not_found");

    const controller = new AbortController();
    controller.abort();
    const before = machine.spawned.length;
    const aborted = await env.writeFile("never", "x", aborting(controller));

    expect(aborted.ok ? undefined : aborted.error.code).toBe("aborted");
    expect(machine.spawned.length).toBe(before);
    expect(Bun.file(join(root, "a/b")).size).toBeGreaterThanOrEqual(0);
  });
});

test("errno messages map to Node's file error codes", () => {
  expect(fileErrorCode("cat: /x: No such file or directory")).toBe("not_found");
  expect(
    fileErrorCode("dd: failed to open '/x': Too many levels of symbolic links"),
  ).toBe("invalid");
  expect(fileErrorCode("sh: 1: cannot create /x: Permission denied")).toBe(
    "permission_denied",
  );
  expect(
    fileErrorCode("mkdir: cannot create directory '/x': File exists"),
  ).toBe("unknown");
});

test("stat and find output parse into file infos, leaving out other kinds", () => {
  expect(parseStat("/w/f", "81a4 12 1700000000.250000000\n")).toEqual({
    ok: true,
    value: {
      name: "f",
      path: "/w/f",
      kind: "file",
      size: 12,
      mtimeMs: 1700000000250,
    },
  });
  expect(parseStat("/w/p", "11a4 0 1700000000.0").ok).toBe(false);

  const listing = new TextEncoder().encode(
    "d 4096 1700000000.5 sub\0p 0 1700000000.0 fifo\0l 7 1.0 two words\0",
  );
  expect(
    parseListing("/w", listing).map(({ path, kind }) => [path, kind]),
  ).toEqual([
    ["/w/sub", "directory"],
    ["/w/two words", "symlink"],
  ]);
});
