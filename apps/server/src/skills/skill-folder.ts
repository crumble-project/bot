import {
  closeSync,
  fsyncSync,
  openSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { skillDocumentInput, skillInput } from "../contract/skills";
import type { SkillInput } from "../contract/skills";
import {
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_NAME_CHARS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_DOCUMENTS,
} from "../shared/limits";

function directory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  if (!stat.isDirectory()) {
    throw new Error(`Not a skill directory: ${path}`);
  }
  return true;
}

function paths(root: string, agentId: string, id: string) {
  for (const value of [agentId, id]) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value)) {
      throw new Error("Invalid bot or skill id");
    }
  }
  if (!directory(root) || !directory(join(root, agentId))) {
    throw new Error(`Missing bot profile: ${agentId}`);
  }
  const parent = join(root, agentId, "skills");
  directory(parent);
  return {
    parent,
    live: join(parent, id),
    backup: join(parent, `.skill-${id}.backup`),
  };
}

function validated(input: SkillInput): SkillInput {
  skillInput.parse(input);
  if (
    input.name.length > MAX_SKILL_NAME_CHARS ||
    input.description.length > MAX_SKILL_DESCRIPTION_CHARS
  ) {
    throw new Error("Skill metadata exceeds character limits");
  }
  return {
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    documents: input.documents.map(({ path, content }) => ({ path, content })),
  };
}

function text(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) {
    throw new Error(`Not a bounded skill file: ${path}`);
  }
  return readFileSync(path, "utf8");
}

function read(directoryPath: string): SkillInput {
  if (!directory(directoryPath)) {
    throw new Error("Missing skill folder");
  }
  for (const entry of readdirSync(directoryPath)) {
    if (entry !== "SKILL.md" && entry !== "references") {
      throw new Error(`Unmanaged skill entry: ${entry}`);
    }
  }
  const source = text(join(directoryPath, "SKILL.md"));
  const references = join(directoryPath, "references");
  const entries = directory(references) ? readdirSync(references) : [];
  if (entries.length > MAX_SKILL_DOCUMENTS) {
    throw new Error("Too many skill documents");
  }
  const documents = entries.sort().map((entry) => {
    const path = `references/${entry}`;
    skillDocumentInput.shape.path.parse(path);
    return { path, content: text(join(references, entry)) };
  });
  return parseSkillText(source, documents);
}

export function parseSkillText(
  source: string,
  documents: SkillInput["documents"],
): SkillInput {
  const match = /^---\r?\n([\s\S]*?\r?\n)---\r?\n/.exec(source);
  if (!match?.[1]) {
    throw new Error("Missing SKILL.md frontmatter");
  }
  const metadata = Bun.YAML.parse(match[1]);
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("name" in metadata) ||
    typeof metadata.name !== "string" ||
    !("description" in metadata) ||
    typeof metadata.description !== "string"
  ) {
    throw new Error("Invalid SKILL.md metadata");
  }
  return validated({
    name: metadata.name,
    description: metadata.description,
    instructions: source.slice(match[0].length),
    documents,
  });
}

type Paths = ReturnType<typeof paths>;

function recover(location: Paths): void {
  if (!directory(location.backup)) {
    return;
  }
  read(location.backup);
  if (!directory(location.live)) {
    renameSync(location.backup, location.live);
  } else {
    read(location.live);
    rmSync(location.backup, { recursive: true });
  }
}

function quoted(value: string): string {
  return JSON.stringify(value).replaceAll(
    /[\u0085\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function formatSkillText(input: SkillInput): string {
  return `---\nname: ${quoted(input.name)}\ndescription: ${quoted(input.description)}\n---\n${input.instructions}`;
}

function syncPath(path: string, isDirectory = false): void {
  const descriptor = openSync(path, "r");
  try {
    try {
      fsyncSync(descriptor);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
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

function syncPackage(path: string, input: SkillInput): void {
  syncPath(join(path, "SKILL.md"));
  for (const document of input.documents) {
    syncPath(join(path, document.path));
  }
  const references = join(path, "references");
  if (directory(references)) {
    syncPath(references, true);
  }
  syncPath(path, true);
}

function syncParents(location: Paths): void {
  syncPath(location.parent, true);
  syncPath(dirname(location.parent), true);
}

function stage(location: Paths, input: SkillInput): string {
  mkdirSync(location.parent, { recursive: true });
  const temporary = mkdtempSync(join(location.parent, ".skill-"));
  try {
    writeFileSync(join(temporary, "SKILL.md"), formatSkillText(input), {
      flag: "wx",
    });
    if (input.documents.length) {
      mkdirSync(join(temporary, "references"));
    }
    for (const document of input.documents) {
      writeFileSync(join(temporary, document.path), document.content, {
        flag: "wx",
      });
    }
    read(temporary);
    syncPackage(temporary, input);
    return temporary;
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function readSkillFolder(
  root: string,
  agentId: string,
  id: string,
): SkillInput {
  const location = paths(root, agentId, id);
  recover(location);
  return read(location.live);
}

function ordered(input: SkillInput) {
  return {
    ...input,
    documents: [...input.documents].sort((a, b) =>
      a.path.localeCompare(b.path),
    ),
  };
}

function same(a: SkillInput, b: SkillInput): boolean {
  return JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
}

export function initializeSkillFolder(
  root: string,
  agentId: string,
  id: string,
  input: SkillInput,
): void {
  input = validated(input);
  const location = paths(root, agentId, id);
  recover(location);
  if (directory(location.live)) {
    if (!same(read(location.live), input)) {
      throw new Error("Existing skill differs");
    }
    syncPackage(location.live, input);
    syncParents(location);
    return;
  }
  const temporary = stage(location, input);
  try {
    renameSync(temporary, location.live);
    if (!same(read(location.live), input)) {
      throw new Error("Published skill differs");
    }
    syncParents(location);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function updateSkillFolder(
  root: string,
  agentId: string,
  id: string,
  input: SkillInput,
): void {
  input = validated(input);
  const location = paths(root, agentId, id);
  recover(location);
  const current = read(location.live);
  if (same(current, input)) {
    return;
  }
  const temporary = stage(location, input);
  try {
    renameSync(location.live, location.backup);
    try {
      renameSync(temporary, location.live);
    } catch (error) {
      renameSync(location.backup, location.live);
      throw error;
    }
    rmSync(location.backup, { recursive: true });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function removeSkillFolder(
  root: string,
  agentId: string,
  id: string,
): void {
  const location = paths(root, agentId, id);
  recover(location);
  if (!directory(location.live)) {
    return;
  }
  read(location.live);
  rmSync(location.live, { recursive: true });
}
