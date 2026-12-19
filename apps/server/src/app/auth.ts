import { z } from "@hono/zod-openapi";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { APIError, betterAuth, getCurrentAdapter } from "better-auth";
import type {
  BetterAuthOptions,
  DBAdapter,
  DBTransactionAdapter,
} from "better-auth";
import { getSessionFromCtx } from "better-auth/api";
import { passkey } from "@better-auth/passkey";
import { admin } from "better-auth/plugins/admin";
import { bearer } from "better-auth/plugins/bearer";
import { fallingBackTo } from "../shared/fallback-schema";
import { Option, Schema } from "effect";
import { getMigrations } from "better-auth/db/migration";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { authUsers } from "./auth-schema";
import {
  pinnedConversations,
  userPreferenceFields,
} from "../contract/user-preferences";
import { INVITE_HEADER, invites } from "./invites";
import type { Invites } from "./invites";
import { serverSettingsStore, serverTables } from "./server-settings";
import type { ServerSettingsStore } from "./server-settings";

import { createAuthMiddleware } from "better-auth/api";
import {
  authentikAccess,
  authentikProfile,
  authentikProvider,
  authentikRole,
} from "./authentik";
import type { AuthentikConfig } from "./authentik";

export const ADMIN_ROLE = "admin";

const PasskeySignUp = Schema.fromJsonString(
  Schema.Struct({
    email: Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+$/)),
    name: Schema.String.check(Schema.isMinLength(1)),
    invite: Schema.optionalKey(Schema.String),
  }),
);

const signUpClosed = () =>
  new APIError("FORBIDDEN", {
    message: "Sign-up is closed. Ask an admin for an invite link.",
  });

export const adminCount = (adapter: Pick<DBAdapter, "count">) =>
  adapter.count({
    model: "user",
    where: [{ field: "role", value: ADMIN_ROLE }],
  });

async function ensureAdmin<O extends BetterAuthOptions>(adapter: DBAdapter<O>) {
  if (await adminCount(adapter)) {
    return;
  }

  const [oldest] = await adapter.findMany<{ id: string }>({
    model: "user",
    sortBy: { field: "createdAt", direction: "asc" },
    limit: 1,
  });

  if (oldest) {
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: oldest.id }],
      update: { role: ADMIN_ROLE },
    });
  }
}

export function passkeyOriginFor(baseURL: string) {
  const url = new URL(baseURL);

  if (url.hostname === "127.0.0.1" || url.hostname === "[::1]") {
    url.hostname = "localhost";
  }

  return url.origin;
}

export function trustedOriginsFor(baseURL: string) {
  return [...new Set([new URL(baseURL).origin, passkeyOriginFor(baseURL)])];
}

const isFirstUser = async <O extends BetterAuthOptions>(
  adapter: DBTransactionAdapter<O>,
) => (await adapter.count({ model: "user" })) === 0;

function signUpGate() {
  let settings: ServerSettingsStore;
  let inviteStore: Invites;

  const mayJoin = async <O extends BetterAuthOptions>(
    adapter: DBTransactionAdapter<O>,
    invite: string | null | undefined,
    accepts: (invite: string) => Promise<boolean>,
  ) =>
    (await isFirstUser(adapter)) ||
    settings.get().signUpOpen ||
    (!!invite && (await accepts(invite)));

  return {
    connect(store: ServerSettingsStore, invites: Invites) {
      settings = store;
      inviteStore = invites;
    },
    isFirstUser,
    mayJoin,
    consumeInvite: (invite: string) => inviteStore.consume(invite),
    inviteOpen: (invite: string) => inviteStore.isOpen(invite),
    attribute: (invite: string, userId: string) =>
      inviteStore.attribute(invite, userId),
  };
}

type SignUpGate = ReturnType<typeof signUpGate>;

export type AccountHooks = {
  onPinsChanged?: (userId: string, pins: Array<string>) => void;
};

const storedPins = fallingBackTo(
  z
    .string()
    .transform((text, context) => {
      try {
        return pinnedConversations.parse(JSON.parse(text));
      } catch {
        context.addIssue({ code: "custom", message: "Unreadable pins" });

        return z.NEVER;
      }
    })
    .or(pinnedConversations),
  [],
);

const userDatabaseHooks = (
  gate: SignUpGate,
  hooks: AccountHooks,
  identity?: AuthentikConfig,
  roles = new WeakMap<object, string>(),
  identityChanged = (_userId: string) => {},
) =>
  ({
    user: {
      update: {
        async before(user, context) {
          const role = context && roles.get(context);
          if (identity && role) {
            return { data: { ...user, role } };
          }
          return;
        },
        async after(user, context) {
          if (context && roles.has(context)) {
            identityChanged(user.id);
          }
          hooks.onPinsChanged?.(
            user.id,
            storedPins.parse(user["pinnedConversations"]),
          );
        },
      },
      create: {
        async before(user, context) {
          if (!context) {
            throw signUpClosed();
          }
          if (identity) {
            const role = roles.get(context);
            if (!role) {
              throw signUpClosed();
            }
            return { data: { ...user, role } };
          }
          const adapter = await getCurrentAdapter(context.context.adapter);

          if (await gate.isFirstUser(adapter)) {
            return { data: { ...user, role: ADMIN_ROLE } };
          }

          switch (context.path) {
            case "/admin/create-user":
            case "/passkey/verify-registration":
              return;
            case "/sign-up/email": {
              const invite = context.headers?.get(INVITE_HEADER);

              if (await gate.mayJoin(adapter, invite, gate.consumeInvite)) {
                return;
              }
              throw signUpClosed();
            }

            default:
              throw signUpClosed();
          }
        },
        async after(user, context) {
          if (context && roles.has(context)) {
            identityChanged(user.id);
          }
          const invite = context?.headers?.get(INVITE_HEADER);

          if (invite) {
            await gate.attribute(invite, user.id);
          }
        },
      },
    },
  }) satisfies BetterAuthOptions["databaseHooks"];

const passkeyRegistration = (gate: SignUpGate) =>
  ({
    requireSession: false,
    async resolveUser({ ctx, context }) {
      const signUp = Schema.decodeUnknownOption(PasskeySignUp)(context);

      if (Option.isNone(signUp)) {
        throw new APIError("BAD_REQUEST", {
          message: "A passkey sign-up needs an email and a name",
        });
      }
      const { email, name, invite } = signUp.value;

      if (await ctx.context.internalAdapter.findUserByEmail(email)) {
        throw new APIError("BAD_REQUEST", {
          message: "An account with this email already exists",
        });
      }

      if (!(await gate.mayJoin(ctx.context.adapter, invite, gate.inviteOpen))) {
        throw signUpClosed();
      }

      return { id: randomUUID(), name: email, displayName: name };
    },
    async afterVerification({ ctx, user, context }) {
      if (await getSessionFromCtx(ctx)) {
        return;
      }

      const { email, name, invite } =
        Schema.decodeUnknownSync(PasskeySignUp)(context);

      const adapter = await getCurrentAdapter(ctx.context.adapter);

      if (!(await gate.mayJoin(adapter, invite, gate.consumeInvite))) {
        throw signUpClosed();
      }

      const created = await ctx.context.internalAdapter.createUser(
        {
          id: user.id,
          email,
          name,
          emailVerified: false,
        },
        { method: "passkey" },
      );

      if (invite) {
        await gate.attribute(invite, created.id);
      }

      return { userId: created.id };
    },
  }) satisfies NonNullable<Parameters<typeof passkey>[0]>["registration"];

function authOptions(
  database: Database,
  baseURL: string,
  secretPath: string,
  gate: SignUpGate,
  hooks: AccountHooks,
  identity?: AuthentikConfig,
  identityChanged = (_userId: string) => {},
) {
  const roles = new WeakMap<object, string>();
  const passkeyOrigin = passkeyOriginFor(baseURL);

  return {
    appName: "Crumble",
    baseURL,
    secret: readFileSync(secretPath, "utf8").trim(),
    database,
    trustedOrigins: trustedOriginsFor(baseURL),
    emailAndPassword: {
      enabled: !identity || identity.migration,
      disableSignUp: !!identity,
    },
    account: identity
      ? {
          encryptOAuthTokens: true,
          accountLinking: {
            enabled: true,
            disableImplicitLinking: true,
            updateUserInfoOnLink: true,
          },
        }
      : undefined,
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (!identity) {
          return;
        }
        if (
          ctx.path === "/callback/:id" &&
          ctx.params?.["id"] === "authentik"
        ) {
          return;
        }
        if (ctx.path === "/get-access-token" && !ctx.request && !ctx.headers) {
          return;
        }
        const allowed = [
          "/sign-in/social",
          "/callback/authentik",
          "/link-social",
          "/get-session",
          "/sign-out",
          "/list-accounts",
          "/update-user",
          "/revoke-session",
          "/revoke-sessions",
          "/revoke-other-sessions",
          "/list-sessions",
        ];
        if (identity.migration) {
          allowed.push(
            "/sign-in/email",
            "/passkey/generate-authenticate-options",
            "/passkey/verify-authentication",
          );
        }
        if (!allowed.includes(ctx.path)) {
          throw new APIError("FORBIDDEN", {
            message: "Managed by Authentik",
          });
        }
      }),
    },
    session: { cookieCache: { enabled: false } },
    rateLimit: { enabled: true, storage: "database" },
    user: {
      additionalFields: userPreferenceFields,
      validateUserInfo(data, context) {
        if (!identity) {
          return;
        }
        if (
          data.source.method !== "oauth" ||
          data.source.oauth?.providerId !== "authentik"
        ) {
          return { error: "authentik_required" };
        }
        const profile = authentikProfile.parse(data.source.oauth.profile);
        roles.set(context, authentikRole(identity, profile.groups));
        return;
      },
    },
    databaseHooks: userDatabaseHooks(
      gate,
      hooks,
      identity,
      roles,
      identityChanged,
    ),
    plugins: [
      bearer(),
      admin(),
      serverTables(),
      ...(identity ? [authentikProvider(identity)] : []),
      passkey({
        rpID: new URL(passkeyOrigin).hostname,
        rpName: "Crumble",
        origin: passkeyOrigin,
        registration: passkeyRegistration(gate),
      }),
    ],
  } satisfies BetterAuthOptions;
}

type AccessStatus = "allowed" | "denied" | "unavailable";

export function accessUnavailable() {
  return Response.json(
    { error: "Unable to verify access. Try again shortly." },
    {
      status: 503,
      headers: { "Retry-After": "1", "Cache-Control": "no-store" },
    },
  );
}

export async function createAuth(
  dataDir: string,
  baseURL: string,
  hooks: AccountHooks = {},
  identity?: AuthentikConfig,
) {
  const secretPath = join(dataDir, ".auth-secret");

  if (!existsSync(secretPath)) {
    writeFileSync(secretPath, randomBytes(48).toString("hex"), {
      mode: 0o600,
      flag: "wx",
    });
  }
  chmodSync(secretPath, 0o600);
  const database = new Database(join(dataDir, "auth.sqlite"));
  database.run("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const gate = signUpGate();
  const accessCache = new Map<
    string,
    { status: AccessStatus; expires: number }
  >();
  const options = authOptions(
    database,
    baseURL,
    secretPath,
    gate,
    hooks,
    identity,
    (userId) => accessCache.delete(userId),
  );

  try {
    const { runMigrations } = await getMigrations(options);
    await runMigrations();
    database.transaction(() => {
      const rows = database
        .query<{ id: string; pins: string | null }, []>(
          "SELECT id, pinnedConversations AS pins FROM user",
        )
        .all();

      for (const row of rows) {
        if (row.pins === null) {
          continue;
        }

        const pins = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Array(Schema.String)),
        )(row.pins);

        const retained = pins.filter((pin) => !pin.startsWith("group:"));

        if (retained.length !== pins.length) {
          database
            .query("UPDATE user SET pinnedConversations = ? WHERE id = ?")
            .run(JSON.stringify(retained), row.id);
        }
      }
    })();
    const auth = betterAuth(options);
    const users = drizzle({ client: database });
    const { adapter } = await auth.$context;

    const settings = await serverSettingsStore(adapter);
    const inviteStore = invites(adapter);

    gate.connect(settings, inviteStore);
    if (!identity) {
      await ensureAdmin(adapter);
    }
    const context = await auth.$context;
    const suspended = new Set<string>();
    const exists = (id: string) =>
      users
        .select({ id: authUsers.id })
        .from(authUsers)
        .where(eq(authUsers.id, id))
        .get() !== undefined;
    const linkedAccount = async (id: string) =>
      (await context.internalAdapter.findAccounts(id)).find(
        (account) => account.providerId === "authentik",
      );
    const inFlight = new Map<string, Promise<AccessStatus>>();
    const verifyAccess = async (userId: string): Promise<AccessStatus> => {
      if (!exists(userId)) {
        return "denied";
      }
      if (!identity) {
        return "allowed";
      }
      try {
        const account = await linkedAccount(userId);
        if (!account) {
          if (identity.migration) {
            return "allowed";
          }
          suspended.add(userId);
          await context.internalAdapter.deleteUserSessions(userId);
          return "denied";
        }
        const tokens = await auth.api.getAccessToken({
          body: { accountId: account.id, userId },
        });
        const role = await authentikAccess(
          identity,
          tokens.accessToken,
          account.accountId,
        );
        if (role === null) {
          suspended.add(userId);
          await context.internalAdapter.deleteUserSessions(userId);
          return "denied";
        }
        await adapter.update({
          model: "user",
          where: [{ field: "id", value: userId }],
          update: { role },
        });
        suspended.delete(userId);
        return "allowed";
      } catch {
        suspended.add(userId);
        return "unavailable";
      }
    };
    const accessStatus = (
      userId: string,
      force = false,
    ): Promise<AccessStatus> => {
      const cached = accessCache.get(userId);
      if (!force && cached && cached.expires > Date.now()) {
        return Promise.resolve(cached.status);
      }
      const pending = inFlight.get(userId);
      if (pending) {
        return pending;
      }
      const checking = verifyAccess(userId)
        .then((status) => {
          const ttl = status === "unavailable" ? 1000 : 30_000;
          accessCache.set(userId, { status, expires: Date.now() + ttl });
          return status;
        })
        .finally(() => inFlight.delete(userId));
      inFlight.set(userId, checking);
      return checking;
    };
    if (identity && !identity.migration) {
      const cutoverPath = join(dataDir, ".authentik-cutover");
      if (!existsSync(cutoverPath)) {
        await adapter.deleteMany({ model: "session", where: [] });
        writeFileSync(cutoverPath, identity.issuer, {
          mode: 0o600,
          flag: "wx",
        });
      }
      for (const user of await adapter.findMany<{ id: string }>({
        model: "user",
        limit: 1_000_000,
      })) {
        suspended.add(user.id);
        if (!(await linkedAccount(user.id))) {
          await context.internalAdapter.deleteUserSessions(user.id);
        }
      }
    }

    return {
      identity,
      accessStatus,
      checkAccess: async (userId: string, force = false) =>
        (await accessStatus(userId, force)) === "allowed",
      activeUsers: async (): Promise<Array<string>> => {
        const all = await adapter.findMany<{ id: string }>({
          model: "user",
          limit: 1_000_000,
        });
        const active: Array<string> = [];
        for (const user of all) {
          if (
            !identity ||
            identity.migration ||
            (await linkedAccount(user.id))
          ) {
            active.push(user.id);
          }
        }
        return active;
      },
      auth,
      settings,
      invites: inviteStore,
      adapter,
      isAdmin: async (userId: string) =>
        (await adapter.count({
          model: "user",
          where: [
            { field: "id", value: userId },
            { field: "role", value: ADMIN_ROLE },
          ],
        })) > 0,
      hasUser: (id: string) =>
        exists(id) &&
        (!identity ||
          (!suspended.has(id) &&
            (identity.migration ||
              database
                .query(
                  "SELECT id FROM account WHERE userId = ? AND providerId = 'authentik' LIMIT 1",
                )
                .get(id) !== null))),
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
