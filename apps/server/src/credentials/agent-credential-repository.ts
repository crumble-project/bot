import type { z } from "zod";
import type {
  credentialResponse,
  credentialUseResponse,
} from "../contract/api-responses";
import { randomBytes } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { hostBoundSecretCrud } from "../bot-secrets/host-bound-secret-repository";
import type { BotSecretRequest } from "../bot-secrets/bot-secret-requests";
import { parseHosts } from "../bot-secrets/schema";
import { lastUseError } from "../bot-secrets/bot-secret-uses";
import { botSecretKey } from "../secrets/secret-key";
import { ProductDatabase } from "../shared/product-database";
import { required } from "../shared/required";
import { SecretBox } from "../shared/secret-box";
import { agentCredentials, credentialAuthorities } from "./schema";

export type AgentCredential = z.infer<typeof credentialResponse>;

export type CredentialRequest = Omit<BotSecretRequest, "oneTimeCode">;

export type CredentialGrant = {
  name: string;
  hosts: Array<string>;
  placeholder: string;
};

export type CredentialUse = z.infer<typeof credentialUseResponse>;

export const credentialSecretKey = (agentId: string, name: string) =>
  botSecretKey(agentId, "credential", name);

export type CredentialRecord = Omit<AgentCredential, "secret">;

export type CredentialAuthority = { certificate: string; key: string };

export class AgentCredentialRepository extends Context.Service<
  AgentCredentialRepository,
  {
    readonly list: (agentId: string) => Effect.Effect<Array<CredentialRecord>>;
    readonly get: (
      agentId: string,
      name: string,
    ) => Effect.Effect<CredentialRecord | undefined>;
    readonly save: (
      agentId: string,
      name: string,
      input: { hosts: Array<string>; github: boolean },
    ) => Effect.Effect<CredentialRecord>;
    readonly delete: (agentId: string, name: string) => Effect.Effect<boolean>;
    readonly placeholders: (
      agentId: string,
    ) => Effect.Effect<Record<string, string>>;
    readonly grants: (agentId: string) => Effect.Effect<Array<CredentialGrant>>;
    readonly getAuthority: (
      agentId: string,
    ) => Effect.Effect<CredentialAuthority | undefined>;
    readonly saveAuthority: (
      agentId: string,
      authority: CredentialAuthority,
    ) => Effect.Effect<CredentialAuthority>;
    readonly touch: (
      agentId: string,
      name: string,
      at: string,
    ) => Effect.Effect<void>;
  }
>()("crumble/credentials/AgentCredentialRepository") {
  static readonly layer = Layer.effect(
    AgentCredentialRepository,
    Effect.gen(function* () {
      const db = yield* ProductDatabase;
      const box = yield* SecretBox;

      const crud = hostBoundSecretCrud({
        db,
        service: "AgentCredentialRepository",
        table: agentCredentials,
        selectRows: (where) =>
          db
            .select({
              name: agentCredentials.name,
              hosts: agentCredentials.hosts,
              createdAt: agentCredentials.createdAt,
              updatedAt: agentCredentials.updatedAt,
              lastUsedAt: agentCredentials.lastUsedAt,
              github: agentCredentials.github,
              lastError: lastUseError("credential", agentCredentials),
            })
            .from(agentCredentials)
            .where(where)
            .orderBy(asc(agentCredentials.name))
            .pipe(Effect.orDie),
        mapRow: (row): CredentialRecord => row,
        notStoredMessage: "The agent credential was not stored",
      });

      const save = (
        agentId: string,
        name: string,
        input: { hosts: Array<string>; github: boolean },
      ) =>
        crud.upsert(agentId, name, input.hosts, ({ hosts, at }) =>
          db
            .insert(agentCredentials)
            .values({
              agentId,
              name,
              hosts,
              github: input.github,
              placeholder: `crumble-credential-${randomBytes(24).toString("hex")}`,
              createdAt: at,
              updatedAt: at,
            })
            .onConflictDoUpdate({
              target: [agentCredentials.agentId, agentCredentials.name],
              set: { hosts, github: input.github, updatedAt: at },
            })
            .pipe(Effect.asVoid, Effect.orDie),
        );

      const placeholders = Effect.fn("AgentCredentialRepository.placeholders")(
        function* (agentId: string) {
          const rows = yield* db
            .select({
              name: agentCredentials.name,
              placeholder: agentCredentials.placeholder,
            })
            .from(agentCredentials)
            .where(eq(agentCredentials.agentId, agentId))
            .orderBy(asc(agentCredentials.name));

          return Object.fromEntries(
            rows.map((row) => [row.name, row.placeholder]),
          );
        },
        Effect.orDie,
      );

      const grants = Effect.fn("AgentCredentialRepository.grants")(function* (
        agentId: string,
      ) {
        const rows = yield* db
          .select({
            name: agentCredentials.name,
            hosts: agentCredentials.hosts,
            placeholder: agentCredentials.placeholder,
          })
          .from(agentCredentials)
          .where(eq(agentCredentials.agentId, agentId))
          .orderBy(asc(agentCredentials.name));

        return rows.map((row): CredentialGrant => ({
          name: row.name,
          hosts: parseHosts(row.hosts),
          placeholder: row.placeholder,
        }));
      }, Effect.orDie);

      const getAuthority = Effect.fn("AgentCredentialRepository.getAuthority")(
        function* (agentId: string) {
          const [row] = yield* db
            .select()
            .from(credentialAuthorities)
            .where(eq(credentialAuthorities.agentId, agentId));

          return row
            ? { certificate: row.certificate, key: box.decrypt(row.key) }
            : undefined;
        },
        Effect.orDie,
      );

      const saveAuthority = Effect.fn(
        "AgentCredentialRepository.saveAuthority",
      )(function* (agentId: string, authority: CredentialAuthority) {
        yield* db
          .insert(credentialAuthorities)
          .values({
            agentId,
            certificate: authority.certificate,
            key: box.encrypt(authority.key),
          })
          .onConflictDoNothing({ target: credentialAuthorities.agentId });

        return required(
          yield* getAuthority(agentId),
          "The credential authority was not stored",
        );
      }, Effect.orDie);

      return AgentCredentialRepository.of({
        list: crud.list,
        get: crud.get,
        save,
        delete: crud.delete,
        placeholders,
        grants,
        getAuthority,
        saveAuthority,
        touch: crud.touch,
      });
    }),
  );
}
