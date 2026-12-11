import { posix } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import { SEND_FILE_TOOL } from "../contract/tools";
import { MAX_FILE_BYTES } from "../shared/attachment-rules";
import { BotWorkspaces } from "../workspaces/workspace";
import { Library } from "./library";
import { fileTooLarge, uploadName, uploadMimeType } from "./files-api";
import { attachmentName } from "./workspace-attachments";

export function sendFileExtension(
  agentId: string,
  library: Library["Service"],
  maxFileBytes = MAX_FILE_BYTES,
) {
  return defineExtension({
    name: "send-file",
    tools: [
      defineTool({
        name: SEND_FILE_TOOL,
        description:
          "Send a workspace file to the owner's Crumble web chat when they ask for it or the file is a result of your work. Provide a file path (archive directories first) and an optional short caption.",
        parameters: Type.Object({
          path: Type.String({ minLength: 1 }),
          caption: Type.Optional(Type.String({ maxLength: 240 })),
        }),
        callers: ["model"],
        replay: "unsafe",
        execute: async (args, api, context) => {
          const env = api.env;
          if (!env) {
            throw new Error(
              "Sending a file requires a workspace. Enable a workspace for this bot and retry.",
            );
          }
          const opened = await env.openBinaryReader(
            args.path,
            undefined,
            context,
          );
          if (!opened.ok) {
            if (opened.error.code === "not_found") {
              throw new Error(
                `File ${JSON.stringify(args.path)} was not found. Check the workspace path and try again.`,
              );
            }
            if (opened.error.code === "is_directory") {
              throw new Error(
                `${JSON.stringify(args.path)} is a directory. Archive it (for example as .zip) and send the archive instead.`,
              );
            }
            throw new Error(
              `Could not open ${JSON.stringify(args.path)}: ${opened.error.message}`,
            );
          }
          const reader = opened.value;
          try {
            const metadata = {
              name: uploadName.parse(
                attachmentName(posix.basename(args.path).trim()),
              ),
              mimeType: uploadMimeType.parse(
                Bun.file(args.path).type || "application/octet-stream",
              ),
            };
            const info = getOrThrow(await reader.info(context));
            if (info.size > maxFileBytes) {
              throw new Error(
                `${fileTooLarge(metadata.name, maxFileBytes)}. Compress or split the file, then try again.`,
              );
            }
            let offset = 0;
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  context.abortSignal?.throwIfAborted();
                  const chunk = getOrThrow(
                    await reader.read(offset, 64 * 1024, context),
                  );
                  if (!chunk.byteLength) {
                    controller.close();
                    return;
                  }
                  offset += chunk.byteLength;
                  if (offset > maxFileBytes) {
                    throw new Error(
                      `${fileTooLarge(metadata.name, maxFileBytes)}. Compress or split the file, then try again.`,
                    );
                  }
                  controller.enqueue(chunk);
                } catch (error) {
                  controller.error(error);
                }
              },
            });
            const { file } = await Effect.runPromise(
              library
                .upload(
                  { kind: "bot", agentId },
                  { ...metadata, body, sent: true },
                )
                .pipe(
                  Effect.catchTag("FileTooLarge", (error) =>
                    Effect.die(
                      new Error(
                        `${fileTooLarge(metadata.name, error.limit)}. Compress or split the file, then try again.`,
                      ),
                    ),
                  ),
                  Effect.catchTag("NotFound", () =>
                    Effect.die(
                      new Error(
                        "This bot no longer exists. The file was not sent.",
                      ),
                    ),
                  ),
                ),
              { signal: context.abortSignal },
            );
            const details = {
              id: file.id,
              name: file.name,
              mimeType: file.mimeType,
              size: file.size,
            };
            return {
              output: [
                {
                  type: "text" as const,
                  text: "File sent to the owner's Crumble web chat. It is not attached on Discord.",
                },
              ],
              details: args.caption
                ? { ...details, caption: args.caption }
                : details,
            };
          } finally {
            await reader.close(BACKGROUND_CONTEXT);
          }
        },
      }),
    ],
  });
}

export const sendFileTools = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!(yield* BotWorkspaces)) {
      return;
    }
    const library = yield* Library;
    yield* (yield* BotExtensions).register(
      ExtensionPosition.sendFile,
      (agent) => [sendFileExtension(agent.id, library)],
    );
  }),
);
