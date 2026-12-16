import type { Context } from "@earendil-works/chord/context";

// The part of a bot's workspace that Crumble's own code reads and runs in:
// attachments, sent files, skills, packages, notes, scripts, and the desktop.
// The model's workspace tools run in `axon guest`, not through this. Machine
// workspaces implement it with plain process execution (`machine-env.ts`);
// tests use other implementations, so errors are checked by `code`, never
// with `instanceof`.

export type Result<Value, Failure> =
  | { ok: true; value: Value }
  | { ok: false; error: Failure };

export const ok = <Value, Failure = never>(
  value: Value,
): Result<Value, Failure> => ({ ok: true, value });

export const err = <Value = never, Failure = unknown>(
  error: Failure,
): Result<Value, Failure> => ({ ok: false, error });

export function getOrThrow<Value, Failure>(
  result: Result<Value, Failure>,
): Value {
  if (result.ok) {
    return result.value;
  }

  throw toError(result.error);
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export type FileErrorCode =
  | "aborted"
  | "not_found"
  | "permission_denied"
  | "not_directory"
  | "is_directory"
  | "invalid"
  | "not_supported"
  | "unknown";

export class FileError extends Error {
  constructor(
    public code: FileErrorCode,
    message: string,
    public path?: string,
    cause?: Error,
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = "FileError";
  }
}

export type ExecutionErrorCode =
  | "aborted"
  | "timeout"
  | "shell_unavailable"
  | "spawn_error"
  | "callback_error"
  | "unknown";

export class ExecutionError extends Error {
  constructor(
    public code: ExecutionErrorCode,
    message: string,
    cause?: Error,
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = "ExecutionError";
  }
}

export type FileKind = "file" | "directory" | "symlink";

export type FileInfo = {
  name: string;
  path: string;
  kind: FileKind;
  size: number;
  mtimeMs: number;
};

export interface BinaryReader {
  info(context: Context): Promise<Result<FileInfo, FileError>>;
  read(
    offset: number,
    length: number,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>>;
  close(context: Context): Promise<void>;
}

export interface DirReader {
  next(
    maxEntries: number,
    context: Context,
  ): Promise<Result<{ entries: Array<FileInfo>; done: boolean }, FileError>>;
  close(context: Context): Promise<void>;
}

// Output the environment left out before a chunk, with `window`.
export type ShellOutputSkip = {
  bytes: number;
  newlines: number;
  endsWithNewline: boolean;
};

export type ShellOutputInfo = {
  stream: "stdout" | "stderr";
  skipped?: ShellOutputSkip;
};

// The tail of the output a caller keeps, and how often it reads it. A hint:
// an environment may send less output, no faster; `MachineEnv` sends all.
export type ShellOutputWindow = {
  maxBytes: number;
  maxLines: number;
  minIntervalMs: number;
  bytesPerSecond: number;
};

export type ShellExecOptions = {
  cwd?: string;
  env?: Record<string, string>;
  inheritEnv?: boolean;
  // Seconds.
  timeout?: number;
  onOutput?: (text: string, context: Context, info: ShellOutputInfo) => void;
  window?: ShellOutputWindow;
};

export type ShellExecResult = { exitCode: number };

export interface WorkspaceEnv {
  readonly id: string;
  cwd: string;
  readTextFile(
    path: string,
    context: Context,
  ): Promise<Result<string, FileError>>;
  readBinaryFile(
    path: string,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>>;
  openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>>;
  writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>>;
  appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>>;
  fileInfo(
    path: string,
    context: Context,
  ): Promise<Result<FileInfo, FileError>>;
  openDirReader(
    path: string,
    context: Context,
  ): Promise<Result<DirReader, FileError>>;
  canonicalPath(
    path: string,
    context: Context,
  ): Promise<Result<string, FileError>>;
  createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>>;
  exec(
    command: string | ReadonlyArray<string>,
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>>;
  cleanup(context: Context): Promise<void>;
}
