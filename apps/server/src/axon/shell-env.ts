import fs from "node:fs/promises";
import path from "node:path";
import { shellQuote } from "../shared/shell";
import { syncDirectory } from "./storage";

export const GUEST_SHELL_ENV_FILE = "/run/crumble-shell.env";

const FORBIDDEN_EXACT_ENV_VARS = new Set([
  "SOMA_TOKEN",
  "SOMA_URL",
  "SOMA_HOST",
  "BASH_ENV",
  "ENV",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "SSH_AUTH_SOCK",
]);

const PRIVATE_KEY_VAR_PATTERN =
  /(^|_)(PRIVATE_KEY|PRIV_KEY|SSH_KEY|USER_KEY|SIGNING_KEY|PGP_KEY|GPG_KEY)(_|$)/;

const PRIVATE_KEY_VALUE_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|-----BEGIN PGP PRIVATE KEY BLOCK-----/;

const VALID_POSIX_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type SanitizedGuestEnv = {
  env: Record<string, string>;
  stripped: Array<string>;
};

export type GuestShellEnvInput = {
  credentialsEnv?: Record<string, string | undefined> | undefined;
  proxyEnv?: Record<string, string | undefined> | undefined;
  extraEnv?: Record<string, string | undefined> | undefined;
};

export type FormatGuestShellEnvOptions = {
  rejectForbidden?: boolean | undefined;
};

export type WriteGuestShellEnvOptions = FormatGuestShellEnvOptions & {
  mode?: number | undefined;
};

export type FormattedGuestShellEnv = {
  content: string;
  keys: Array<string>;
  stripped: Array<string>;
};

export type WrittenGuestShellEnv = {
  path: string;
  keys: Array<string>;
  stripped: Array<string>;
};

export function isForbiddenGuestEnv(name: string, value: string): boolean {
  const upper = name.toUpperCase();
  if (FORBIDDEN_EXACT_ENV_VARS.has(upper) || upper.startsWith("SOMA_")) {
    return true;
  }
  if (PRIVATE_KEY_VAR_PATTERN.test(upper)) {
    return true;
  }
  return PRIVATE_KEY_VALUE_PATTERN.test(value);
}

export function sanitizeGuestEnv(
  env: Record<string, string | undefined>,
): SanitizedGuestEnv {
  const clean: Record<string, string> = {};
  const stripped: Array<string> = [];

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (isForbiddenGuestEnv(key, value)) {
      stripped.push(key);
      continue;
    }
    if (!VALID_POSIX_ENV_NAME.test(key)) {
      throw new Error(`Invalid POSIX environment variable name: ${key}`);
    }
    if (value.includes("\0")) {
      throw new Error(
        `Environment variable ${key} contains an invalid NUL byte`,
      );
    }
    clean[key] = value;
  }

  return { env: clean, stripped };
}

export function buildGuestShellEnv(
  input: GuestShellEnvInput,
): SanitizedGuestEnv {
  return sanitizeGuestEnv({
    ...input.proxyEnv,
    ...input.credentialsEnv,
    ...input.extraEnv,
  });
}

export function formatGuestShellEnv(
  env: Record<string, string | undefined>,
  options: FormatGuestShellEnvOptions = {},
): FormattedGuestShellEnv {
  const { env: clean, stripped } = sanitizeGuestEnv(env);
  if (options.rejectForbidden && stripped.length > 0) {
    throw new Error(
      `Forbidden environment variables for guest: ${stripped.join(", ")}`,
    );
  }

  const keys = Object.keys(clean).toSorted();
  const content = keys
    .map((key) => `export ${key}=${shellQuote(clean[key] ?? "")}\n`)
    .join("");

  return { content, keys, stripped };
}

export async function writeGuestShellEnv(
  filePath: string,
  env: Record<string, string | undefined>,
  options: WriteGuestShellEnvOptions = {},
): Promise<WrittenGuestShellEnv> {
  const mode = options.mode ?? 0o600;
  const { content, keys, stripped } = formatGuestShellEnv(env, options);
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.${crypto.randomUUID()}.tmp`,
  );

  try {
    const file = await fs.open(tempPath, "wx", mode);
    try {
      await file.writeFile(content, "utf8");
      await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }

    await fs.rename(tempPath, resolved);
    await syncDirectory(dir);
  } finally {
    await fs.rm(tempPath, { force: true });
  }

  return { path: resolved, keys, stripped };
}
