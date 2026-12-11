import { posix } from "node:path";
import type { Context } from "@earendil-works/chord";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { WORKSPACE_PATH } from "../../workspace-image/guest";

export type AttachmentEnvironment = { env: ExecutionEnv; context: Context };

const inside = (root: string, path: string) =>
  path === root || path.startsWith(`${root}/`);

export function attachmentName(filename: string) {
  const name = filename
    .split(/[\\/]/u)
    .at(-1)
    ?.replaceAll(/[^\p{L}\p{N}._-]/gu, "_");
  return name && name !== "." && name !== ".." ? name : "file";
}

export function attachmentPath(id: string, filename: string) {
  if (!id || id === "." || id === ".." || /[^\w-]/u.test(id)) {
    throw new Error("Invalid attachment ID");
  }
  return `${WORKSPACE_PATH}/attachments/${id}/${attachmentName(filename)}`;
}

async function safeTarget(
  { env, context }: AttachmentEnvironment,
  target: string,
) {
  const root = getOrThrow(await env.canonicalPath(WORKSPACE_PATH, context));
  let ancestor = target;
  while (true) {
    const info = await env.fileInfo(ancestor, context);
    if (info.ok && info.value.kind === "symlink") {
      throw new Error("Attachment target cannot use symbolic links");
    }
    if (!info.ok && info.error.code !== "not_found") {
      throw info.error;
    }
    const resolved = await env.canonicalPath(ancestor, context);
    if (resolved.ok) {
      if (!inside(root, resolved.value)) {
        throw new Error("Attachment target must stay inside /workspace");
      }
      return;
    }
    if (resolved.error.code !== "not_found" || ancestor === WORKSPACE_PATH) {
      throw resolved.error;
    }
    ancestor = posix.dirname(ancestor);
  }
}

export async function writeAttachment(
  environment: AttachmentEnvironment,
  path: string,
  body: ReadableStream<Uint8Array>,
) {
  if (path === WORKSPACE_PATH || !inside(WORKSPACE_PATH, path)) {
    throw new Error("Attachment target must stay inside /workspace");
  }
  const reader = body.getReader();
  try {
    await safeTarget(environment, path);
    const { env, context } = environment;
    getOrThrow(
      await env.createDir(posix.dirname(path), { recursive: true }, context),
    );
    await safeTarget(environment, path);
    getOrThrow(await env.writeFile(path, new Uint8Array(), context));
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      getOrThrow(await env.appendFile(path, chunk.value, context));
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
