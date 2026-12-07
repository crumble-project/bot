import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { Context, Data, Effect, Layer, Predicate } from "effect";
import { InvalidInput, NotFound } from "../shared/errors";

export class RescueBlobTooLarge extends Data.TaggedError("RescueBlobTooLarge")<{
  limit: number;
}> {}

const isBlobTooLarge = (value: unknown): value is RescueBlobTooLarge =>
  Predicate.isTagged(value, "RescueBlobTooLarge") &&
  Predicate.hasProperty(value, "limit") &&
  Predicate.isNumber(value.limit);

const isInvalidInput = (value: unknown): value is InvalidInput =>
  Predicate.isTagged(value, "InvalidInput") &&
  Predicate.hasProperty(value, "message") &&
  Predicate.isString(value.message);

const syncDirectory = async (dirPath: string) => {
  const dir = await fs.open(dirPath, "r");

  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
};

export class RescueBlobStore extends Context.Service<
  RescueBlobStore,
  {
    put(
      source: ReadableStream<Uint8Array>,
      options: { maxBytes: number; expectedSha256?: string | undefined },
    ): Effect.Effect<
      { sha256: string; size: number },
      RescueBlobTooLarge | InvalidInput
    >;
    exists(sha256: string): Effect.Effect<boolean>;
    read(sha256: string): Effect.Effect<ReadableStream<Uint8Array>, NotFound>;
  }
>()("crumble/rescue/RescueBlobStore") {
  static layer(accountDirectory: string) {
    return Layer.effect(
      RescueBlobStore,
      Effect.gen(function* () {
        const directory = join(accountDirectory, "rescue", "blobs");
        const temporary = join(directory, ".tmp");

        yield* Effect.sync(() => {
          mkdirSync(temporary, { recursive: true, mode: 0o700 });

          for (const name of readdirSync(temporary)) {
            rmSync(join(temporary, name), { force: true });
          }
        });

        const pathOf = (sha256: string) => {
          if (!/^[a-f0-9]{64}$/.test(sha256)) {
            throw new Error("Invalid blob SHA-256");
          }

          return join(directory, sha256);
        };

        const put = (
          source: ReadableStream<Uint8Array>,
          options: { maxBytes: number; expectedSha256?: string | undefined },
        ) =>
          Effect.suspend(() => {
            let pending: Promise<unknown> | undefined;

            return Effect.tryPromise({
              try: (signal) =>
                (pending = (async () => {
                  const path = join(temporary, crypto.randomUUID());
                  const reader = source.getReader();

                  let cancellation: Promise<void> | undefined;

                  const cancel = () => {
                    cancellation ??= reader.cancel().catch(() => {});
                  };

                  signal.addEventListener("abort", cancel, { once: true });

                  try {
                    const file = await fs.open(path, "wx", 0o600);
                    let size = 0;
                    const digest = createHash("sha256");
                    let sha256: string;

                    try {
                      while (true) {
                        const chunk = await reader.read();

                        if (signal.aborted) {
                          throw signal.reason;
                        }

                        if (chunk.done) {
                          break;
                        }
                        size += chunk.value.byteLength;

                        if (size > options.maxBytes) {
                          throw new RescueBlobTooLarge({
                            limit: options.maxBytes,
                          });
                        }
                        digest.update(chunk.value);
                        let offset = 0;

                        while (offset < chunk.value.byteLength) {
                          const result = await file.write(chunk.value, offset);
                          offset += result.bytesWritten;
                        }
                      }

                      sha256 = digest.digest("hex");

                      if (
                        options.expectedSha256 !== undefined &&
                        sha256 !== options.expectedSha256
                      ) {
                        throw new InvalidInput({
                          message: "Artifact SHA-256 mismatch",
                        });
                      }

                      await file.sync();
                    } finally {
                      await file.close();
                    }

                    await fs.rename(path, pathOf(sha256));
                    await syncDirectory(directory);

                    return { sha256, size };
                  } finally {
                    signal.removeEventListener("abort", cancel);
                    cancel();
                    await cancellation;
                    reader.releaseLock();
                    await fs.rm(path, { force: true });
                  }
                })()),
              catch: (cause) => {
                if (isBlobTooLarge(cause) || isInvalidInput(cause)) {
                  return cause;
                }
                throw cause;
              },
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.promise(async () => {
                  try {
                    await pending;
                  } catch {}
                }),
              ),
            );
          });

        const exists = Effect.fn("RescueBlobStore.exists")(function* (
          sha256: string,
        ) {
          if (!/^[a-f0-9]{64}$/.test(sha256)) {
            return false;
          }

          return yield* Effect.promise(() => Bun.file(pathOf(sha256)).exists());
        });

        const read = Effect.fn("RescueBlobStore.read")(function* (
          sha256: string,
        ) {
          if (!/^[a-f0-9]{64}$/.test(sha256)) {
            return yield* new NotFound({ message: "Artifact blob not found" });
          }
          const file = Bun.file(pathOf(sha256));

          if (!(yield* Effect.promise(() => file.exists()))) {
            return yield* new NotFound({ message: "Artifact blob not found" });
          }

          return file.stream();
        });

        return RescueBlobStore.of({ put, exists, read });
      }),
    );
  }
}
