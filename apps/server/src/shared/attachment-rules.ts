export const MAX_ATTACHMENTS = 8;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const MAX_MESSAGE_BODY = 32 * 1024 * 1024;

const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const TEXT_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
  "application/x-sh",
  "application/sql",
]);

export const ATTACHMENT_KINDS = ["image", "text"] as const;

export type AttachmentInfo = {
  name: string;
  mimeType: string;
  size: number;
  kind: (typeof ATTACHMENT_KINDS)[number];
};

export function attachmentKind(
  mimeType: string,
): AttachmentInfo["kind"] | null {
  if (IMAGE_TYPES.has(mimeType)) {
    return "image";
  }

  if (mimeType.startsWith("text/") || TEXT_TYPES.has(mimeType)) {
    return "text";
  }

  return null;
}

export const readsImages = (
  model: { input?: ReadonlyArray<string> } | undefined,
) => !model?.input || model.input.includes("image");
