import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type BotProfile = {
  name: string;
  description: string;
  instructions: string;
  memory: string;
};

function profilePath(root: string, id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) {
    throw new Error("Invalid bot profile id");
  }
  existingDirectory(root);
  return join(root, id);
}

function existingDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Not a profile directory: ${path}`);
  }
  return true;
}

function readText(path: string): string {
  if (!lstatSync(path).isFile()) {
    throw new Error(`Not a profile file: ${path}`);
  }
  return readFileSync(path, "utf8");
}

function quoted(value: string): string {
  return JSON.stringify(value).replaceAll(
    /[\u0085\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function soul(profile: BotProfile): string {
  return `---\nversion: 1\nname: ${quoted(profile.name)}\ndescription: ${quoted(profile.description)}\n---\n${profile.instructions}`;
}

export function readProfile(root: string, id: string): BotProfile {
  const directory = profilePath(root, id);
  if (!existingDirectory(directory)) {
    throw new Error(`Missing bot profile: ${id}`);
  }
  const text = readText(join(directory, "SOUL.md"));
  const match = /^---\r?\n([\s\S]*?\r?\n)---\r?\n/.exec(text);
  if (!match?.[1]) {
    throw new Error(`Missing SOUL.md frontmatter: ${id}`);
  }
  const metadata = Bun.YAML.parse(match[1]);
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    metadata.version !== 1 ||
    !("name" in metadata) ||
    typeof metadata.name !== "string" ||
    !("description" in metadata) ||
    typeof metadata.description !== "string"
  ) {
    throw new Error(`Invalid SOUL.md frontmatter: ${id}`);
  }
  return {
    name: metadata.name,
    description: metadata.description,
    instructions: text.slice(match[0].length),
    memory: readText(join(directory, "MEMORY.md")),
  };
}

function syncPath(path: string, directory = false): void {
  const descriptor = openSync(path, "r");
  try {
    try {
      fsyncSync(descriptor);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
      if (
        !directory ||
        !(
          typeof code === "string" &&
          ["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF"].includes(code)
        )
      ) {
        throw error;
      }
    }
  } finally {
    closeSync(descriptor);
  }
}

function verifyExisting(root: string, id: string, profile: BotProfile): void {
  const existing = readProfile(root, id);
  if (
    existing.name !== profile.name ||
    existing.description !== profile.description ||
    existing.instructions !== profile.instructions ||
    existing.memory !== profile.memory
  ) {
    throw new Error(`Existing bot profile differs: ${id}`);
  }
  const directory = profilePath(root, id);
  syncPath(join(directory, "SOUL.md"));
  syncPath(join(directory, "MEMORY.md"));
  syncPath(directory, true);
  syncPath(root, true);
  syncPath(dirname(root), true);
}

export function initializeProfile(
  root: string,
  id: string,
  profile: BotProfile,
): void {
  const directory = profilePath(root, id);
  mkdirSync(root, { recursive: true });
  if (existingDirectory(directory)) {
    verifyExisting(root, id, profile);
    return;
  }
  const temporary = mkdtempSync(join(root, ".profile-"));
  try {
    writeFileSync(join(temporary, "SOUL.md"), soul(profile), { flag: "wx" });
    writeFileSync(join(temporary, "MEMORY.md"), profile.memory, { flag: "wx" });
    syncPath(join(temporary, "SOUL.md"));
    syncPath(join(temporary, "MEMORY.md"));
    syncPath(temporary, true);
    if (existingDirectory(directory)) {
      verifyExisting(root, id, profile);
      return;
    }
    try {
      renameSync(temporary, directory);
    } catch (error) {
      if (!existingDirectory(directory)) {
        throw error;
      }
      verifyExisting(root, id, profile);
      return;
    }
    verifyExisting(root, id, profile);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function replaceText(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx" });
    syncPath(temporary);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function updateProfile(
  root: string,
  id: string,
  patch: { [K in keyof BotProfile]?: string | undefined },
): void {
  const current = readProfile(root, id);
  const next: BotProfile = {
    name: patch.name ?? current.name,
    description: patch.description ?? current.description,
    instructions: patch.instructions ?? current.instructions,
    memory: patch.memory ?? current.memory,
  };
  const directory = profilePath(root, id);
  if (
    next.name !== current.name ||
    next.description !== current.description ||
    next.instructions !== current.instructions
  ) {
    replaceText(join(directory, "SOUL.md"), soul(next));
  }
  if (next.memory !== current.memory) {
    replaceText(join(directory, "MEMORY.md"), next.memory);
  }
  syncPath(directory, true);
}

export function removeProfile(root: string, id: string): void {
  const directory = profilePath(root, id);
  if (!existingDirectory(directory)) {
    return;
  }
  rmSync(directory, { recursive: true });
  syncPath(root, true);
}
