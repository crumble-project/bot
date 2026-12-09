import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { logWarning } from "../shared/process-log";
import { join, relative, resolve } from "node:path";
import { Context, Effect, Layer } from "effect";
import { skillDocumentInput } from "../contract/skills";
import type { SkillDocument } from "./skill-repository";
import { MAX_SKILL_DOCUMENTS, MAX_SKILL_FILE_BYTES } from "../shared/limits";

export type DefaultSkill = {
  id: string;
  name: string;
  description?: string | undefined;
  instructions: string;
  documents: Array<SkillDocument>;
  path: string;
};

const MAX_SKILLS = 100;

function loadDocuments(skillDir: string): Array<SkillDocument> {
  const directory = join(skillDir, "references");

  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    return [];
  }

  const files = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (files.length > MAX_SKILL_DOCUMENTS) {
    throw new Error(`Too many reference documents in ${directory}`);
  }

  return files.map((name) => {
    const file = join(directory, name);
    const content = readFileSync(file, "utf8");

    const document = skillDocumentInput.safeParse({
      path: `references/${name}`,
      content,
    });

    if (!document.success) {
      throw new Error(`Invalid common skill document: ${file}`);
    }

    return document.data;
  });
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function parseSkillMarkdown(source: string) {
  const trimmed = source.trim();

  if (!trimmed.startsWith("---\n") && !trimmed.startsWith("---\r\n")) {
    return { fields: new Map<string, string>(), body: trimmed };
  }

  const match = trimmed.match(FRONTMATTER);

  if (!match) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(match[1] ?? "");
  } catch {
    return null;
  }

  const fields = new Map<string, string>();
  if (parsed && typeof parsed === "object") {
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        const text = value.trim();
        if (text) {
          fields.set(key, text);
        }
      }
    }
  }

  return {
    fields,
    body: trimmed.slice(match[0].length).trim(),
  };
}

function parseSkill(
  file: string,
  root: string,
  directory: string,
): DefaultSkill {
  const source = readFileSync(file, "utf8");

  if (Buffer.byteLength(source, "utf8") > MAX_SKILL_FILE_BYTES) {
    throw new Error(`Common skill is too large: ${file}`);
  }

  const parsed = parseSkillMarkdown(source);

  if (!parsed) {
    throw new Error(`Invalid common skill frontmatter: ${file}`);
  }
  const { fields, body } = parsed;

  if (!body) {
    throw new Error(`Common skill has no instructions: ${file}`);
  }
  const path = relative(root, file);

  return {
    id: `common:${path}`,
    name: fields.get("name") ?? directory,
    description: fields.get("description"),
    instructions: body,
    documents: loadDocuments(join(root, directory)),
    path,
  };
}

const isDirectoryEntry = (root: string, entry: Dirent) => {
  if (entry.isDirectory()) {
    return true;
  }

  if (!entry.isSymbolicLink()) {
    return false;
  }

  const target = join(root, entry.name);

  return existsSync(target) && statSync(target).isDirectory();
};

export function loadDefaultSkills(root: string): Array<DefaultSkill> {
  const resolved = resolve(root);

  if (!existsSync(resolved)) {
    return [];
  }

  const entries = readdirSync(resolved, { withFileTypes: true })
    .filter((entry) => isDirectoryEntry(resolved, entry))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (entries.length > MAX_SKILLS) {
    throw new Error(`Too many common skills in ${resolved}`);
  }

  return entries.flatMap((entry) => {
    const file = join(resolved, entry.name, "SKILL.md");

    if (!existsSync(file) || !statSync(file).isFile()) {
      return [];
    }

    return [parseSkill(file, resolved, entry.name)];
  });
}

export class DefaultSkills extends Context.Service<
  DefaultSkills,
  { readonly list: Effect.Effect<Array<DefaultSkill>> }
>()("crumble/skills/DefaultSkills") {
  static fixed(skills: Array<DefaultSkill>) {
    return DefaultSkills.of({ list: Effect.succeed(skills) });
  }

  static layer(root: string, explicit: boolean) {
    return Layer.effect(
      DefaultSkills,
      Effect.sync(() => {
        if (explicit && !existsSync(root)) {
          throw new Error(
            `Configured common skills directory does not exist: ${root}`,
          );
        }

        if (!existsSync(root)) {
          logWarning(
            `Common skills directory not found; continuing with no common skills: ${root}`,
          );
        }

        let cached = loadDefaultSkills(root);

        return DefaultSkills.of({
          list: Effect.sync(() => {
            try {
              cached = loadDefaultSkills(root);
            } catch (error) {
              logWarning(
                `Failed to reload common skills from ${root}; keeping previous snapshot`,
                error,
              );
            }

            return cached;
          }),
        });
      }),
    );
  }
}
