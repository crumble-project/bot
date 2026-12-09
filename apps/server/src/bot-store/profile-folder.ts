import { createHash, randomUUID } from "node:crypto";
import { Schema } from "effect";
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
import { avatarDefinitionSchema } from "../shared/avatar-definition";
import type { BotAvatarDefinition } from "../contract/avatar";

export type BotProfile = {
  name: string;
  description: string;
  instructions: string;
  memory: string;
  avatar: BotAvatarDefinition;
};

export type ProfilePatch = {
  [K in keyof Omit<BotProfile, "avatar">]?: string | undefined;
} & {
  avatar?: BotAvatarDefinition | undefined;
};

export class ProfileConflict extends Schema.TaggedError<ProfileConflict>()(
  "ProfileConflict",
  {
    agentId: Schema.String,
    expectedProfileRevision: Schema.String,
    actualProfileRevision: Schema.String,
  },
) {}

export function profileRevision(profile: BotProfile): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        profile.name,
        profile.description,
        profile.instructions,
        profile.memory,
        avatarDefinitionSchema.parse(profile.avatar),
      ]),
    )
    .digest("hex");
}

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

export function formatProfileSoul(profile: BotProfile): string {
  return `---\nversion: 1\nname: ${quoted(profile.name)}\ndescription: ${quoted(profile.description)}\n---\n${profile.instructions}`;
}

function readProfileText(root: string, id: string): Omit<BotProfile, "avatar"> {
  const directory = profilePath(root, id);
  if (!existingDirectory(directory)) {
    throw new Error(`Missing bot profile: ${id}`);
  }
  return parseProfileText(
    readText(join(directory, "SOUL.md")),
    readText(join(directory, "MEMORY.md")),
  );
}

export function parseProfileText(
  text: string,
  memory: string,
): Omit<BotProfile, "avatar"> {
  const match = /^---\r?\n([\s\S]*?\r?\n)---\r?\n/.exec(text);
  if (!match?.[1]) {
    throw new Error("Missing SOUL.md frontmatter");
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
    throw new Error("Invalid SOUL.md frontmatter");
  }
  return {
    name: metadata.name,
    description: metadata.description,
    instructions: text.slice(match[0].length),
    memory,
  };
}

export const profileFiles = ["SOUL.md", "MEMORY.md", "avatar.json"] as const;
export type ProfileFile = (typeof profileFiles)[number];

export function readProfileFile(
  root: string,
  id: string,
  path: ProfileFile,
): string {
  if (!profileFiles.includes(path)) {
    throw new Error("Not a profile filename");
  }
  const directory = profilePath(root, id);
  if (!existingDirectory(directory)) {
    throw new Error(`Missing bot profile: ${id}`);
  }
  return readText(join(directory, path));
}

export function readProfile(root: string, id: string): BotProfile {
  return {
    ...readProfileText(root, id),
    avatar: readAvatar(profilePath(root, id)),
  };
}

function readAvatar(directory: string): BotAvatarDefinition {
  return avatarDefinitionSchema.parse(
    JSON.parse(readText(join(directory, "avatar.json"))),
  );
}

export function migrateProfileAvatar(
  root: string,
  id: string,
  avatar: BotAvatarDefinition,
): void {
  const directory = profilePath(root, id);
  if (!existingDirectory(directory)) {
    throw new Error(`Missing bot profile: ${id}`);
  }
  const path = join(directory, "avatar.json");
  const validated = avatarDefinitionSchema.parse(avatar);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    replaceText(path, JSON.stringify(validated) + "\n");
  }
  if (JSON.stringify(readAvatar(directory)) !== JSON.stringify(validated)) {
    throw new Error(`Existing bot avatar differs: ${id}`);
  }
  syncPath(path);
  syncPath(directory, true);
  syncPath(root, true);
}

export function migrateProfile(
  root: string,
  id: string,
  profile: BotProfile,
): void {
  if (existingDirectory(profilePath(root, id))) {
    const existing = readProfileText(root, id);
    if (
      existing.name !== profile.name ||
      existing.description !== profile.description ||
      existing.instructions !== profile.instructions ||
      existing.memory !== profile.memory
    ) {
      throw new Error(`Existing bot profile differs: ${id}`);
    }
    migrateProfileAvatar(root, id, profile.avatar);
  }
  initializeProfile(root, id, profile);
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
    existing.memory !== profile.memory ||
    JSON.stringify(existing.avatar) !==
      JSON.stringify(avatarDefinitionSchema.parse(profile.avatar))
  ) {
    throw new Error(`Existing bot profile differs: ${id}`);
  }
  const directory = profilePath(root, id);
  syncPath(join(directory, "SOUL.md"));
  syncPath(join(directory, "MEMORY.md"));
  syncPath(join(directory, "avatar.json"));
  syncPath(directory, true);
  syncPath(root, true);
  syncPath(dirname(root), true);
}

export function initializeProfile(
  root: string,
  id: string,
  profile: BotProfile,
): void {
  profile = {
    ...profile,
    avatar: avatarDefinitionSchema.parse(profile.avatar),
  };
  const directory = profilePath(root, id);
  mkdirSync(root, { recursive: true });
  if (existingDirectory(directory)) {
    verifyExisting(root, id, profile);
    return;
  }
  const temporary = mkdtempSync(join(root, ".profile-"));
  try {
    writeFileSync(join(temporary, "SOUL.md"), formatProfileSoul(profile), {
      flag: "wx",
    });
    writeFileSync(join(temporary, "MEMORY.md"), profile.memory, { flag: "wx" });
    writeFileSync(
      join(temporary, "avatar.json"),
      JSON.stringify(profile.avatar) + "\n",
      { flag: "wx" },
    );
    syncPath(join(temporary, "avatar.json"));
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
  patch: ProfilePatch,
  expectedProfileRevision?: string,
): void {
  const current = readProfile(root, id);
  const actualProfileRevision = profileRevision(current);
  if (
    expectedProfileRevision !== undefined &&
    expectedProfileRevision !== actualProfileRevision
  ) {
    throw new ProfileConflict({
      agentId: id,
      expectedProfileRevision,
      actualProfileRevision,
    });
  }
  const next: BotProfile = {
    name: patch.name ?? current.name,
    description: patch.description ?? current.description,
    instructions: patch.instructions ?? current.instructions,
    memory: patch.memory ?? current.memory,
    avatar:
      patch.avatar === undefined
        ? current.avatar
        : avatarDefinitionSchema.parse({
            material: current.avatar.material,
            ...patch.avatar,
          }),
  };
  const directory = profilePath(root, id);
  const changes: Array<{ name: string; text: string }> = [];
  if (
    next.name !== current.name ||
    next.description !== current.description ||
    next.instructions !== current.instructions
  ) {
    changes.push({ name: "SOUL.md", text: formatProfileSoul(next) });
  }
  if (next.memory !== current.memory) {
    changes.push({ name: "MEMORY.md", text: next.memory });
  }
  if (JSON.stringify(next.avatar) !== JSON.stringify(current.avatar)) {
    changes.push({
      name: "avatar.json",
      text: JSON.stringify(next.avatar) + "\n",
    });
  }
  if (changes.length === 0) {
    syncPath(directory, true);
    return;
  }
  const temporary = mkdtempSync(join(directory, ".profile-update-"));
  const published: Array<string> = [];
  let preserveBackups = false;
  try {
    for (const { name, text } of changes) {
      const backup = join(temporary, `${name}.bak`);
      writeFileSync(backup, readFileSync(join(directory, name)), {
        flag: "wx",
      });
      syncPath(backup);
      const staged = join(temporary, name);
      writeFileSync(staged, text, { flag: "wx" });
      syncPath(staged);
    }
    for (const { name } of changes) {
      renameSync(join(temporary, name), join(directory, name));
      published.push(name);
    }
    syncPath(directory, true);
  } catch (error) {
    const rollbackErrors: Array<unknown> = [];
    for (const name of published.reverse()) {
      try {
        renameSync(join(temporary, `${name}.bak`), join(directory, name));
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (published.length > 0) {
      try {
        syncPath(directory, true);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      preserveBackups = true;
      throw new AggregateError(
        [error, ...rollbackErrors],
        `Profile update rollback failed; remaining backups retained at ${temporary}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    if (!preserveBackups) {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
}

export function removeProfile(root: string, id: string): void {
  const directory = profilePath(root, id);
  if (!existingDirectory(directory)) {
    return;
  }
  rmSync(directory, { recursive: true });
  syncPath(root, true);
}
