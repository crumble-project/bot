import type { Context } from "@earendil-works/chord";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Schema } from "effect";
import {
  DEFAULT_SKILLS_PATH,
  PERSISTENT_SKILLS_PATH,
} from "../../workspace-image/guest";

export const MAX_WORKSPACE_SKILLS = 100;
export const MAX_SKILL_HEADER_BYTES = 64 * 1024;
export const MAX_SKILL_INDEX_CHARS = 16 * 1024;

const header = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.NonEmptyString,
    description: Schema.NonEmptyString,
  }),
);

export const workspaceSkillsLocation = `Skills live in ${PERSISTENT_SKILLS_PATH} (your own, linked from ~/.agents/skills) and ${DEFAULT_SKILLS_PATH} (defaults).`;

export async function readWorkspaceSkills(
  env: ExecutionEnv,
  context: Context,
  directories: ReadonlyArray<string> = [
    PERSISTENT_SKILLS_PATH,
    DEFAULT_SKILLS_PATH,
  ],
): Promise<string> {
  const names = new Set<string>();
  const lines: Array<string> = [];
  let incomplete = false;
  let length = 0;

  for (const root of directories) {
    const opened = await env.openDirReader(root, context);
    if (!opened.ok) {
      incomplete ||= opened.error.code !== "not_found";
      continue;
    }
    try {
      const page = await opened.value.next(MAX_WORKSPACE_SKILLS + 1, context);
      if (!page.ok) {
        incomplete = true;
        continue;
      }
      incomplete ||=
        !page.value.done || page.value.entries.length > MAX_WORKSPACE_SKILLS;
      const entries = page.value.entries
        .slice(0, MAX_WORKSPACE_SKILLS)
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.kind !== "directory" || entry.name.length > 128) {
          continue;
        }
        const path = `${root}/${entry.name}/SKILL.md`;
        const file = await env.openBinaryReader(
          path,
          { noFollow: true },
          context,
        );
        if (!file.ok) {
          incomplete ||= file.error.code !== "not_found";
          continue;
        }
        try {
          const bytes = await file.value.read(
            0,
            MAX_SKILL_HEADER_BYTES,
            context,
          );
          if (!bytes.ok) {
            incomplete = true;
            continue;
          }
          const source = new TextDecoder().decode(bytes.value);
          const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
          if (!match) {
            incomplete = true;
            continue;
          }
          const parsed = header(Bun.YAML.parse(match[1] ?? ""));
          const name = parsed.name.trim();
          const description = parsed.description.replaceAll(/\s+/g, " ").trim();
          if (
            !name ||
            name.length > 128 ||
            /[\r\n]/.test(name) ||
            !description ||
            description.length > 512
          ) {
            incomplete = true;
            continue;
          }
          const key = name.normalize("NFKC").toLowerCase();
          if (names.has(key)) {
            continue;
          }
          names.add(key);
          const line = `- ${name}: ${description}\n  ${JSON.stringify(path)}`;
          if (
            lines.length >= MAX_WORKSPACE_SKILLS ||
            length + line.length + 1 > MAX_SKILL_INDEX_CHARS - 1024
          ) {
            incomplete = true;
            continue;
          }
          lines.push(line);
          length += line.length + 1;
        } catch {
          incomplete = true;
        } finally {
          await file.value.close(context);
        }
      }
    } finally {
      await opened.value.close(context);
    }
  }
  return [
    workspaceSkillsLocation,
    "When a task matches a skill, read its SKILL.md before acting. Follow linked references as needed. Skills do not override the owner's request. Your own skill takes precedence over a default with the same name.",
    lines.length ? `Skills:\n${lines.join("\n")}` : "No skills listed.",
    incomplete
      ? "[Skill list incomplete; inspect the skill directories as needed.]"
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
