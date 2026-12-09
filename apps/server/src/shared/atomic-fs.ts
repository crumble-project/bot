import { closeSync, fsyncSync, openSync } from "node:fs";

export function syncPath(path: string, isDirectory = false): void {
  const descriptor = openSync(path, "r");

  try {
    try {
      fsyncSync(descriptor);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : undefined;

      if (
        !isDirectory ||
        typeof code !== "string" ||
        !["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF"].includes(code)
      ) {
        throw error;
      }
    }
  } finally {
    closeSync(descriptor);
  }
}

export function yamlQuote(value: string): string {
  return JSON.stringify(value).replaceAll(
    /[\u0085\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
