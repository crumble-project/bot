import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { required } from "../shared/required";
import { Context, Effect, Layer } from "effect";
import { ProductDatabase } from "../shared/product-database";
import { nowIso } from "../shared/time";
import { newFileId } from "./ids";
import { libraryFiles } from "./schema";

export type LibraryRef = { kind: "bot"; agentId: string };

export type LibraryEntry = {
  id: string;
  library: LibraryRef;
  name: string;
  mimeType: string;
  size: number;
  hash: string;
  createdAt: string;
};

const owner = (library: LibraryRef) =>
  eq(libraryFiles.agentId, library.agentId);

const entryOf = (row: typeof libraryFiles.$inferSelect): LibraryEntry => ({
  id: row.id,
  library: { kind: "bot", agentId: row.agentId },
  name: row.name,
  mimeType: row.mimeType,
  size: row.size,
  hash: row.hash,
  createdAt: row.createdAt,
});

export class LibraryRepository extends Context.Service<
  LibraryRepository,
  {
    add(
      input: Omit<LibraryEntry, "id" | "createdAt"> & { sent?: boolean },
    ): Effect.Effect<{ entry: LibraryEntry; existed: boolean }>;
    get(
      library: LibraryRef,
      id: string,
    ): Effect.Effect<LibraryEntry | undefined>;
    getMany(
      library: LibraryRef,
      ids: ReadonlyArray<string>,
    ): Effect.Effect<Array<LibraryEntry>>;
    list(library: LibraryRef): Effect.Effect<Array<LibraryEntry>>;
    remove(library: LibraryRef, id: string): Effect.Effect<string | undefined>;
    hashes(library: LibraryRef): Effect.Effect<Array<string>>;
    removeAll(library: LibraryRef): Effect.Effect<void>;
    referenced(hash: string): Effect.Effect<boolean>;
  }
>()("crumble/files/LibraryRepository") {
  static readonly layer = Layer.effect(
    LibraryRepository,
    Effect.gen(function* () {
      const db = yield* ProductDatabase;

      const get = Effect.fn("LibraryRepository.get")(function* (
        library: LibraryRef,
        id: string,
      ) {
        const [row] = yield* db
          .select()
          .from(libraryFiles)
          .where(and(owner(library), eq(libraryFiles.id, id)));

        return row ? entryOf(row) : undefined;
      }, Effect.orDie);

      const add = Effect.fn("LibraryRepository.add")(function* (
        input: Omit<LibraryEntry, "id" | "createdAt"> & { sent?: boolean },
      ) {
        const rows = yield* db
          .insert(libraryFiles)
          .values({
            id: newFileId(),
            agentId: input.library.agentId,
            name: input.name,
            mimeType: input.mimeType,
            size: input.size,
            hash: input.hash,
            sent: input.sent ?? false,
            createdAt: yield* nowIso,
          })
          .onConflictDoNothing()
          .returning();

        if (rows[0]) {
          return { entry: entryOf(rows[0]), existed: false };
        }

        const [existing] = yield* db
          .select()
          .from(libraryFiles)
          .where(
            and(
              owner(input.library),
              eq(libraryFiles.hash, input.hash),
              eq(libraryFiles.sent, false),
            ),
          );

        return {
          entry: entryOf(
            required(existing, "The library entry was not stored"),
          ),
          existed: true,
        };
      }, Effect.orDie);

      const getMany = Effect.fn("LibraryRepository.getMany")(function* (
        library: LibraryRef,
        ids: ReadonlyArray<string>,
      ) {
        if (!ids.length) {
          return [];
        }

        return (yield* db
          .select()
          .from(libraryFiles)
          .where(and(owner(library), inArray(libraryFiles.id, [...ids])))).map(
          entryOf,
        );
      }, Effect.orDie);

      const list = Effect.fn("LibraryRepository.list")(function* (
        library: LibraryRef,
      ) {
        return (yield* db
          .select()
          .from(libraryFiles)
          .where(owner(library))
          .orderBy(desc(libraryFiles.createdAt), desc(sql`rowid`))).map(
          entryOf,
        );
      }, Effect.orDie);

      const remove = Effect.fn("LibraryRepository.remove")(function* (
        library: LibraryRef,
        id: string,
      ) {
        const [row] = yield* db
          .delete(libraryFiles)
          .where(and(owner(library), eq(libraryFiles.id, id)))
          .returning({ hash: libraryFiles.hash });

        return row?.hash;
      }, Effect.orDie);

      const hashes = Effect.fn("LibraryRepository.hashes")(function* (
        library: LibraryRef,
      ) {
        return (yield* db
          .select({ hash: libraryFiles.hash })
          .from(libraryFiles)
          .where(owner(library))).map((row) => row.hash);
      }, Effect.orDie);

      const removeAll = Effect.fn("LibraryRepository.removeAll")(function* (
        library: LibraryRef,
      ) {
        yield* db.delete(libraryFiles).where(owner(library));
      }, Effect.orDie);

      const referenced = Effect.fn("LibraryRepository.referenced")(function* (
        hash: string,
      ) {
        return (
          (yield* db
            .select({ id: libraryFiles.id })
            .from(libraryFiles)
            .where(eq(libraryFiles.hash, hash))
            .limit(1)).length > 0
        );
      }, Effect.orDie);

      return LibraryRepository.of({
        add,
        get,
        getMany,
        list,
        remove,
        hashes,
        removeAll,
        referenced,
      });
    }),
  );
}
