import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { attachmentKind, MAX_IMAGE_BYTES } from "../shared/attachment-rules";
import { Unavailable, errorText } from "../shared/errors";
import type { FileStore } from "./file-store";
import type { LibraryRef } from "./library-repository";
import type { Library } from "./library";
import { attachmentPath, writeAttachment } from "./workspace-attachments";
import type { AttachmentEnvironment } from "./workspace-attachments";

export type MessageFile =
  | { id: string; name: string; mimeType: string; size: number }
  | { id: string; deleted: true };

export type ResolvedFile =
  | {
      file: MessageFile & { deleted?: never };
      path: string;
      content: { kind: "image"; data: string } | { kind: "reference" };
    }
  | { file: { id: string; deleted: true } };

export function modelBlocks(
  files: ReadonlyArray<ResolvedFile>,
): Array<TextContent | ImageContent> {
  return files.flatMap((resolved): Array<TextContent | ImageContent> => {
    if (!("content" in resolved)) {
      return [
        {
          type: "text",
          text: `Attachment ${resolved.file.id} was deleted before it arrived.`,
        },
      ];
    }
    const { file, content, path } = resolved;
    const blocks: Array<TextContent | ImageContent> = [
      {
        type: "text",
        text: `Attachment ${JSON.stringify(file.name)} (id: ${file.id}, type: ${file.mimeType}, size: ${file.size} bytes) is available at ${JSON.stringify(path)}. Read it with workspace tools.`,
      },
    ];
    if (content.kind === "image") {
      blocks.push({
        type: "image",
        data: content.data,
        mimeType: file.mimeType,
      });
    }
    return blocks;
  });
}

export const resolveMessageFiles = Effect.fnUntraced(function* (
  library: Library["Service"],
  store: FileStore["Service"],
  ref: LibraryRef,
  ids: ReadonlyArray<string>,
  environment?: AttachmentEnvironment,
) {
  return yield* store.withLock(
    Effect.gen(function* () {
      const entries = yield* library.entries(ref, ids);
      return yield* Effect.forEach(ids, (id) =>
        Effect.gen(function* (): Effect.fn.Return<ResolvedFile, Unavailable> {
          const entry = entries.get(id);
          if (!entry) {
            return { file: { id, deleted: true } };
          }
          if (!environment) {
            return yield* new Unavailable({
              message:
                "Attachment delivery requires a workspace. Retry when the workspace is available.",
            });
          }
          const file = {
            id,
            name: entry.name,
            mimeType: entry.mimeType,
            size: entry.size,
          };
          const body = yield* store.bytes(entry.hash).pipe(
            Effect.catch((error) =>
              Effect.fail(
                new Unavailable({
                  message: `Could not deliver attachment ${JSON.stringify(entry.name)}: ${errorText(error)}. Retry the message.`,
                }),
              ),
            ),
          );
          const path = yield* Effect.tryPromise({
            try: async () => {
              const path = attachmentPath(id, entry.name);
              await writeAttachment(environment, path, body);
              return path;
            },
            catch: (error) =>
              new Unavailable({
                message: `Could not deliver attachment ${JSON.stringify(entry.name)}: ${errorText(error)}. Retry the message.`,
              }),
          });
          if (
            attachmentKind(entry.mimeType) === "image" &&
            entry.size <= MAX_IMAGE_BYTES
          ) {
            const stream = yield* store
              .bytes(entry.hash)
              .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)));
            if (!stream) {
              return yield* new Unavailable({
                message:
                  "Attachment disappeared during delivery. Retry the message.",
              });
            }
            const data = yield* Effect.promise(async () =>
              Buffer.from(await new Response(stream).arrayBuffer()).toString(
                "base64",
              ),
            );
            return { file, path, content: { kind: "image", data } };
          }
          return { file, path, content: { kind: "reference" } };
        }),
      );
    }).pipe(Effect.uninterruptible),
  );
});
