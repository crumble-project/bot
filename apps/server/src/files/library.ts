import { Context, Effect, Layer } from "effect";
import { AgentRepository } from "../bot-store/agent-repository";
import { attachmentKind } from "../shared/attachment-rules";
import { InvalidInput, NotFound } from "../shared/errors";
import { FileStore } from "./file-store";
import type { FileTooLarge } from "./file-store";
import { LibraryRepository } from "./library-repository";
import type { LibraryEntry, LibraryRef } from "./library-repository";

export { MAX_FILE_BYTES } from "../shared/attachment-rules";

export type LibraryFile = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
};

const publicFile = ({
  id,
  name,
  mimeType,
  size,
  createdAt,
}: LibraryEntry): LibraryFile => ({ id, name, mimeType, size, createdAt });

export const downloadHeaders = (file: LibraryFile, hash: string) => ({
  "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Content-Type":
    attachmentKind(file.mimeType) === "image"
      ? file.mimeType
      : "application/octet-stream",
  "Cache-Control": "private, no-cache",
  ETag: `"${hash}"`,
});

export class Library extends Context.Service<
  Library,
  {
    upload(
      library: LibraryRef,
      input: {
        name: string;
        mimeType: string;
        body: ReadableStream<Uint8Array>;
        sent?: boolean;
      },
    ): Effect.Effect<
      { file: LibraryFile; existed: boolean },
      FileTooLarge | NotFound
    >;
    download(
      library: LibraryRef,
      id: string,
    ): Effect.Effect<
      { file: LibraryFile; hash: string; body: ReadableStream<Uint8Array> },
      NotFound
    >;
    list(library: LibraryRef): Effect.Effect<Array<LibraryFile>, NotFound>;
    remove(library: LibraryRef, id: string): Effect.Effect<void, NotFound>;
    entries(
      library: LibraryRef,
      ids: ReadonlyArray<string>,
    ): Effect.Effect<Map<string, LibraryEntry>>;
    validate(
      library: LibraryRef,
      ids: ReadonlyArray<string>,
    ): Effect.Effect<void, InvalidInput>;
    removeLibrary(
      library: LibraryRef,
      removeOwner?: Effect.Effect<unknown>,
    ): Effect.Effect<void>;
  }
>()("crumble/files/Library") {
  static layer(options: { maxFileBytes: number }) {
    return Layer.effect(
      Library,
      Effect.gen(function* () {
        const files = yield* FileStore;
        const repository = yield* LibraryRepository;
        const agents = yield* AgentRepository;

        const exists = Effect.fnUntraced(function* (library: LibraryRef) {
          const owner = yield* agents.get(library.agentId);

          if (!owner) {
            return yield* new NotFound({ message: "Library not found" });
          }
        });

        const upload = Effect.fn("Library.upload")(function* (
          library: LibraryRef,
          input: {
            name: string;
            mimeType: string;
            body: ReadableStream<Uint8Array>;
            sent?: boolean;
          },
        ) {
          return yield* files.withLock(
            Effect.gen(function* () {
              yield* exists(library);
              const stored = yield* files.put(input.body, options.maxFileBytes);
              const result = yield* repository.add({
                library,
                name: input.name,
                mimeType: input.mimeType,
                ...stored,
                sent: input.sent ?? false,
              });

              return {
                file: publicFile(result.entry),
                existed: result.existed,
              };
            }),
          );
        });

        const download = Effect.fn("Library.download")(function* (
          library: LibraryRef,
          id: string,
        ) {
          yield* exists(library);
          const entry = yield* repository.get(library, id);

          if (!entry) {
            return yield* new NotFound({ message: "File not found" });
          }

          return {
            file: publicFile(entry),
            hash: entry.hash,
            body: yield* files.bytes(entry.hash),
          };
        });

        const list = Effect.fn("Library.list")(function* (library: LibraryRef) {
          yield* exists(library);
          return (yield* repository.list(library)).map(publicFile);
        });

        const remove = Effect.fn("Library.remove")(function* (
          library: LibraryRef,
          id: string,
        ) {
          yield* files.withLock(
            Effect.uninterruptible(
              Effect.gen(function* () {
                yield* exists(library);
                const hash = yield* repository.remove(library, id);

                if (!hash) {
                  return yield* new NotFound({ message: "File not found" });
                }

                yield* files.removeUnreferenced(hash);
              }),
            ),
          );
        });

        const entries = Effect.fn("Library.entries")(function* (
          library: LibraryRef,
          ids: ReadonlyArray<string>,
        ) {
          return new Map(
            (yield* repository.getMany(library, ids)).map((entry) => [
              entry.id,
              entry,
            ]),
          );
        });

        const validate = Effect.fn("Library.validate")(function* (
          library: LibraryRef,
          ids: ReadonlyArray<string>,
        ) {
          const found = yield* entries(library, ids);

          for (const id of ids) {
            if (found.has(id)) {
              continue;
            }
            return yield* new InvalidInput({ message: "File not found" });
          }
        });

        const removeLibrary = Effect.fn("Library.removeLibrary")(function* (
          library: LibraryRef,
          removeOwner?: Effect.Effect<unknown>,
        ) {
          yield* files.withLock(
            Effect.gen(function* () {
              const hashes = yield* repository.hashes(library);

              yield* repository.removeAll(library);

              if (removeOwner) {
                yield* removeOwner;
              }

              yield* Effect.forEach(
                hashes,
                (hash) => files.removeUnreferenced(hash),
                { discard: true },
              );
            }),
          );
        });

        return Library.of({
          upload,
          download,
          list,
          remove,
          entries,
          validate,
          removeLibrary,
        });
      }),
    );
  }
}
