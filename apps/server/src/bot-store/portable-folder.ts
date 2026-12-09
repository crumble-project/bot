import { createHash } from "node:crypto";
import { z } from "zod";
import { agentInput, expectedProfileRevision } from "../contract/agents";
import { skillDocumentInput, skillInput } from "../contract/skills";
import type { SkillInput } from "../contract/skills";
import { MAX_SKILL_FILE_BYTES } from "../shared/limits";
import { formatSkillText, parseSkillText } from "../skills/skill-folder";
import { formatProfileSoul, parseProfileText } from "./profile-folder";
import type { BotProfile } from "./profile-folder";

export const MAX_PORTABLE_FOLDER_FILES = 512;
export const MAX_PORTABLE_FOLDER_BYTES = 8 * 1024 * 1024;

type FolderFile = { path: string; content: string };
type OwnSkill = { id: string } & SkillInput;
type DecodedFolder = {
  profile: BotProfile;
  skills: Array<OwnSkill>;
  revision?: string;
};

const profileSchema = agentInput
  .pick({
    name: true,
    description: true,
    instructions: true,
    memory: true,
    avatar: true,
  })
  .required();
const skillId = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$(?![\s\S])/);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function normalized(profile: BotProfile, skills: Array<OwnSkill>) {
  const ids = new Set<string>();
  return {
    profile: profileSchema.parse(profile),
    skills: skills
      .map((skill) => {
        const id = skillId.parse(skill.id);
        if (ids.has(id.toLowerCase())) {
          throw new Error("Duplicate skill id");
        }
        ids.add(id.toLowerCase());
        const input = skillInput.parse(skill);
        return {
          id,
          ...input,
          documents: input.documents.sort((a, b) => compare(a.path, b.path)),
        };
      })
      .sort((a, b) => compare(a.id, b.id)),
  };
}

export function folderRevision(
  profile: BotProfile,
  skills: Array<OwnSkill>,
): string {
  return createHash("sha256")
    .update(JSON.stringify(normalized(profile, skills)))
    .digest("hex");
}

export function encodeFolder(
  profile: BotProfile,
  skills: Array<OwnSkill>,
): Array<FolderFile> {
  const values = normalized(profile, skills);
  const files: Array<FolderFile> = [
    { path: "SOUL.md", content: formatProfileSoul(values.profile) },
    { path: "MEMORY.md", content: values.profile.memory },
    {
      path: "avatar.json",
      content: JSON.stringify(values.profile.avatar) + "\n",
    },
  ];
  for (const skill of values.skills) {
    files.push({
      path: `skills/${skill.id}/SKILL.md`,
      content: formatSkillText(skill),
    });
    for (const document of skill.documents) {
      files.push({
        path: `skills/${skill.id}/${document.path}`,
        content: document.content,
      });
    }
  }
  files.push({
    path: "revision.txt",
    content: folderRevision(values.profile, values.skills),
  });
  validateFiles(files);
  return files.sort((a, b) => compare(a.path, b.path));
}

function validateFiles(files: Array<FolderFile>): Map<string, string> {
  if (!Array.isArray(files) || files.length > MAX_PORTABLE_FOLDER_FILES) {
    throw new Error("Too many portable folder files");
  }
  const result = new Map<string, string>();
  const paths = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      typeof file.content !== "string"
    ) {
      throw new Error("Invalid portable folder file");
    }
    const { path, content } = file;
    if (path.length > 256 || /[^a-zA-Z0-9._/-]/.test(path)) {
      throw new Error("Invalid portable folder path");
    }
    if (
      !["SOUL.md", "MEMORY.md", "avatar.json", "revision.txt"].includes(path)
    ) {
      const match = /^skills\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\/(.+)$/.exec(
        path,
      );
      if (!match?.[1] || !match[2]) {
        throw new Error(`Unmanaged portable folder path: ${path}`);
      }
      if (match[2] !== "SKILL.md") {
        skillDocumentInput.shape.path.parse(match[2]);
      }
    }
    const key = path.toLowerCase();
    if (paths.has(key)) {
      throw new Error(`Duplicate portable folder path: ${path}`);
    }
    paths.add(key);
    const size = Buffer.byteLength(content, "utf8");
    bytes += size;
    if (size > MAX_SKILL_FILE_BYTES || bytes > MAX_PORTABLE_FOLDER_BYTES) {
      throw new Error("Portable folder exceeds byte limits");
    }
    result.set(path, content);
  }
  return result;
}

export function decodeFolder(files: Array<FolderFile>): DecodedFolder {
  const contents = validateFiles(files);
  function required(path: string): string {
    const content = contents.get(path);
    if (content === undefined) {
      throw new Error(`Missing portable folder file: ${path}`);
    }
    return content;
  }
  const avatar: unknown = JSON.parse(required("avatar.json"));
  const profile = profileSchema.parse({
    ...parseProfileText(required("SOUL.md"), required("MEMORY.md")),
    avatar,
  });
  const ids = new Set<string>();
  for (const path of contents.keys()) {
    const id = path.startsWith("skills/") ? path.split("/")[1] : undefined;
    if (id !== undefined) {
      ids.add(id);
    }
  }
  const skills = [...ids].sort(compare).map((id) => {
    const prefix = `skills/${id}/`;
    const documents = [...contents]
      .flatMap(([path, content]) =>
        path.startsWith(`${prefix}references/`)
          ? [{ path: path.slice(prefix.length), content }]
          : [],
      )
      .sort((a, b) => compare(a.path, b.path));
    return {
      id,
      ...skillInput.parse(
        parseSkillText(required(`${prefix}SKILL.md`), documents),
      ),
    };
  });
  const values = normalized(profile, skills);
  const revisionText = contents.get("revision.txt");
  if (revisionText === undefined) {
    return values;
  }
  const revision = revisionText.endsWith("\n")
    ? revisionText.slice(0, -1)
    : revisionText;
  expectedProfileRevision.unwrap().length(64).parse(revision);
  return { ...values, revision };
}
