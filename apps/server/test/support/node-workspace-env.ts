import { spawn } from "node:child_process";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { Stats } from "node:fs";
import type { Context } from "@earendil-works/chord";
import { Predicate } from "effect";
import {
  ExecutionError,
  FileError,
  err,
  ok,
  toError,
} from "../../src/workspaces/workspace-env";
import type {
  BinaryReader,
  DirReader,
  FileErrorCode,
  FileInfo,
  Result,
  ShellExecOptions,
  ShellExecResult,
  WorkspaceEnv,
} from "../../src/workspaces/workspace-env";

// A workspace on the local disk, for tests: files under `cwd`, commands as
// child processes of the test.

const CODES = new Map<string, FileErrorCode>([
  ["ABORT_ERR", "aborted"],
  ["ENOENT", "not_found"],
  ["EACCES", "permission_denied"],
  ["EPERM", "permission_denied"],
  ["ENOTDIR", "not_directory"],
  ["EISDIR", "is_directory"],
  ["EINVAL", "invalid"],
  ["ELOOP", "invalid"],
]);

function fileError(error: unknown, path: string) {
  const cause = toError(error);
  const code = "code" in cause ? String(cause.code) : "";

  return new FileError(
    CODES.get(code) ?? "unknown",
    cause.message,
    path,
    cause,
  );
}

function infoOf(path: string, stats: Stats): Result<FileInfo, FileError> {
  const kind = stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "directory"
      : stats.isSymbolicLink()
        ? "symlink"
        : undefined;

  return kind
    ? ok({
        name: basename(path),
        path,
        kind,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
      })
    : err(new FileError("invalid", "Unsupported file type", path));
}

export class NodeWorkspaceEnv implements WorkspaceEnv {
  readonly id = "node";
  cwd: string;
  private readonly shellEnv: Record<string, string> | undefined;
  private readonly children = new Set<number>();

  constructor(options: { cwd: string; shellEnv?: Record<string, string> }) {
    this.cwd = options.cwd;
    this.shellEnv = options.shellEnv;
  }

  private resolve(path: string) {
    return isAbsolute(path) ? resolve(path) : resolve(this.cwd, path);
  }

  private async file<A>(
    path: string,
    context: Context,
    run: (resolved: string) => Promise<A>,
  ): Promise<Result<A, FileError>> {
    const resolved = this.resolve(path);

    if (context.abortSignal?.aborted) {
      return err(new FileError("aborted", "aborted", resolved));
    }
    try {
      return ok(await run(resolved));
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  readTextFile(path: string, context: Context) {
    return this.file(path, context, (resolved) =>
      readFile(resolved, { encoding: "utf8" }),
    );
  }

  readBinaryFile(path: string, context: Context) {
    return this.file(
      path,
      context,
      async (resolved) => new Uint8Array(await readFile(resolved)),
    );
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const opened = await this.file(path, context, async (resolved) => {
      const handle = await open(resolved, "r");

      if (options?.noFollow && (await lstat(resolved)).isSymbolicLink()) {
        await handle.close();
        throw Object.assign(new Error("Refusing a symbolic link"), {
          code: "ELOOP",
        });
      }
      const stats = await handle.stat();

      if (!stats.isFile()) {
        await handle.close();
        throw Object.assign(new Error(`EISDIR: ${resolved}`), {
          code: stats.isDirectory() ? "EISDIR" : "EINVAL",
        });
      }

      return { handle, resolved };
    });

    if (!opened.ok) {
      return opened;
    }
    const { handle, resolved } = opened.value;

    return ok({
      info: async () => {
        try {
          return infoOf(resolved, await handle.stat());
        } catch (error) {
          return err(fileError(error, resolved));
        }
      },
      read: async (offset, length) => {
        try {
          const buffer = new Uint8Array(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);

          return ok(buffer.subarray(0, bytesRead));
        } catch (error) {
          return err(fileError(error, resolved));
        }
      },
      close: () => handle.close(),
    });
  }

  writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.file(path, context, async (resolved) => {
      await mkdir(dirname(resolved), { recursive: true });
      await writeFile(resolved, content);
    });
  }

  appendFile(path: string, content: string | Uint8Array, context: Context) {
    return this.file(path, context, async (resolved) => {
      await mkdir(dirname(resolved), { recursive: true });
      await appendFile(resolved, content);
    });
  }

  async fileInfo(path: string, context: Context) {
    const info = await this.file(path, context, async (resolved) =>
      infoOf(resolved, await lstat(resolved)),
    );

    return info.ok ? info.value : info;
  }

  async openDirReader(
    path: string,
    context: Context,
  ): Promise<Result<DirReader, FileError>> {
    const opened = await this.file(path, context, async (resolved) => ({
      dir: await opendir(resolved),
      resolved,
    }));

    if (!opened.ok) {
      return opened;
    }
    const { dir, resolved } = opened.value;
    let done = false;

    return ok({
      next: async (maxEntries) => {
        const entries: Array<FileInfo> = [];

        try {
          while (!done && entries.length < maxEntries) {
            const entry = await dir.read();

            if (entry === null) {
              done = true;
              break;
            }
            const entryPath = resolve(resolved, entry.name);
            const info = infoOf(entryPath, await lstat(entryPath));

            if (info.ok) {
              entries.push(info.value);
            }
          }

          return ok({ entries, done });
        } catch (error) {
          return err(fileError(error, resolved));
        }
      },
      close: () => dir.close().catch(() => undefined),
    });
  }

  canonicalPath(path: string, context: Context) {
    return this.file(path, context, (resolved) => realpath(resolved));
  }

  createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ) {
    return this.file(path, context, async (resolved) => {
      await mkdir(resolved, { recursive: options?.recursive ?? true });
    });
  }

  exec(
    command: string | ReadonlyArray<string>,
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;

    if (signal?.aborted) {
      return Promise.resolve(err(new ExecutionError("aborted", "aborted")));
    }
    const [program, ...args] = Predicate.isString(command)
      ? ["/bin/sh", "-c", command]
      : command;

    if (program === undefined) {
      return Promise.resolve(
        err(new ExecutionError("spawn_error", "Empty argv: no program to run")),
      );
    }
    const env =
      options?.inheritEnv === false
        ? { ...options.env }
        : { ...process.env, ...this.shellEnv, ...options?.env };

    return new Promise((settle) => {
      const child = spawn(program, args, {
        cwd: options?.cwd ? this.resolve(options.cwd) : this.cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stopped: ExecutionError | undefined;
      const stop = (reason: ExecutionError) => {
        stopped ??= reason;
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };
      const onAbort = () => stop(new ExecutionError("aborted", "aborted"));
      const timer =
        options?.timeout === undefined
          ? undefined
          : setTimeout(
              () =>
                stop(
                  new ExecutionError("timeout", `timeout:${options.timeout}`),
                ),
              options.timeout * 1000,
            );

      if (child.pid !== undefined) {
        this.children.add(child.pid);
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      for (const stream of ["stdout", "stderr"] as const) {
        child[stream].setEncoding("utf8");
        child[stream].on("data", (text: string) =>
          options?.onOutput?.(text, context, { stream }),
        );
      }
      const done = (result: Result<ShellExecResult, ExecutionError>) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (child.pid !== undefined) {
          this.children.delete(child.pid);
        }
        settle(result);
      };

      child.on("error", (error) =>
        done(err(new ExecutionError("spawn_error", error.message, error))),
      );
      child.on("close", (code, exitSignal) =>
        done(
          stopped
            ? err(stopped)
            : ok({ exitCode: code ?? (exitSignal ? 137 : 1) }),
        ),
      );
    });
  }

  async cleanup() {
    for (const pid of this.children) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    this.children.clear();
  }
}
