import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { createAuth } from "./auth";
import { NativeAuth } from "./native-auth";

const origin = "http://localhost:7337";
const callback = "ng.crumbli.ios:/auth/callback";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
let accounts: Awaited<ReturnType<typeof createAuth>>;
let native: NativeAuth;
let browserToken: string;
let userId: string;

beforeAll(async () => {
  accounts = await createAuth(
    mkdtempSync(join(tmpdir(), "native-auth-")),
    origin,
  );
  const signedUp = await accounts.auth.api.signUpEmail({
    body: {
      email: "native@example.com",
      name: "Native user",
      password: "correct horse battery staple",
    },
  });
  browserToken = signedUp.token!;
  userId = signedUp.user.id;
});
beforeEach(() => {
  native = new NativeAuth(accounts, origin);
});
afterEach(() => native.close());
afterAll(() => accounts.close());

const handle = async (path: string, init?: RequestInit) => {
  const response = await native.handle(new Request(`${origin}${path}`, init));
  expect(response.headers.get("cache-control")).toBe("no-store");
  return response;
};
const start = (overrides: Record<string, string> = {}) =>
  handle(
    `/api/auth/native/start?${new URLSearchParams({
      redirect_uri: callback,
      state: "native state",
      code_challenge: challenge,
      ...overrides,
    })}`,
  );
const completePath = async () => {
  const response = await start();
  expect(response.status).toBe(302);
  const connect = new URL(response.headers.get("location")!);
  expect(connect.origin).toBe(origin);
  expect(connect.pathname).toBe("/connect");
  return connect.searchParams.get("next")!;
};
const complete = (path: string) =>
  handle(path, { headers: { authorization: `Bearer ${browserToken}` } });
const grantCode = async () => {
  const response = await complete(await completePath());
  expect(response.status).toBe(302);
  const redirect = new URL(response.headers.get("location")!);
  expect(`${redirect.protocol}${redirect.pathname}`).toBe(callback);
  expect([...redirect.searchParams.keys()].sort()).toEqual(["code", "state"]);
  expect(redirect.searchParams.get("state")).toBe("native state");
  expect(redirect.toString()).not.toContain(browserToken);
  expect(redirect.toString()).not.toContain("native@example.com");
  return redirect.searchParams.get("code")!;
};
const exchange = (code: string, codeVerifier = verifier) =>
  handle("/api/auth/native/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, codeVerifier }),
  });

test("rejects invalid redirects, states and challenges", async () => {
  for (const redirect_uri of [
    "https://evil.example/callback",
    `${callback}?extra=1`,
    "ng.crumbli.ios://auth/callback",
    "NG.crumbli.ios:/auth/callback",
  ]) {
    expect((await start({ redirect_uri })).status).toBe(400);
  }
  for (const state of ["", " ", "x".repeat(129)]) {
    expect((await start({ state })).status).toBe(400);
  }
  for (const code_challenge of ["", "a".repeat(42), "+".repeat(43)]) {
    expect((await start({ code_challenge })).status).toBe(400);
  }
});

test("accepts only the four exact native callbacks", async () => {
  for (const client of ["ios", "mac", "mac.dev", "android"]) {
    expect(
      (await start({ redirect_uri: `ng.crumbli.${client}:/auth/callback` }))
        .status,
    ).toBe(302);
  }
});

test("missing browser session returns to connect without consuming transaction", async () => {
  const path = await completePath();
  const response = await handle(path);
  expect(response.status).toBe(302);
  const connect = new URL(response.headers.get("location")!);
  expect(connect.pathname).toBe("/connect");
  expect(connect.searchParams.get("next")).toBe(path);
  expect((await complete(path)).status).toBe(302);
  expect((await complete(path)).status).toBe(400);
});

test("exchanges PKCE code for a new usable Crumble bearer session once", async () => {
  const code = await grantCode();
  const response = await exchange(code);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(Object.keys(body)).toEqual(["token"]);
  expect(body.token).not.toBe(browserToken);
  const session = await accounts.auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${body.token}` }),
  });
  expect(session?.user.id).toBe(userId);
  expect((await exchange(code)).status).toBe(400);
});

test("PKCE mismatch consumes the code", async () => {
  const code = await grantCode();
  expect((await exchange(code, "w".repeat(43))).status).toBe(400);
  expect((await exchange(code)).status).toBe(400);
});

test("expired transactions and codes cannot be used", async () => {
  const path = await completePath();
  const code = await grantCode();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now + 5 * 60_000 + 1);
  try {
    expect((await complete(path)).status).toBe(400);
    expect((await exchange(code)).status).toBe(400);
  } finally {
    clock.mockRestore();
  }
});

test("codes expire after sixty seconds", async () => {
  const code = await grantCode();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 60_001);
  try {
    expect((await exchange(code)).status).toBe(400);
  } finally {
    clock.mockRestore();
  }
});

test("checks access at completion and again at exchange", async () => {
  const path = await completePath();
  const code = await grantCode();
  const access = spyOn(accounts, "checkAccess").mockResolvedValue(false);
  try {
    expect((await complete(path)).status).toBe(403);
    expect((await exchange(code)).status).toBe(403);
  } finally {
    access.mockRestore();
  }
  expect((await complete(path)).status).toBe(400);
  expect((await exchange(code)).status).toBe(400);
});

test("bounds pending transactions and close clears both stores", async () => {
  const code = await grantCode();
  const path = await completePath();
  for (let index = 1; index < 1000; index++) {
    expect((await start()).status).toBe(302);
  }
  expect((await start()).status).toBe(503);
  native.close();
  expect((await complete(path)).status).toBe(400);
  expect((await exchange(code)).status).toBe(400);
});

test("malformed JSON, invalid exchange fields and unsupported routes fail safely", async () => {
  expect(
    (await handle("/api/auth/native/exchange", { method: "POST", body: "{" }))
      .status,
  ).toBe(400);
  expect((await exchange("unknown", "short")).status).toBe(400);
  expect(
    (await handle("/api/auth/native/complete?transaction=unknown")).status,
  ).toBe(400);
  expect((await handle("/api/auth/native/exchange")).status).toBe(404);
  expect((await handle("/api/auth/native/unknown")).status).toBe(404);
});
