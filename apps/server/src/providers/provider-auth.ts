import type { Models } from "@earendil-works/pi-ai";
import { Context, Effect, Layer } from "effect";
import { ProviderCredentials } from "./provider-credentials";
import type { ProviderCredentialStore } from "./provider-credentials";
import { ProviderModels } from "./providers";
import type { SecretInput } from "../contract/secrets";
import { SomaSignIn } from "./soma/oauth";

export type ProviderSignInsAccess = {
  readonly models: Models;
  readonly setApiKey: (
    providerId: string,
    key: SecretInput | undefined,
    baseUrl?: string,
  ) => Promise<void>;
  readonly signOut: (providerId: string) => Promise<void>;
  readonly startSomaOAuth: SomaSignIn["start"];
  readonly pollSomaOAuth: SomaSignIn["poll"];
  readonly cancelSomaOAuth: SomaSignIn["cancel"];
  readonly status: (
    providerId: string,
  ) => ReturnType<ProviderCredentialStore["status"]>;
};

export function providerSignIns(
  credentials: ProviderCredentialStore,
  models: Models,
): ProviderSignInsAccess {
  const soma = new SomaSignIn(credentials);
  return {
    models,
    setApiKey: (providerId, key, baseUrl) => {
      if (providerId === "soma") {
        soma.cancel();
      }
      return credentials.setApiKey(providerId, key, baseUrl);
    },
    signOut: (providerId) => {
      if (providerId === "soma") {
        soma.cancel();
      }
      return credentials.delete(providerId);
    },
    startSomaOAuth: (baseUrl) => soma.start(baseUrl),
    pollSomaOAuth: (id) => soma.poll(id),
    cancelSomaOAuth: (id) => soma.cancel(id),
    status: (providerId) => credentials.status(providerId),
  };
}

export class ProviderSignIns extends Context.Service<
  ProviderSignIns,
  ProviderSignInsAccess
>()("crumble/providers/ProviderSignIns") {
  static readonly layer = Layer.effect(
    ProviderSignIns,
    Effect.gen(function* () {
      const credentials = yield* ProviderCredentials;
      const models = yield* ProviderModels;
      const access = providerSignIns(credentials, models);

      return yield* Effect.acquireRelease(Effect.succeed(access), () =>
        Effect.promise(() => {
          access.cancelSomaOAuth();
          return credentials.idle();
        }),
      );
    }),
  );
}
