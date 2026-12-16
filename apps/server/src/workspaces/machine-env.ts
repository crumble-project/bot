import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import type {
  BinaryReader,
  DirReader,
  FileErrorCode,
  FileInfo,
  Result,
  ShellExecOptions,
  ShellExecResult,
  WorkspaceEnv,
} from "./workspace-env";
import { ExecutionError, FileError, err, ok, toError } from "./workspace-env";
import { Predicate } from "effect";

// A `WorkspaceEnv` over plain process execution in the machine: file
// operations run the guest's GNU coreutils and findutils with their paths as
// arguments, and commands run directly. Nothing is installed in the guest.

export type MachineEvent =
  | { kind: "stdout" | "stderr"; data: Uint8Array }
  | { kind: "exited"; code: number };

// A process in the machine. `events` ends after `exited`, or without it when
// the machine went away. `pid` is the process's id in the machine, or 0 when
// the machine did not report it; `kill` kills only the process itself.
export type MachineProcess = {
  readonly pid: number;
  write(data: Uint8Array): Promise<void>;
  end(): Promise<void>;
  kill(): Promise<void>;
  readonly events: AsyncIterable<MachineEvent>;
};

export type MachineSpawnOptions = {
  cwd?: string;
  // Added to the machine's own environment.
  env?: Record<string, string>;
};

// Rejects with `WorkspaceStreamFailed` when the program did not start, and
// with another error when the machine did not boot.
export type MachineSpawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: MachineSpawnOptions,
) => Promise<MachineProcess>;

export type MachineEnvOptions = {
  id: string;
  cwd: string;
  home: string;
  spawn: MachineSpawn;
  shellEnv?: Record<string, string> | undefined;
};

// Node's `readFile` limit.
export const READ_FILE_MAX = 2 ** 31 - 1;

const WRITE_CHUNK = 512 * 1024;

const MAX_TIMEOUT_MS = 2_147_483_647;

// Output still arriving after the process exited, from descendants holding
// its pipes, is collected until this long passes without any.
const EXIT_GRACE_MS = 100;

const FILE_ENV = { LC_ALL: "C" };

const SH = "/bin/sh";

// Every file operation takes absolute paths. Messages come from the tools,
// in the C locale, so `fileErrorCode` can read errno's text.
export const FILE_OPS = `op=$1
shift
case $op in
lstat) exec stat -c '%f %s %.9Y' -- "$1" ;;
stat) exec stat -L -c '%f %s %.9Y' -- "$1" ;;
read)
  size=$(stat -L -c %s -- "$1") || exit 1
  if [ "$size" -gt ${READ_FILE_MAX} ]; then
    echo "File size ($size) is greater than 2 GiB" >&2
    exit 1
  fi
  exec cat -- "$1" ;;
pread) exec dd if="$1" iflag="skip_bytes,count_bytes$4" skip="$2" count="$3" bs=65536 status=none ;;
write) mkdir -p -- "$(dirname -- "$1")" && exec cat >"$1" ;;
append) mkdir -p -- "$(dirname -- "$1")" && exec cat >>"$1" ;;
mkdir) exec mkdir -- "$1" ;;
mkdirs) exec mkdir -p -- "$1" ;;
realpath) exec realpath -e -z -- "$1" ;;
list)
  if [ -d "$1" ]; then
    exec find -H "$1" -mindepth 1 -maxdepth 1 -printf '%y %s %T@ %f\\0'
  elif [ -e "$1" ] || [ -L "$1" ]; then
    echo "$1: Not a directory" >&2
  else
    echo "$1: No such file or directory" >&2
  fi
  exit 1 ;;
*) echo "unknown operation $op" >&2; exit 2 ;;
esac`;

// Stops the process and every descendant before killing them, so none forks
// away meanwhile.
export const KILL_TREE = `tree() {
  kill -STOP "$1" 2>/dev/null
  for child in $(ps -A -o pid= -o ppid= | awk -v parent="$1" '$2 == parent { print $1 }'); do
    tree "$child"
  done
  kill -KILL "$1" 2>/dev/null
}
tree "$1"`;

// Like the Node environment: bash when the machine has it, else sh.
const RUN_SHELL = `command -v bash >/dev/null 2>&1 && exec bash -c "$1"
exec ${SH} -c "$1"`;

const ERRNO_CODES: ReadonlyArray<[string, FileErrorCode]> = [
  ["No such file or directory", "not_found"],
  ["Not a directory", "not_directory"],
  ["Is a directory", "is_directory"],
  ["Permission denied", "permission_denied"],
  ["Operation not permitted", "permission_denied"],
  ["Too many levels of symbolic links", "invalid"],
];

export function fileErrorCode(message: string): FileErrorCode {
  return ERRNO_CODES.find(([text]) => message.includes(text))?.[1] ?? "unknown";
}

function modeKind(mode: number): FileInfo["kind"] | undefined {
  switch (mode & 0xf0_00) {
    case 0x80_00:
      return "file";
    case 0x40_00:
      return "directory";
    case 0xa0_00:
      return "symlink";
    default:
      return undefined;
  }
}

function findKind(type: string): FileInfo["kind"] | undefined {
  switch (type) {
    case "f":
      return "file";
    case "d":
      return "directory";
    case "l":
      return "symlink";
    default:
      return undefined;
  }
}

function info(
  path: string,
  kind: FileInfo["kind"] | undefined,
  size: string,
  mtime: string,
): Result<FileInfo, FileError> {
  if (!kind) {
    return err(new FileError("invalid", "Unsupported file type", path));
  }

  return ok({
    name: posix.basename(path),
    path,
    kind,
    size: Number(size),
    mtimeMs: Number(mtime) * 1000,
  });
}

// `stat -c '%f %s %.9Y'`: the raw mode in hex, the size, the mtime.
export function parseStat(path: string, line: string) {
  const [mode = "", size = "", mtime = ""] = line.trim().split(" ");

  return info(path, modeKind(Number.parseInt(mode, 16)), size, mtime);
}

// `find -printf '%y %s %T@ %f\0'`; entries of other types are left out.
export function parseListing(directory: string, output: Uint8Array) {
  const entries: Array<FileInfo> = [];

  for (const record of Buffer.from(output).toString("utf8").split("\0")) {
    const match = /^(\S) (\d+) (\S+) ([\s\S]+)$/.exec(record);

    if (!match) {
      continue;
    }

    const [, type = "", size = "", mtime = "", name = ""] = match;
    const entry = info(
      posix.join(directory, name),
      findKind(type),
      size,
      mtime,
    );

    if (entry.ok) {
      entries.push(entry.value);
    }
  }

  return entries;
}

const aborted = (context: Context) => context.abortSignal?.aborted === true;

const abortedFile = (path: string) =>
  err<never, FileError>(new FileError("aborted", "aborted", path));

// Errors are told apart by name and code: see `workspace-env.ts`.
const isFileError = (error: unknown): error is FileError =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  error.name === "FileError";

type FileOpOptions = {
  stdin?: Uint8Array;
  // Like Node: a write checks for an abort before each chunk and at its
  // end, an append only once it is done.
  checkAbort?: boolean;
  limit?: number;
};

function concat(chunks: Array<Uint8Array>) {
  const [only] = chunks;

  return only && chunks.length === 1
    ? only
    : new Uint8Array(Buffer.concat(chunks));
}

const text = (output: Uint8Array) => Buffer.from(output).toString("utf8");

export class MachineEnv implements WorkspaceEnv {
  readonly id: string;
  cwd: string;
  private readonly home: string;
  private readonly spawn: MachineSpawn;
  private readonly shellEnv: Record<string, string>;
  private readonly running = new Set<() => Promise<void>>();

  constructor(options: MachineEnvOptions) {
    this.id = options.id;
    this.cwd = options.cwd;
    this.home = options.home;
    this.spawn = options.spawn;
    this.shellEnv = options.shellEnv ?? {};
  }

  // Node's `resolve` against the working directory, with `~` and file URLs.
  private resolve(path: string) {
    let normalized = path;

    if (normalized === "~") {
      normalized = this.home;
    } else if (normalized.startsWith("~/")) {
      normalized = posix.join(this.home, normalized.slice(2));
    } else if (normalized.startsWith("file://")) {
      try {
        normalized = fileURLToPath(normalized);
      } catch {
        // A malformed URL is an ordinary path, as in Node.
      }
    }

    return posix.resolve(this.cwd, normalized);
  }

  // The process and its descendants, like a process group in Node. Without
  // a pid only the process itself; never `kill -1`.
  private async kill(process: MachineProcess) {
    if (process.pid > 0) {
      await this.spawn(SH, ["-c", KILL_TREE, "sh", String(process.pid)], {})
        .then(drain)
        .catch(() => undefined);
    }

    await process.kill().catch(() => undefined);
  }

  // Runs one file operation to its end and returns its stdout. Fails with a
  // `FileError` for `path`; a failure or an abort kills the operation.
  private async fileOp(
    args: ReadonlyArray<string>,
    path: string,
    context: Context,
    options: FileOpOptions = {},
  ): Promise<Uint8Array> {
    const process = await this.spawn(SH, ["-c", FILE_OPS, "sh", ...args], {
      env: FILE_ENV,
    });
    const signal = context.abortSignal;
    const checkAbort = options.checkAbort !== false;
    let running = true;
    const stop = () => {
      if (running) {
        void this.kill(process);
      }
    };

    signal?.addEventListener("abort", stop, { once: true });

    try {
      const collected = collect(process, path, options.limit).finally(() => {
        running = false;
      });

      collected.catch(() => undefined);

      try {
        if (options.stdin) {
          await writeAll(process, options.stdin, () => {
            if (checkAbort && aborted(context)) {
              throw new FileError("aborted", "aborted", path);
            }
          });
        }
        await process.end();
      } catch (error) {
        if (isFileError(error)) {
          throw error;
        }

        // Writing fails when the operation already failed and closed its
        // stdin: its own message, once it ended, says why.
        stop();
        const result = await collected.catch(() => undefined);
        const message = result && guestMessage(result);

        throw message
          ? new FileError(fileErrorCode(message), message, path)
          : error;
      }

      const result = await collected;

      if (checkAbort && aborted(context)) {
        throw new FileError("aborted", "aborted", path);
      }

      if (result.code !== 0) {
        const message = guestMessage(result) || `exit code ${result.code}`;

        throw new FileError(fileErrorCode(message), message, path);
      }

      return result.stdout;
    } catch (error) {
      stop();
      throw error;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  // A file operation with Node's error results.
  private async file<Value>(
    path: string,
    context: Context,
    run: (resolved: string) => Promise<Value>,
  ): Promise<Result<Value, FileError>> {
    const resolved = this.resolve(path);

    if (aborted(context)) {
      return abortedFile(resolved);
    }

    try {
      return ok(await run(resolved));
    } catch (error) {
      if (isFileError(error)) {
        return err(error);
      }

      const cause = toError(error);

      return err(new FileError("unknown", cause.message, resolved, cause));
    }
  }

  private async stat(path: string, follow: boolean, context: Context) {
    const output = await this.fileOp(
      [follow ? "stat" : "lstat", path],
      path,
      context,
    );
    const parsed = parseStat(path, text(output));

    if (!parsed.ok) {
      throw parsed.error;
    }

    return parsed.value;
  }

  private readFile(path: string, context: Context) {
    return this.file(path, context, (resolved) =>
      this.fileOp(["read", resolved], resolved, context, {
        limit: READ_FILE_MAX,
      }),
    );
  }

  readTextFile(path: string, context: Context) {
    return this.readFile(path, context).then(
      (result): Result<string, FileError> =>
        result.ok ? ok(text(result.value)) : result,
    );
  }

  readBinaryFile(path: string, context: Context) {
    return this.readFile(path, context);
  }

  openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const noFollow = options?.noFollow === true;

    return this.file(path, context, async (resolved) => {
      const opened = await this.stat(resolved, !noFollow, context);

      if (opened.kind === "directory") {
        throw new FileError("is_directory", "Is a directory", resolved);
      }

      if (opened.kind !== "file") {
        throw new FileError(
          "invalid",
          noFollow ? "Too many levels of symbolic links" : "Not a regular file",
          resolved,
        );
      }

      return new MachineBinaryReader(this, resolved, noFollow);
    });
  }

  // Used by `MachineBinaryReader`.
  readerInfo(path: string, noFollow: boolean, context: Context) {
    return this.file(path, context, (resolved) =>
      this.stat(resolved, !noFollow, context),
    );
  }

  readerRead(
    path: string,
    noFollow: boolean,
    offset: number,
    length: number,
    context: Context,
  ) {
    return this.file(path, context, async (resolved) => {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0
      ) {
        throw new FileError(
          "invalid",
          "Offset and length must be non-negative safe integers",
          resolved,
        );
      }

      if (length === 0) {
        return new Uint8Array();
      }

      return this.fileOp(
        [
          "pread",
          resolved,
          String(offset),
          String(length),
          noFollow ? ",nofollow" : "",
        ],
        resolved,
        context,
      );
    });
  }

  private write(
    path: string,
    content: string | Uint8Array,
    append: boolean,
    context: Context,
  ) {
    const bytes =
      typeof content === "string" ? Buffer.from(content, "utf8") : content;

    return this.file(path, context, async (resolved) => {
      await this.fileOp(
        [append ? "append" : "write", resolved],
        resolved,
        context,
        { stdin: bytes, checkAbort: !append },
      );

      if (aborted(context)) {
        throw new FileError("aborted", "aborted", resolved);
      }
    });
  }

  writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.write(path, content, false, context);
  }

  appendFile(path: string, content: string | Uint8Array, context: Context) {
    return this.write(path, content, true, context);
  }

  fileInfo(path: string, context: Context) {
    return this.file(path, context, (resolved) =>
      this.stat(resolved, false, context),
    );
  }

  openDirReader(
    path: string,
    context: Context,
  ): Promise<Result<DirReader, FileError>> {
    return this.file(path, context, async (resolved) => {
      const output = await this.fileOp(["list", resolved], resolved, context);

      return new ListedDirReader(resolved, parseListing(resolved, output));
    });
  }

  canonicalPath(path: string, context: Context) {
    return this.file(path, context, async (resolved) =>
      text(
        await this.fileOp(["realpath", resolved], resolved, context),
      ).replace(/\0$/, ""),
    );
  }

  createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ) {
    return this.file(path, context, async (resolved) => {
      await this.fileOp(
        [options?.recursive === false ? "mkdir" : "mkdirs", resolved],
        resolved,
        context,
      );
    });
  }

  async exec(
    command: string | ReadonlyArray<string>,
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (aborted(context)) {
      return err(new ExecutionError("aborted", "aborted"));
    }

    const timeout = options?.timeout;

    if (timeout !== undefined) {
      if (!Number.isFinite(timeout) || timeout <= 0) {
        return err(
          new ExecutionError(
            "timeout",
            "Invalid timeout: must be a finite number of seconds",
          ),
        );
      }

      if (timeout * 1000 > MAX_TIMEOUT_MS) {
        return err(
          new ExecutionError(
            "timeout",
            `Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`,
          ),
        );
      }
    }

    const inheritEnv = options?.inheritEnv ?? true;
    const env = inheritEnv
      ? { ...this.shellEnv, ...options?.env }
      : { ...options?.env };
    const argv =
      typeof command === "string"
        ? [SH, "-c", RUN_SHELL, "sh", command]
        : [...command];
    const [program, ...args] = inheritEnv
      ? argv
      : [
          "env",
          "-i",
          ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
          ...argv,
        ];

    if (!program) {
      return err(new ExecutionError("spawn_error", "No command to run"));
    }

    let process: MachineProcess;

    try {
      const spawnOptions: MachineSpawnOptions = {
        cwd: options?.cwd ? this.resolve(options.cwd) : this.cwd,
      };

      if (inheritEnv) {
        spawnOptions.env = env;
      }

      process = await this.spawn(program, args, spawnOptions);
    } catch (error) {
      const cause = toError(error);

      return err(
        new ExecutionError(
          Predicate.isTagged(error, "WorkspaceStreamFailed")
            ? "spawn_error"
            : "unknown",
          cause.message,
          cause,
        ),
      );
    }

    const kill = () => this.kill(process);

    this.running.add(kill);

    try {
      return await this.follow(process, options, timeout, context, kill);
    } finally {
      this.running.delete(kill);
    }
  }

  private async follow(
    process: MachineProcess,
    options: ShellExecOptions | undefined,
    timeout: number | undefined,
    context: Context,
    kill: () => Promise<void>,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    type Stop = { stop: ExecutionError };

    const { promise: stopped, resolve: settle } = Promise.withResolvers<Stop>();
    let failure: ExecutionError | undefined;
    let exitCode: number | undefined;
    const stopWith = (error: ExecutionError) => {
      if (failure) {
        return;
      }

      failure = error;
      settle({ stop: error });

      if (exitCode === undefined) {
        void kill();
      }
    };
    const onAbort = () => stopWith(new ExecutionError("aborted", "aborted"));
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(
            () => stopWith(new ExecutionError("timeout", `timeout:${timeout}`)),
            timeout * 1000,
          );

    context.abortSignal?.addEventListener("abort", onAbort, { once: true });
    void process.end().catch(() => undefined);

    const decoders = {
      stdout: new TextDecoder(),
      stderr: new TextDecoder(),
    };
    const emit = (stream: "stdout" | "stderr", text: string) => {
      if (text === "" || failure || !options?.onOutput) {
        return;
      }

      try {
        options.onOutput(text, context, { stream });
      } catch (error) {
        const cause = toError(error);

        stopWith(new ExecutionError("callback_error", cause.message, cause));
      }
    };

    const events = process.events[Symbol.asyncIterator]();

    try {
      while (!failure) {
        const next = events.next();
        const grace =
          exitCode === undefined
            ? []
            : [
                new Promise<"quiet">((resolve) => {
                  setTimeout(() => resolve("quiet"), EXIT_GRACE_MS);
                }),
              ];
        const step = await Promise.race([next, stopped, ...grace]);

        if (step === "quiet") {
          break;
        }

        if ("stop" in step) {
          return err(step.stop);
        }

        if (step.done) {
          break;
        }

        const event = step.value;

        if (event.kind === "exited") {
          exitCode = event.code;
        } else {
          emit(
            event.kind,
            decoders[event.kind].decode(event.data, { stream: true }),
          );
        }
      }

      emit("stdout", decoders.stdout.decode());
      emit("stderr", decoders.stderr.decode());

      if (failure) {
        return err(failure);
      }

      if (exitCode === undefined) {
        return err(
          new ExecutionError(
            "unknown",
            "The workspace stopped while the command ran",
          ),
        );
      }

      return ok({ exitCode });
    } catch (error) {
      const cause = toError(error);

      return err(new ExecutionError("unknown", cause.message, cause));
    } finally {
      clearTimeout(timer);
      context.abortSignal?.removeEventListener("abort", onAbort);
      void events.return?.()?.catch(() => undefined);
    }
  }

  // Kills the commands this environment runs; they settle with their killed
  // status, as in Node.
  async cleanup(_context: Context) {
    const kills = [...this.running];

    this.running.clear();
    await Promise.all(kills.map((kill) => kill()));
  }
}

class MachineBinaryReader implements BinaryReader {
  private closed = false;

  constructor(
    private readonly env: MachineEnv,
    private readonly path: string,
    private readonly noFollow: boolean,
  ) {}

  private closedResult() {
    return this.closed
      ? err<never, FileError>(
          new FileError("invalid", "Binary reader is closed", this.path),
        )
      : undefined;
  }

  async info(context: Context) {
    return (
      this.closedResult() ??
      this.env.readerInfo(this.path, this.noFollow, context)
    );
  }

  async read(offset: number, length: number, context: Context) {
    return (
      this.closedResult() ??
      this.env.readerRead(this.path, this.noFollow, offset, length, context)
    );
  }

  async close(_context: Context) {
    this.closed = true;
  }
}

class ListedDirReader implements DirReader {
  private closed = false;
  private position = 0;

  constructor(
    private readonly path: string,
    private readonly entries: ReadonlyArray<FileInfo>,
  ) {}

  async next(maxEntries: number, context: Context) {
    if (aborted(context)) {
      return abortedFile(this.path);
    }

    if (this.closed) {
      return err<never, FileError>(
        new FileError("invalid", "Directory reader is closed", this.path),
      );
    }

    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      return err<never, FileError>(
        new FileError(
          "invalid",
          "maxEntries must be a positive safe integer",
          this.path,
        ),
      );
    }

    const entries = this.entries.slice(
      this.position,
      this.position + maxEntries,
    );

    this.position += entries.length;

    return ok({ entries, done: this.position >= this.entries.length });
  }

  async close(_context: Context) {
    this.closed = true;
  }
}

async function writeAll(
  process: MachineProcess,
  bytes: Uint8Array,
  beforeChunk: () => void,
) {
  for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK) {
    beforeChunk();

    await process.write(bytes.subarray(offset, offset + WRITE_CHUNK));
  }
}

async function collect(
  process: MachineProcess,
  path: string,
  limit = Number.POSITIVE_INFINITY,
) {
  const stdout: Array<Uint8Array> = [];
  const stderr: Array<Uint8Array> = [];
  let size = 0;
  let code: number | undefined;

  for await (const event of process.events) {
    if (event.kind === "exited") {
      code = event.code;
    } else if (event.kind === "stdout") {
      size += event.data.length;

      if (size > limit) {
        throw new FileError("unknown", "File size is greater than 2 GiB", path);
      }
      stdout.push(event.data);
    } else {
      stderr.push(event.data);
    }
  }

  if (code === undefined) {
    throw new Error("The workspace stopped during a file operation");
  }

  return {
    code,
    stdout: concat(stdout),
    stderr: Buffer.from(concat(stderr)).toString("utf8"),
  };
}

// The last line a failed operation wrote to stderr.
const guestMessage = (result: { code: number; stderr: string }) =>
  result.code === 0 ? "" : (result.stderr.trim().split("\n").at(-1) ?? "");

async function drain(process: MachineProcess) {
  await process.end().catch(() => undefined);

  for await (const _event of process.events) {
    // Waits for the process to end.
  }
}
