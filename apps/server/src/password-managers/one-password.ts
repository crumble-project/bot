import { ONE_PASSWORD_ITEM } from "../contract/secrets";
import { errorText } from "../shared/errors";
import {
  AuthExpiredError,
  createClient,
  RateLimitExceededError,
} from "@1password/sdk";
import type { ResolveReferenceError } from "@1password/sdk";
import { Effect, Redacted, Result, Schema } from "effect";
import {
  PasswordManagerProvider,
  PasswordManagerTokenRejected,
  PasswordManagerUnreachable,
  SecretUnreadable,
} from "./password-manager";
import type { PasswordManagerClient, SecretRead } from "./password-manager";

const NAME = "1Password";

const rejectsToken = (cause: unknown) =>
  cause instanceof AuthExpiredError ||
  /invalid user input|authentication error/i.test(errorText(cause));

const failure = (cause: unknown) =>
  rejectsToken(cause)
    ? new PasswordManagerTokenRejected({
        message: `rejected the service account token: ${errorText(cause)}`,
      })
    : new PasswordManagerUnreachable({
        message:
          cause instanceof RateLimitExceededError
            ? `limited this account's requests: ${errorText(cause)}`
            : `could not be reached: ${errorText(cause)}`,
        cause,
      });

const reasons: Partial<Record<ResolveReferenceError["type"], string>> = {
  vaultNotFound: "has no vault the service account can read that matches",
  itemNotFound: "has no item that matches",
  fieldNotFound: "has no such field on the item",
  tooManyVaults: "has more than one vault that matches",
  tooManyItems: "has more than one item that matches",
  tooManyMatchingFields: "has more than one field that matches",
  parsing: "can't parse the reference",
};

const COMPUTED_CODE = "?attribute=totp";

export class OnePasswordProvider extends PasswordManagerProvider {
  readonly id = "1password" as const;
  readonly name = NAME;
  readonly reference = Schema.String.check(
    Schema.isPattern(new RegExp(`^${ONE_PASSWORD_ITEM}/.+$`)),
  );

  override itemFields(item: string) {
    return {
      username: `${item}/username`,
      password: `${item}/password`,
      one_time_code: `${item}/one-time password${COMPUTED_CODE}`,
    };
  }

  override isVolatile(reference: string) {
    return reference.endsWith(COMPUTED_CODE);
  }

  signIn(
    token: Redacted.Redacted,
  ): Effect.Effect<
    PasswordManagerClient,
    PasswordManagerTokenRejected | PasswordManagerUnreachable
  > {
    return Effect.tryPromise({
      try: () =>
        createClient({
          auth: Redacted.value(token),
          integrationName: "Crumble",
          integrationVersion: "1",
        }),
      catch: failure,
    }).pipe(
      Effect.map((client) => ({
        read: (references) =>
          Effect.tryPromise({
            try: () => client.secrets.resolveAll([...references]),
            catch: failure,
          }).pipe(
            Effect.map(
              ({ individualResponses }) =>
                new Map(
                  references.map((reference): [string, SecretRead] => {
                    const response = individualResponses[reference];

                    if (response?.content) {
                      return [
                        reference,
                        Result.succeed(Redacted.make(response.content.secret)),
                      ];
                    }

                    const type = response?.error?.type ?? "other";

                    return [
                      reference,
                      Result.fail(
                        new SecretUnreadable({
                          reference,
                          message:
                            reasons[type] ?? `could not read it: ${type}`,
                          ...(type === "fieldNotFound" && {
                            kind: "missing-field" as const,
                          }),
                        }),
                      ),
                    ];
                  }),
                ),
            ),
          ),
      })),
    );
  }
}

export const onePassword = new OnePasswordProvider();
