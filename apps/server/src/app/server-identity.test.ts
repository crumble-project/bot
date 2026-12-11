import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { startServer } from "./server";

function provider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const state = { active: true, nonce: "" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path.endsWith("openid-configuration"))
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}authorize`,
          token_endpoint: `${issuer}token`,
          userinfo_endpoint: `${issuer}userinfo`,
          introspection_endpoint: `${issuer}introspect`,
          jwks_uri: `${issuer}jwks`,
          id_token_signing_alg_values_supported: ["RS256"],
        });
      if (path === "/jwks")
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
      if (path === "/token") {
        const encode = (value: unknown) =>
          Buffer.from(JSON.stringify(value)).toString("base64url");
        const input = `${encode({ alg: "RS256", kid: "test" })}.${encode({
          iss: issuer,
          aud: "crumble",
          sub: "owner",
          nonce: state.nonce,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
        })}`;
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 3600,
          token_type: "Bearer",
          id_token: `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`,
        });
      }
      if (path === "/userinfo")
        return Response.json({
          sub: "owner",
          email: "owner@example.test",
          email_verified: true,
          name: "Owner",
          groups: ["crumble-admins"],
        });
      if (path === "/introspect")
        return Response.json({ active: state.active, sub: "owner" });
      return new Response("Not found", { status: 404 });
    },
  });
  const issuer = server.url.origin + "/";
  return {
    state,
    server,
    identity: {
      issuer,
      clientId: "crumble",
      clientSecret: "secret",
      adminGroup: "crumble-admins",
      migration: false,
    },
  };
}

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

test.serial(
  "Authentik callback reaches the server, suspension closes the tenant, and reauthentication keeps its data",
  async () => {
    const fixture = provider();
    const dataDir = mkdtempSync(join(tmpdir(), "crumble-identity-server-"));
    let starts = 0;
    let stops = 0;
    const stopped = Promise.withResolvers<void>();
    const setInterval = globalThis.setInterval;
    let sweep: (() => void) | undefined;
    const timerSpy = spyOn(globalThis, "setInterval").mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: Array<unknown>
    ) => {
      if (timeout === 60_000 && typeof handler === "function") {
        sweep = () => handler(...args);
      }
      return setInterval(handler, timeout, ...args);
    }) as typeof globalThis.setInterval);
    const running = await startServer({
      dataDir,
      port: 0,
      identity: fixture.identity,
      workspaces: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            starts++;
            return undefined;
          }),
          () =>
            Effect.sync(() => {
              stops++;
              stopped.resolve();
            }),
        ),
    });
    timerSpy.mockRestore();
    const origin = running.server.url.origin;
    const login = async () => {
      const start = await fetch(`${origin}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "authentik",
          callbackURL: origin,
          disableRedirect: true,
        }),
      });
      expect(start.status).toBe(200);
      const authorization = new URL((await start.json()).url);
      fixture.state.nonce = authorization.searchParams.get("nonce")!;
      const callback = await fetch(
        `${origin}/api/auth/callback/authentik?state=${authorization.searchParams.get("state")}&code=approved`,
        {
          redirect: "manual",
          headers: { cookie: cookies(start), "sec-fetch-site": "cross-site" },
        },
      );
      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toBe(origin);
      return { cookie: cookies(callback), origin };
    };
    try {
      expect(
        await (await fetch(`${origin}/api/auth/crumble-config`)).json(),
      ).toEqual({ authentik: true, migration: false });
      const first = await login();
      const created = await fetch(`${origin}/v1/agents`, {
        method: "POST",
        headers: { ...first, "content-type": "application/json" },
        body: JSON.stringify({ name: "Retained bot" }),
      });
      expect(created.status).toBe(201);
      const bot = await created.json();
      expect(starts).toBe(1);
      expect(
        (await fetch(`${origin}/v1/admin/users`, { headers: first })).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${origin}/api/auth/sign-up/email`, {
            method: "POST",
            headers: { origin },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${origin}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { origin },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${origin}/api/auth/link-social`, {
            method: "POST",
            headers: first,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${origin}/v1/admin/settings`, {
            method: "PATCH",
            headers: { ...first, "content-type": "application/json" },
            body: JSON.stringify({ signUpOpen: true }),
          })
        ).status,
      ).toBe(400);
      fixture.state.active = false;
      expect(sweep).toBeDefined();
      sweep!();
      await stopped.promise;
      const denied = await fetch(`${origin}/v1/agents`, { headers: first });
      expect(denied.status).toBe(401);
      expect(stops).toBe(1);
      fixture.state.active = true;
      const second = await login();
      const restored = await fetch(`${origin}/v1/agents`, { headers: second });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject([
        { id: bot.id, name: "Retained bot" },
      ]);
      expect(starts).toBe(2);
      expect(
        (await fetch(`${origin}/v1/agents`, { headers: first })).status,
      ).toBe(401);
      const nativeStart = await fetch(
        `${origin}/api/auth/native/start?${new URLSearchParams({
          redirect_uri: "ng.crumbli.android:/auth/callback",
          state: "app-state",
          code_challenge: "c".repeat(43),
        })}`,
        { redirect: "manual", headers: { "sec-fetch-site": "cross-site" } },
      );
      expect(nativeStart.status).toBe(302);
      const complete = new URL(
        nativeStart.headers.get("location")!,
      ).searchParams.get("next")!;
      const returned = await fetch(`${origin}${complete}`, {
        redirect: "manual",
        headers: { cookie: second.cookie, "sec-fetch-site": "cross-site" },
      });
      expect(returned.status).toBe(302);
      expect(returned.headers.get("location")).toStartWith(
        "ng.crumbli.android:/auth/callback?code=",
      );
      expect(
        (
          await fetch(`${origin}${complete}`, {
            redirect: "manual",
            headers: { cookie: second.cookie, origin: "https://evil.test" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(
            `${origin}/api/auth/callback/authentik?code=forged&state=forged`,
            { redirect: "manual", headers: { "sec-fetch-site": "cross-site" } },
          )
        ).status,
      ).not.toBe(200);
      expect(
        (
          await fetch(
            `${origin}/api/auth/callback/authentik?code=forged&state=forged`,
            { redirect: "manual", headers: { origin: "https://evil.test" } },
          )
        ).status,
      ).toBe(403);
    } finally {
      await running.close();
      fixture.server.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);
