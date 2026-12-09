import { existsSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { AgentRepository } from "../bot-store/agent-repository";
import {
  initializeSkillFolder,
  readSkillFolder,
  removeSkillFolder,
  updateSkillFolder,
} from "./skill-folder";
import { and, asc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { Context, Effect, Exit, Layer } from "effect";
import { OWNER } from "../shared/change-by";
import type { Skill, SkillInput, skillDocumentInput } from "../contract/skills";
import type { ChangeBy } from "../shared/domain";
import { atomic, ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { nowIso } from "../shared/time";
import { LearnedChangeRepository } from "../learned-changes/learned-change-repository";
import { skillDocuments, skills } from "./schema";

export type SkillDocument = z.infer<typeof skillDocumentInput>;

export const skillNameKey = (name: string) => name.toLowerCase();

export type NewSkill = SkillInput & {
  agentId?: string | null;
  createdBy?: Skill["createdBy"];
  sourceExecutionId?: string | null;
  pinned?: boolean;
};

export type SkillPatch = Partial<
  Omit<Skill, "id" | "agentId" | "createdAt" | "updatedAt">
>;

const contentColumns = (skill: Skill) => ({
  name: skill.agentId ? "" : skill.name,
  description: skill.agentId ? "" : skill.description,
  instructions: skill.agentId ? "" : skill.instructions,
  createdBy: skill.createdBy,
  sourceExecutionId: skill.sourceExecutionId,
  useCount: skill.useCount,
  lastUsedAt: skill.lastUsedAt,
  pinned: skill.pinned,
});

type FolderBefore = { agentId: string; id: string; content: SkillInput | null };
const FolderJournal = Context.Reference<Map<string, FolderBefore> | null>(
  "crumble/skills/FolderJournal",
  { defaultValue: () => null },
);

export class SkillRepository extends Context.Service<
  SkillRepository,
  {
    readonly list: (agentId?: string | null) => Effect.Effect<Array<Skill>>;
    readonly get: (skillId: string) => Effect.Effect<Skill | null>;
    readonly create: (
      input: NewSkill,
      skillId?: string,
      by?: ChangeBy | null,
    ) => Effect.Effect<Skill>;
    readonly update: (
      skillId: string,
      patch: SkillPatch,
      by?: ChangeBy | null,
    ) => Effect.Effect<Skill | null>;
    readonly delete: (
      skillId: string,
      by?: ChangeBy | null,
    ) => Effect.Effect<boolean>;
    readonly restore: (skill: Skill) => Effect.Effect<void>;
    readonly discard: (skillId: string) => Effect.Effect<void>;
    readonly recordUse: (skillId: string) => Effect.Effect<void>;
    readonly transaction: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("crumble/skills/SkillRepository") {
  static layer(dataDir: string) {
    const root = join(dataDir, "profiles");
    return Layer.effect(
      SkillRepository,
      Effect.gen(function* () {
        const db = yield* ProductDatabase;
        const changes = yield* LearnedChangeRepository;
        yield* AgentRepository;

        const rememberFolder = Effect.fnUntraced(function* (
          agentId: string,
          id: string,
        ) {
          const journal = yield* FolderJournal;
          const key = `${agentId}/${id}`;
          if (journal && !journal.has(key)) {
            journal.set(key, {
              agentId,
              id,
              content: existsSync(join(root, agentId, "skills", id))
                ? readSkillFolder(root, agentId, id)
                : null,
            });
          }
        });

        const transaction = Effect.fnUntraced(function* <A, E, R>(
          effect: Effect.Effect<A, E, R>,
        ) {
          const parent = yield* FolderJournal;
          const journal = new Map<string, FolderBefore>();
          return yield* atomic(db)(effect).pipe(
            Effect.provideService(FolderJournal, journal),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit)) {
                  for (const { agentId, id, content } of [
                    ...journal.values(),
                  ].reverse()) {
                    removeSkillFolder(root, agentId, id);
                    if (content) {
                      initializeSkillFolder(root, agentId, id, content);
                    }
                  }
                } else if (parent) {
                  for (const [key, before] of journal) {
                    if (!parent.has(key)) {
                      parent.set(key, before);
                    }
                  }
                }
              }),
            ),
          );
        });

        const skillOf = Effect.fnUntraced(function* (
          row: typeof skills.$inferSelect,
        ) {
          const content =
            row.agentId && row.name === ""
              ? readSkillFolder(root, row.agentId, row.id)
              : {
                  name: row.name,
                  description: row.description,
                  instructions: row.instructions,
                  documents: yield* db
                    .select({
                      path: skillDocuments.path,
                      content: skillDocuments.content,
                    })
                    .from(skillDocuments)
                    .where(eq(skillDocuments.skillId, row.id))
                    .orderBy(asc(skillDocuments.path)),
                };
          const skill: Skill = {
            id: row.id,
            agentId: row.agentId,
            ...content,
            createdBy: row.createdBy === "bot" ? "bot" : "owner",
            sourceExecutionId: row.sourceExecutionId ?? null,
            useCount: row.useCount,
            lastUsedAt: row.lastUsedAt ?? null,
            pinned: row.pinned,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          };

          return skill;
        });

        const list = Effect.fn("SkillRepository.list")(function* (
          agentId: string | null,
        ) {
          const rows = yield* db
            .select()
            .from(skills)
            .where(
              agentId ? eq(skills.agentId, agentId) : isNull(skills.agentId),
            )
            .orderBy(asc(skills.createdAt), sql`rowid`);

          return yield* Effect.forEach(rows, skillOf);
        }, Effect.orDie);

        const get = Effect.fn("SkillRepository.get")(function* (
          skillId: string,
        ) {
          const [row] = yield* db
            .select()
            .from(skills)
            .where(eq(skills.id, skillId));

          return row ? yield* skillOf(row) : null;
        }, Effect.orDie);

        const writeDocuments = Effect.fnUntraced(function* (
          skillId: string,
          documents: ReadonlyArray<SkillDocument>,
        ) {
          yield* db
            .delete(skillDocuments)
            .where(eq(skillDocuments.skillId, skillId));

          if (documents.length) {
            yield* db.insert(skillDocuments).values(
              documents.map((document) => ({
                skillId,
                path: document.path,
                content: document.content,
              })),
            );
          }
        });

        const legacy = yield* db
          .select()
          .from(skills)
          .where(and(isNotNull(skills.agentId), ne(skills.name, "")))
          .pipe(Effect.orDie);
        for (const row of legacy) {
          if (!row.agentId || row.name === "") {
            continue;
          }
          const skill = yield* skillOf(row).pipe(Effect.orDie);
          initializeSkillFolder(root, row.agentId, row.id, skill);
          yield* db
            .transaction(() =>
              Effect.gen(function* () {
                yield* db
                  .update(skills)
                  .set({ name: "", description: "", instructions: "" })
                  .where(eq(skills.id, row.id));
                yield* writeDocuments(row.id, []);
              }),
            )
            .pipe(Effect.orDie);
        }

        const create = Effect.fn("SkillRepository.create")(function* (
          input: NewSkill,
          skillId: string = crypto.randomUUID(),
          by: ChangeBy | null = OWNER,
        ) {
          const at = yield* nowIso;
          if (input.agentId) {
            yield* rememberFolder(input.agentId, skillId);
            initializeSkillFolder(root, input.agentId, skillId, input);
          }

          yield* db.transaction(() =>
            Effect.gen(function* () {
              yield* db.insert(skills).values({
                id: skillId,
                agentId: input.agentId ?? null,
                name: input.agentId ? "" : input.name,
                description: input.agentId ? "" : input.description,
                instructions: input.agentId ? "" : input.instructions,
                createdBy: input.createdBy ?? "owner",
                sourceExecutionId: input.sourceExecutionId ?? null,
                pinned: input.pinned ?? false,
                createdAt: at,
                updatedAt: at,
              });
              yield* writeDocuments(
                skillId,
                input.agentId ? [] : input.documents,
              );
            }),
          );

          const skill = required(
            yield* get(skillId),
            "The skill was not stored",
          );
          yield* changes.record(
            by,
            "skill",
            skill.agentId,
            skill.id,
            null,
            skill,
          );

          return skill;
        }, Effect.orDie);

        const update = Effect.fn("SkillRepository.update")(function* (
          skillId: string,
          patch: SkillPatch,
          by: ChangeBy | null = OWNER,
        ) {
          const old = yield* get(skillId);

          if (!old) {
            return null;
          }
          const next = { ...old, ...patch };
          const at = yield* nowIso;
          if (old.agentId) {
            yield* rememberFolder(old.agentId, skillId);
            updateSkillFolder(root, old.agentId, skillId, next);
          }

          yield* db.transaction(() =>
            Effect.gen(function* () {
              yield* db
                .update(skills)
                .set({ ...contentColumns(next), updatedAt: at })
                .where(eq(skills.id, skillId));

              if (!old.agentId && patch.documents) {
                yield* writeDocuments(skillId, next.documents);
              }
            }),
          );

          const skill = required(
            yield* get(skillId),
            "The skill was not stored",
          );
          yield* changes.record(by, "skill", old.agentId, old.id, old, skill);

          return skill;
        }, Effect.orDie);

        const discard = Effect.fn("SkillRepository.discard")(function* (
          skillId: string,
        ) {
          const [row] = yield* db
            .delete(skills)
            .where(eq(skills.id, skillId))
            .returning({ agentId: skills.agentId });
          if (row?.agentId) {
            yield* rememberFolder(row.agentId, skillId);
            removeSkillFolder(root, row.agentId, skillId);
          }
        }, Effect.orDie);

        const remove = Effect.fn("SkillRepository.delete")(function* (
          skillId: string,
          by: ChangeBy | null = OWNER,
        ) {
          const old = yield* get(skillId);

          if (!old) {
            return false;
          }
          yield* discard(skillId);
          yield* changes.record(by, "skill", old.agentId, old.id, old, null);

          return true;
        });

        const restore = Effect.fn("SkillRepository.restore")(function* (
          skill: Skill,
        ) {
          const current = yield* get(skill.id);
          if (skill.agentId) {
            yield* rememberFolder(skill.agentId, skill.id);
            if (current) {
              updateSkillFolder(root, skill.agentId, skill.id, skill);
            } else {
              initializeSkillFolder(root, skill.agentId, skill.id, skill);
            }
          }
          yield* db.transaction(() =>
            Effect.gen(function* () {
              yield* db
                .insert(skills)
                .values({
                  id: skill.id,
                  agentId: skill.agentId,
                  ...contentColumns(skill),
                  createdAt: skill.createdAt,
                  updatedAt: skill.updatedAt,
                })
                .onConflictDoUpdate({
                  target: skills.id,
                  set: { ...contentColumns(skill), updatedAt: skill.updatedAt },
                });
              yield* writeDocuments(
                skill.id,
                skill.agentId ? [] : skill.documents,
              );
            }),
          );
        }, Effect.orDie);

        const recordUse = Effect.fn("SkillRepository.recordUse")(function* (
          skillId: string,
        ) {
          yield* db
            .update(skills)
            .set({
              useCount: sql`${skills.useCount} + 1`,
              lastUsedAt: yield* nowIso,
            })
            .where(eq(skills.id, skillId));
        }, Effect.orDie);

        return SkillRepository.of({
          list: (agentId = null) => list(agentId),
          get,
          create,
          update,
          delete: remove,
          restore,
          discard,
          recordUse,
          transaction,
        });
      }),
    );
  }
}
