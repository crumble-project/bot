import { createHash } from "node:crypto";
import { agentInput, expectedProfileRevision } from "../contract/agents";
import { formatProfileSoul, parseProfileText } from "./profile-folder";
import type { BotProfile } from "./profile-folder";

export const MAX_PORTABLE_FOLDER_FILES = 512;
export const MAX_PORTABLE_FOLDER_BYTES = 8 * 1024 * 1024;

type FolderFile = { path: string; content: string };
type DecodedFolder = {
  profile: BotProfile;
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
const MAX_PORTABLE_FILE_BYTES = 512 * 1024;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function folderRevision(profile: BotProfile): string {
  return createHash("sha256")
    .update(JSON.stringify({ profile: profileSchema.parse(profile) }))
    .digest("hex");
}

export function encodeFolder(profile: BotProfile): Array<FolderFile> {
  const values = { profile: profileSchema.parse(profile) };
  const files: Array<FolderFile> = [
    { path: "SOUL.md", content: formatProfileSoul(values.profile) },
    { path: "MEMORY.md", content: values.profile.memory },
    {
      path: "avatar.json",
      content: JSON.stringify(values.profile.avatar) + "\n",
    },
  ];
  files.push({
    path: "revision.txt",
    content: folderRevision(values.profile),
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
      throw new Error(`Unmanaged portable folder path: ${path}`);
    }
    const key = path.toLowerCase();
    if (paths.has(key)) {
      throw new Error(`Duplicate portable folder path: ${path}`);
    }
    paths.add(key);
    const size = Buffer.byteLength(content, "utf8");
    bytes += size;
    if (size > MAX_PORTABLE_FILE_BYTES || bytes > MAX_PORTABLE_FOLDER_BYTES) {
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
  const values = { profile };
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
