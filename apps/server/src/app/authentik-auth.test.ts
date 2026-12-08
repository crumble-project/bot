import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "./auth";
import { authentikConfig } from "./authentik";

const origin = "http://localhost:7337";
const password = "correct horse battery";

function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const state = {
    nonce: "",
    sub: "subject",
    email: "owner@example.com",
    groups: [] as Array<string>,
    active: true,
    outage: false,
    refreshes: 0,
    introspections: 0,
    badNonce: false,
    missingIdToken: false,
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      if (state.outage) return new Response("Unavailable", { status: 503 });
      if (url.pathname.endsWith("openid-configuration"))
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}authorize`,
          token_endpoint: `${issuer}token`,
          userinfo_endpoint: `${issuer}userinfo`,
          introspection_endpoint: `${issuer}introspect`,
          jwks_uri: `${issuer}jwks`,
          id_token_signing_alg_values_supported: ["RS256"],
        });
      if (url.pathname === "/jwks")
        return Response.json({
          keys: [
            {
              ...publicKey.export({ format: "jwk" }),
              kid: "test",
              alg: "RS256",
              use: "sig",
            },
          ],
        });
      if (url.pathname === "/token") {
        const body = new URLSearchParams(await request.text());
        if (body.get("grant_type") === "refresh_token") state.refreshes++;
        const encode = (value: unknown) =>
          Buffer.from(JSON.stringify(value)).toString("base64url");
        const input = `${encode({ alg: "RS256", kid: "test" })}.${encode({ iss: issuer, aud: "client", sub: state.sub, email: state.email, email_verified: true, groups: state.groups, nonce: state.badNonce ? "wrong" : state.nonce, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })}`;
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 3600,
          token_type: "Bearer",
          ...(state.missingIdToken
            ? {}
            : {
                id_token: `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`,
              }),
        });
      }
      if (url.pathname === "/userinfo")
        return Response.json({
          sub: state.sub,
          email: state.email,
          email_verified: true,
          name: "Owner",
          groups: state.groups,
        });
      if (url.pathname === "/introspect") {
        state.introspections++;
        const body = new URLSearchParams(await request.text());
        expect(body.get("client_secret")).toBe("secret");
        expect(body.get("token")).toBe("access");
        return Response.json({ active: state.active, sub: state.sub });
      }
      return new Response("", { status: 404 });
    },
  });
  const issuer = `http://127.0.0.1:${server.port}/`;
  const identity = authentikConfig({
    CRUMBLE_AUTHENTIK_ISSUER: issuer,
    CRUMBLE_AUTHENTIK_CLIENT_ID: "client",
    CRUMBLE_AUTHENTIK_CLIENT_SECRET: "secret",
  });
  return { state, server, identity };
}

type Accounts = Awaited<ReturnType<typeof createAuth>>;
const request = (
  accounts: Accounts,
  path: string,
  body?: unknown,
  cookie = "",
) =>
  accounts.auth.handler(
    new Request(`${origin}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin, "content-type": "application/json", cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

async function login(
  accounts: Accounts,
  fixture: ReturnType<typeof provider>,
  linkCookie?: string,
) {
  const start = await request(
    accounts,
    linkCookie ? "/link-social" : "/sign-in/social",
    { provider: "authentik", callbackURL: origin, disableRedirect: true },
    linkCookie,
  );
  expect(start.status).toBe(200);
  const authorization = new URL((await start.json()).url);
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  fixture.state.nonce = authorization.searchParams.get("nonce")!;
  expect(fixture.state.nonce).toBeTruthy();
  return request(
    accounts,
    `/callback/authentik?state=${authorization.searchParams.get("state")}&code=code`,
    undefined,
    [linkCookie, cookies(start)].filter(Boolean).join("; "),
  );
}

test("Authentik provisions without first-admin promotion, refreshes, denies outages and revokes definitive removal", async () => {
  const fixture = provider();
  const accounts = await createAuth(
    mkdtempSync(join(tmpdir(), "authentik-")),
    origin,
    {},
    fixture.identity,
  );
  try {
    await accounts.settings.update({ signUpOpen: false });
    const response = await login(accounts, fixture);
    expect(response.headers.get("location")).toBe(origin);
    const [user] = await accounts.adapter.findMany<{ id: string }>({
      model: "user",
    });
    expect(user).toBeDefined();
    const id = user!.id;
    expect(await accounts.isAdmin(id)).toBe(false);
    expect(await accounts.checkAccess(id)).toBe(true);
    expect(await accounts.activeUsers()).toEqual([id]);
    const before = fixture.state.introspections;
    await Promise.all([accounts.checkAccess(id), accounts.checkAccess(id)]);
    expect(fixture.state.introspections).toBe(before);
    await Promise.all([
      accounts.checkAccess(id, true),
      accounts.checkAccess(id, true),
    ]);
    expect(fixture.state.introspections).toBe(before + 1);
    fixture.state.groups = ["crumble-admins"];
    expect(await accounts.checkAccess(id, true)).toBe(true);
    expect(await accounts.isAdmin(id)).toBe(true);
    const [account] = await accounts.adapter.findMany<{
      id: string;
      accessToken: string;
    }>({ model: "account" });
    expect(account!.accessToken).not.toBe("access");
    await accounts.adapter.update({
      model: "account",
      where: [{ field: "id", value: account!.id }],
      update: { accessTokenExpiresAt: new Date(0) },
    });
    expect(await accounts.checkAccess(id, true)).toBe(true);
    expect(fixture.state.refreshes).toBe(1);
    fixture.state.outage = true;
    expect(await accounts.checkAccess(id, true)).toBe(false);
    expect(await accounts.activeUsers()).toEqual([id]);
    expect(accounts.hasUser(id)).toBe(false);
    fixture.state.outage = false;
    expect(await accounts.checkAccess(id, true)).toBe(true);
    fixture.state.active = false;
    expect(await accounts.checkAccess(id, true)).toBe(false);
    expect(await accounts.adapter.count({ model: "session" })).toBe(0);
    expect(await accounts.adapter.count({ model: "user" })).toBe(1);
    fixture.state.active = true;
    fixture.state.groups = [];
    expect((await login(accounts, fixture)).headers.get("location")).toBe(
      origin,
    );
    expect(await accounts.checkAccess(id)).toBe(true);
    expect(await accounts.isAdmin(id)).toBe(false);
    fixture.state.sub = "different";
    expect(await accounts.checkAccess(id, true)).toBe(false);
  } finally {
    accounts.close();
    fixture.server.stop(true);
  }
});

test("migration permits old login, refuses signup and links explicitly preserving the user ID", async () => {
  const fixture = provider();
  const directory = mkdtempSync(join(tmpdir(), "authentik-"));
  const local = await createAuth(directory, origin);
  const old = await local.auth.api.signUpEmail({
    body: { email: fixture.state.email, password, name: "Owner" },
  });
  local.close();
  const accounts = await createAuth(
    directory,
    origin,
    {},
    { ...fixture.identity, migration: true },
  );
  try {
    expect(await accounts.checkAccess(old.user.id)).toBe(true);
    const signup = await request(accounts, "/sign-up/email", {
      email: "new@example.com",
      password,
      name: "New",
    });
    expect(signup.status).toBe(403);
    const implicit = await login(accounts, fixture);
    expect(implicit.headers.get("location")).toContain("error=");
    expect(
      await accounts.adapter.count({
        model: "account",
        where: [{ field: "providerId", value: "authentik" }],
      }),
    ).toBe(0);
    const signedIn = await request(accounts, "/sign-in/email", {
      email: fixture.state.email,
      password,
    });
    expect(signedIn.status).toBe(200);
    const linked = await login(accounts, fixture, cookies(signedIn));
    expect(linked.headers.get("location")).not.toContain("error=");
    expect(await accounts.adapter.count({ model: "user" })).toBe(1);
    expect(await accounts.checkAccess(old.user.id)).toBe(true);
    expect(await accounts.isAdmin(old.user.id)).toBe(false);
    expect(
      (
        await request(
          accounts,
          "/admin/create-user",
          { email: "new@example.com", password, name: "New" },
          cookies(signedIn),
        )
      ).status,
    ).toBe(403);
  } finally {
    accounts.close();
    fixture.server.stop(true);
  }
});

test("cutover revokes unlinked sessions and never promotes legacy users", async () => {
  const fixture = provider();
  const directory = mkdtempSync(join(tmpdir(), "authentik-"));
  const local = await createAuth(directory, origin);
  const old = await local.auth.api.signUpEmail({
    body: { email: "legacy@example.com", password, name: "Legacy" },
  });
  await local.adapter.update({
    model: "user",
    where: [{ field: "id", value: old.user.id }],
    update: { role: "user" },
  });
  local.close();
  const accounts = await createAuth(directory, origin, {}, fixture.identity);
  try {
    expect(accounts.hasUser(old.user.id)).toBe(false);
    expect(await accounts.checkAccess(old.user.id)).toBe(false);
    expect(await accounts.adapter.count({ model: "session" })).toBe(0);
    expect(await accounts.isAdmin(old.user.id)).toBe(false);
    expect(
      (
        await request(accounts, "/sign-in/email", {
          email: "legacy@example.com",
          password,
        })
      ).status,
    ).toBe(403);
  } finally {
    accounts.close();
    fixture.server.stop(true);
  }
});

test("rejects nonce mismatch and missing ID tokens", async () => {
  const fixture = provider();
  const accounts = await createAuth(
    mkdtempSync(join(tmpdir(), "authentik-")),
    origin,
    {},
    fixture.identity,
  );
  try {
    fixture.state.badNonce = true;
    expect((await login(accounts, fixture)).headers.get("location")).toContain(
      "error=",
    );
    fixture.state.badNonce = false;
    fixture.state.missingIdToken = true;
    expect((await login(accounts, fixture)).headers.get("location")).toContain(
      "error=",
    );
    expect(await accounts.adapter.count({ model: "user" })).toBe(0);
  } finally {
    accounts.close();
    fixture.server.stop(true);
  }
});
