import { z } from "@hono/zod-openapi";
import { genericOAuth } from "better-auth/plugins/generic-oauth";

export type AuthentikConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  adminGroup: string;
  migration: boolean;
};

const issuerURL = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  }, "Authentik issuer must use HTTPS (HTTP is allowed only on loopback)");

export function authentikConfig(
  env: Record<string, string | undefined>,
): AuthentikConfig {
  const config = z
    .object({
      CRUMBLE_AUTHENTIK_ISSUER: issuerURL,
      CRUMBLE_AUTHENTIK_CLIENT_ID: z.string().trim().min(1),
      CRUMBLE_AUTHENTIK_CLIENT_SECRET: z.string().trim().min(1),
      CRUMBLE_AUTHENTIK_ADMIN_GROUP: z
        .string()
        .trim()
        .min(1)
        .default("crumble-admins"),
      CRUMBLE_AUTH_MIGRATION: z.enum(["0", "1"]).optional(),
    })
    .parse(env);
  return {
    issuer: config.CRUMBLE_AUTHENTIK_ISSUER,
    clientId: config.CRUMBLE_AUTHENTIK_CLIENT_ID,
    clientSecret: config.CRUMBLE_AUTHENTIK_CLIENT_SECRET,
    adminGroup: config.CRUMBLE_AUTHENTIK_ADMIN_GROUP,
    migration: config.CRUMBLE_AUTH_MIGRATION === "1",
  };
}

export const authentikAccountId = (identity: AuthentikConfig, sub: string) =>
  JSON.stringify([identity.issuer, sub]);

export const authentikRole = (
  identity: AuthentikConfig,
  groups: Array<string>,
) => (groups.includes(identity.adminGroup) ? "admin" : "user");

export const authentikProfile = z.object({
  sub: z.string().min(1),
  groups: z.array(z.string()),
});

export function authentikProvider(identity: AuthentikConfig) {
  return genericOAuth({
    config: [
      {
        providerId: "authentik",
        discoveryUrl: `${identity.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
        clientId: identity.clientId,
        clientSecret: identity.clientSecret,
        requireIdTokenVerification: true,
        pkce: true,
        scopes: ["openid", "profile", "email", "offline_access"],
        overrideUserInfo: true,
        async getUserInfo(tokens) {
          if (!tokens.idToken || !tokens.accessToken) {
            return null;
          }
          const claims = z
            .object({ iss: z.literal(identity.issuer), sub: z.string().min(1) })
            .parse(
              JSON.parse(
                Buffer.from(
                  tokens.idToken.split(".")[1] ?? "",
                  "base64url",
                ).toString(),
              ),
            );
          const discoveryResponse = await fetch(
            `${identity.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
            { signal: AbortSignal.timeout(10_000) },
          );
          if (!discoveryResponse.ok) {
            return null;
          }
          const discovery = z
            .object({
              issuer: z.literal(identity.issuer),
              userinfo_endpoint: issuerURL,
            })
            .parse(await discoveryResponse.json());
          const response = await fetch(discovery.userinfo_endpoint, {
            headers: { authorization: `Bearer ${tokens.accessToken}` },
            signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok) {
            return null;
          }
          const profile = authentikProfile
            .extend({
              email: z.string().email(),
              email_verified: z.boolean(),
              name: z.string().optional(),
            })
            .parse(await response.json());
          if (profile.sub !== claims.sub) {
            return null;
          }
          return {
            ...profile,
            iss: claims.iss,
            emailVerified: profile.email_verified,
          };
        },
        accountSubject: ({ profile }) =>
          authentikAccountId(identity, authentikProfile.parse(profile).sub),
        mapProfileToUser(profile) {
          if (profile["iss"] !== identity.issuer) {
            throw new Error("Authentik issuer mismatch");
          }
          const verified = authentikProfile.parse(profile);
          return { role: authentikRole(identity, verified.groups) };
        },
      },
    ],
  });
}

export async function authentikAccess(
  identity: AuthentikConfig,
  accessToken: string,
  accountId: string,
) {
  const response = await fetch(
    `${identity.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    {
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    throw new Error("Authentik discovery unavailable");
  }
  const discovery = z
    .object({
      issuer: issuerURL,
      introspection_endpoint: issuerURL,
      userinfo_endpoint: issuerURL,
    })
    .parse(await response.json());
  if (discovery.issuer !== identity.issuer) {
    throw new Error("Authentik issuer mismatch");
  }
  const introspection = await fetch(discovery.introspection_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: accessToken,
      token_type_hint: "access_token",
      client_id: identity.clientId,
      client_secret: identity.clientSecret,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!introspection.ok) {
    throw new Error("Authentik introspection unavailable");
  }
  const token = z
    .object({ active: z.boolean(), sub: z.string().optional() })
    .parse(await introspection.json());
  if (
    !token.active ||
    !token.sub ||
    authentikAccountId(identity, token.sub) !== accountId
  ) {
    return null;
  }
  const info = await fetch(discovery.userinfo_endpoint, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (info.status === 401 || info.status === 403) {
    return null;
  }
  if (!info.ok) {
    throw new Error("Authentik userinfo unavailable");
  }
  const profile = authentikProfile.parse(await info.json());
  if (authentikAccountId(identity, profile.sub) !== accountId) {
    return null;
  }
  return authentikRole(identity, profile.groups);
}
