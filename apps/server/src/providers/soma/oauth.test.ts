import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { productLayer } from "../../app/product-layer";
import { secretsLayer } from "../../secrets/secrets";
import { ProviderCredentials } from "../provider-credentials";
import { hostModels } from "../providers";
import { somaProvider } from "./plugin";
import { SomaSignIn } from "./oauth";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function credentials() {
  const dir = mkdtempSync(join(tmpdir(), "crumble-soma-oauth-"));
  const scope = Scope.makeUnsafe();
  cleanups.push(() => {
    Effect.runSync(Scope.close(scope, Exit.void));
    rmSync(dir, { recursive: true, force: true });
  });
  return Context.get(
    Effect.runSync(
      Layer.buildWithScope(
        ProviderCredentials.layer.pipe(
          Layer.provideMerge(secretsLayer([])),
          Layer.provideMerge(productLayer(dir)),
        ),
        scope,
      ),
    ),
    ProviderCredentials,
  );
}

function setup() {
  const store = credentials();
  let now = 1000;
  let approved = false;
  let grants = 0;
  let tokenRequests = 0;
  let mode: "normal" | "error" | "unsafe-url" = "normal";
  let tokenWait: Promise<void> | undefined;
  const requested = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname;
      expect(request.headers.get("content-type")).toBe(
        "application/x-www-form-urlencoded",
      );
      const body = await request.formData();
      expect(body.get("client_id")).toBe("crumble");
      if (path === "/oauth/device") {
        expect(body.get("label")).toBe("Crumble");
        grants++;
        return Response.json({
          device_code: `private-device-${grants}`,
          user_code: "ABCD-EFGH",
          verification_uri:
            mode === "unsafe-url"
              ? "https://evil.test/oauth/device"
              : `${server.url.origin}/oauth/device`,
          expires_in: 600,
          interval: 2,
        });
      }
      expect(path).toBe("/oauth/token");
      expect(body.get("grant_type")).toBe(
        "urn:ietf:params:oauth:grant-type:device_code",
      );
      expect(body.get("device_code")).toBe(`private-device-${grants}`);
      tokenRequests++;
      requested.resolve();
      await tokenWait;
      if (mode === "error")
        return Response.json({ error: "private-token-error" }, { status: 400 });
      return approved
        ? Response.json({
            access_token: "issued-private-token",
            token_type: "Bearer",
            user: "owner",
            token_id: "tok_1",
            client: "crumble",
          })
        : Response.json({ error: "authorization_pending" }, { status: 400 });
    },
  });
  cleanups.push(() => server.stop(true));
  const committing = Promise.withResolvers<void>();
  const signIn = new SomaSignIn(
    {
      commitLogin: (...args) => {
        const commit = store.commitLogin(...args);
        committing.resolve();
        return commit;
      },
    },
    globalThis.fetch,
    () => now,
  );
  cleanups.push(() => signIn.cancel());
  return {
    store,
    signIn,
    url: server.url.origin,
    requested: requested.promise,
    committing: committing.promise,
    advance: (ms = 2000) => {
      now += ms;
    },
    approve: () => {
      approved = true;
    },
    mode: (value: typeof mode) => {
      mode = value;
    },
    wait: (value: Promise<void>) => {
      tokenWait = value;
    },
    tokenRequests: () => tokenRequests,
  };
}

test("device approval stores the issued token and makes it available to model auth without exposing it to the browser", async () => {
  const s = setup();
  const start = await s.signIn.start(s.url);
  expect(start).toEqual({
    id: expect.any(String),
    userCode: "ABCD-EFGH",
    verificationUri: `${s.url}/oauth/device?user_code=ABCD-EFGH`,
    expiresAt: 601000,
    interval: 2,
  });
  expect(JSON.stringify(start)).not.toContain("private-device");
  expect(await s.signIn.poll(start.id)).toEqual({ configured: false });
  expect(s.tokenRequests()).toBe(0);
  s.advance();
  expect(await s.signIn.poll(start.id)).toEqual({ configured: false });
  expect(s.tokenRequests()).toBe(1);
  s.advance();
  s.approve();
  expect(await s.signIn.poll(start.id)).toEqual({ configured: true });
  const models = hostModels(s.store, [{ provider: somaProvider({}) }]);
  expect((await models.getAuth("soma"))?.auth).toMatchObject({
    apiKey: "issued-private-token",
    baseUrl: s.url,
  });
  expect(await s.signIn.poll(start.id)).toEqual({ configured: true });
  expect(s.tokenRequests()).toBe(2);
});

test("expiry and cancellation prevent completion without changing saved credentials", async () => {
  const s = setup();
  await s.store.setApiKey("soma", { value: "old-token" }, s.url);
  const start = await s.signIn.start(s.url);
  s.advance(600000);
  await expect(s.signIn.poll(start.id)).rejects.toThrow("expired");
  expect(s.tokenRequests()).toBe(0);
  const next = await s.signIn.start(s.url);
  s.signIn.cancel(next.id);
  await expect(s.signIn.poll(next.id)).rejects.toThrow("no longer active");
  expect((await s.store.read("soma"))?.key).toBe("old-token");
});

test("a pending grant belongs only to its owner's sign-in service", async () => {
  const s = setup();
  const otherStore = credentials();
  const other = new SomaSignIn(otherStore);
  const start = await s.signIn.start(s.url);
  await expect(other.poll(start.id)).rejects.toThrow("no longer active");
  other.cancel(start.id);
  s.advance();
  s.approve();
  expect(await s.signIn.poll(start.id)).toEqual({ configured: true });
  expect(await otherStore.read("soma")).toBeUndefined();
});

test("a replaced sign-in invalidates the previous grant and an old cancel cannot cancel the replacement", async () => {
  const s = setup();
  const first = await s.signIn.start(s.url);
  const second = await s.signIn.start(s.url);
  s.signIn.cancel(first.id);
  await expect(s.signIn.poll(first.id)).rejects.toThrow("no longer active");
  s.advance();
  s.approve();
  expect(await s.signIn.poll(second.id)).toEqual({ configured: true });
});

test("concurrent polls exchange a device grant only once", async () => {
  const s = setup();
  const gate = Promise.withResolvers<void>();
  s.wait(gate.promise);
  s.approve();
  const start = await s.signIn.start(s.url);
  s.advance();
  const first = s.signIn.poll(start.id);
  await s.requested;
  const second = s.signIn.poll(start.id);
  gate.resolve();
  expect(await Promise.all([first, second])).toEqual([
    { configured: true },
    { configured: true },
  ]);
  expect(s.tokenRequests()).toBe(1);
});

test("cancellation while a token exchange is in flight cannot restore disconnected credentials", async () => {
  const s = setup();
  const gate = Promise.withResolvers<void>();
  s.wait(gate.promise);
  s.approve();
  const start = await s.signIn.start(s.url);
  s.advance();
  const result = s.signIn.poll(start.id).catch((error: unknown) => error);
  await s.requested;
  s.signIn.cancel();
  await s.store.delete("soma");
  gate.resolve();
  expect(await result).toBeInstanceOf(Error);
  expect(await s.store.read("soma")).toBeUndefined();
});

test("a queued login commit rechecks cancellation before writing credentials", async () => {
  const s = setup();
  const gate = Promise.withResolvers<void>();
  const blocked = s.store.modify("soma", async () => {
    await gate.promise;
    return undefined;
  });
  s.approve();
  const start = await s.signIn.start(s.url);
  s.advance();
  const result = s.signIn.poll(start.id).catch((error: unknown) => error);
  await s.committing;
  s.signIn.cancel(start.id);
  gate.resolve();
  await blocked;
  expect(await result).toBeInstanceOf(Error);
  expect(await s.store.read("soma")).toBeUndefined();
});

test("OAuth errors do not echo private server data and terminal errors require a new grant", async () => {
  const s = setup();
  const start = await s.signIn.start(s.url);
  s.mode("error");
  s.advance();
  const error = await s.signIn.poll(start.id).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain("private-token-error");
  await expect(s.signIn.poll(start.id)).rejects.toThrow("no longer active");
  expect(await s.store.read("soma")).toBeUndefined();
});

test("rejects unsafe server and approval URLs", async () => {
  const s = setup();
  await expect(
    s.signIn.start("https://user:password@soma.test"),
  ).rejects.toThrow("valid http(s)");
  s.mode("unsafe-url");
  await expect(s.signIn.start(s.url)).rejects.toThrow("invalid approval URL");
});
