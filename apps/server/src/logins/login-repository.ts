import type { z } from "zod";
import type { loginResponse } from "../contract/api-responses";
import { asc } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { hostBoundSecretCrud } from "../bot-secrets/host-bound-secret-repository";
import { lastUseError } from "../bot-secrets/bot-secret-uses";
import { botSecretKey, botSecretsPrefix } from "../secrets/secret-key";
import type { LoginField } from "../contract/secrets";
import { ProductDatabase } from "../shared/product-database";
import { logins } from "./schema";

export type Login = z.infer<typeof loginResponse>;

export const loginFieldKey = (
  agentId: string,
  name: string,
  field: LoginField,
) => botSecretKey(agentId, "login", name, field);

export const loginFieldsPrefix = (agentId: string, name: string) =>
  botSecretsPrefix(agentId, "login", name);

export type LoginRecord = Omit<Login, "fields">;

export class LoginRepository extends Context.Service<
  LoginRepository,
  {
    readonly list: (agentId: string) => Effect.Effect<Array<LoginRecord>>;
    readonly get: (
      agentId: string,
      name: string,
    ) => Effect.Effect<LoginRecord | undefined>;
    readonly save: (
      agentId: string,
      name: string,
      hosts: ReadonlyArray<string>,
    ) => Effect.Effect<LoginRecord>;
    readonly delete: (agentId: string, name: string) => Effect.Effect<boolean>;
    readonly touch: (
      agentId: string,
      name: string,
      at: string,
    ) => Effect.Effect<void>;
  }
>()("crumble/logins/LoginRepository") {
  static readonly layer = Layer.effect(
    LoginRepository,
    Effect.gen(function* () {
      const db = yield* ProductDatabase;

      const crud = hostBoundSecretCrud({
        db,
        service: "LoginRepository",
        table: logins,
        selectRows: (where) =>
          db
            .select({
              name: logins.name,
              hosts: logins.hosts,
              createdAt: logins.createdAt,
              updatedAt: logins.updatedAt,
              lastUsedAt: logins.lastUsedAt,
              lastError: lastUseError("login", logins),
            })
            .from(logins)
            .where(where)
            .orderBy(asc(logins.name))
            .pipe(Effect.orDie),
        mapRow: (row): LoginRecord => row,
        notStoredMessage: "The login was not stored",
      });

      return LoginRepository.of({
        list: crud.list,
        get: crud.get,
        save: (agentId, name, hosts) =>
          crud.upsert(agentId, name, hosts, ({ agentId, name, hosts, at }) =>
            db
              .insert(logins)
              .values({ agentId, name, hosts, createdAt: at, updatedAt: at })
              .onConflictDoUpdate({
                target: [logins.agentId, logins.name],
                set: { hosts, updatedAt: at },
              })
              .pipe(Effect.asVoid, Effect.orDie),
          ),
        delete: crud.delete,
        touch: crud.touch,
      });
    }),
  );
}
