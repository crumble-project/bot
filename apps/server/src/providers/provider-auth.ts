import type { Models } from "@earendil-works/pi-ai";
import { Context, Effect, Layer } from "effect";
import { ProviderCredentials } from "./provider-credentials";
import type { ProviderCredentialStore } from "./provider-credentials";
import { ProviderModels } from "./providers";
import type { SecretInput } from "../contract/secrets";

export type ProviderSignInsAccess = {
  readonly models: Models;
  readonly setApiKey: (
    providerId: string,
    key: SecretInput | undefined,
    baseUrl?: string,
  ) => Promise<void>;
  readonly signOut: (providerId: string) => Promise<void>;
  readonly status: (
    providerId: string,
  ) => ReturnType<ProviderCredentialStore["status"]>;
};

export class ProviderSignIns extends Context.Service<
  ProviderSignIns,
  ProviderSignInsAccess
>()("crumble/providers/ProviderSignIns") {
  static readonly layer = Layer.effect(
    ProviderSignIns,
    Effect.gen(function* () {
      const credentials = yield* ProviderCredentials;
      const models = yield* ProviderModels;

      const access: ProviderSignInsAccess = {
        models,
        setApiKey: (providerId, key, baseUrl) =>
          credentials.setApiKey(providerId, key, baseUrl),
        signOut: (providerId) => credentials.delete(providerId),
        status: (providerId) => credentials.status(providerId),
      };

      return yield* Effect.acquireRelease(Effect.succeed(access), () =>
        Effect.promise(() => credentials.idle()),
      );
    }),
  );
}
