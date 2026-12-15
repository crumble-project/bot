import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server";
import { desktopLogin } from "./desktop-login";

setDefaultTimeout(30_000);

type Running = Awaited<ReturnType<typeof startServer>>;

async function withServer(run: (running: Running) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), "crumble-desktop-"));
  try {
    const running = await startServer({ dataDir, port: 0, identity: "local" });
    try {
      await run(running);
    } finally {
      await running.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

const post = (running: Running, path: string, body: unknown) =>
  fetch(new URL(path, running.server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function browserCookie(running: Running) {
  const response = await post(running, "/api/auth/sign-up/email", {
    name: "Owner",
    email: "owner@example.test",
    password: "correct horse battery staple",
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function startGrant(running: Running) {
  const response = await post(running, "/api/desktop/start", {});
  expect(response.status).toBe(200);
  const grant = (await response.json()) as {
    deviceCode: string;
    userCode: string;
  };
  expect(grant.userCode).toMatch(/^[A-Z0-9]{8}$/);
  expect(grant.deviceCode.length).toBeGreaterThanOrEqual(43);
  return grant;
}

const poll = (running: Running, deviceCode: string) =>
  post(running, "/api/desktop/token", { deviceCode });

async function consentPage(running: Running, cookie: string, userCode: string) {
  const response = await fetch(
    new URL(`/api/desktop/verify?code=${userCode}`, running.server.url),
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("referrer-policy")).toBe("same-origin");
  const html = await response.text();
  expect(html).toContain(`<code>${userCode}</code>`);
  expect(html).toContain("owner@example.test");
  return html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
}

function decide(
  running: Running,
  cookie: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {
    origin: new URL(running.server.url).origin,
  },
) {
  return fetch(new URL("/api/desktop/verify", running.server.url), {
    method: "POST",
    headers: { cookie, ...headers },
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

test.serial(
  "an approved desktop gets its own revocable session, once",
  async () => {
    await withServer(async (running) => {
      const cookie = await browserCookie(running);
      const { deviceCode, userCode } = await startGrant(running);

      expect((await poll(running, deviceCode)).status).toBe(202);
      expect(await (await poll(running, deviceCode)).json()).toEqual({});

      const anonymous = await fetch(
        new URL(`/api/desktop/verify?code=${userCode}`, running.server.url),
        { redirect: "manual" },
      );
      expect(anonymous.status).toBe(302);
      expect(anonymous.headers.get("location")).toBe(
        `/connect?next=${encodeURIComponent(`/api/desktop/verify?code=${userCode}`)}`,
      );

      const csrf = await consentPage(running, cookie, userCode);
      const approve = { code: userCode, csrf, decision: "approve" };

      expect(
        (await decide(running, cookie, approve, {})).status,
        "missing Origin",
      ).toBe(403);
      expect(
        (await decide(running, cookie, approve, { origin: "null" })).status,
        "opaque Origin",
      ).toBe(403);
      expect(
        (
          await decide(running, cookie, approve, {
            origin: new URL(running.server.url).origin,
            "sec-fetch-site": "cross-site",
          })
        ).status,
        "cross-site",
      ).toBe(403);
      expect(
        (await decide(running, cookie, { ...approve, csrf: "x".repeat(43) }))
          .status,
        "wrong CSRF token",
      ).toBe(410);
      expect(
        (
          await decide(running, cookie, {
            ...approve,
            csrf: "é".repeat(csrf.length),
          })
        ).status,
        "multibyte CSRF token of equal character length",
      ).toBe(410);
      expect((await poll(running, deviceCode)).status).toBe(202);

      expect((await decide(running, cookie, approve)).status).toBe(200);

      const granted = await poll(running, deviceCode);
      expect(granted.status).toBe(200);
      const { token } = (await granted.json()) as { token: string };
      expect(cookie).not.toContain(token);
      expect((await poll(running, deviceCode)).status, "single use").toBe(410);
      expect((await decide(running, cookie, approve)).status).toBe(410);

      const desktop = { authorization: `Bearer ${token}` };
      const agents = () =>
        fetch(new URL("/v1/agents", running.server.url), { headers: desktop });
      expect((await agents()).status).toBe(200);

      const signOut = await fetch(
        new URL("/api/auth/sign-out", running.server.url),
        { method: "POST", headers: desktop },
      );
      expect(signOut.status).toBe(200);
      expect((await agents()).status).toBe(401);

      const browser = await fetch(
        new URL("/api/auth/get-session", running.server.url),
        { headers: { cookie } },
      );
      expect(await browser.json(), "browser stays signed in").not.toBeNull();
    });
  },
);

test.serial("a denied desktop gets no session", async () => {
  await withServer(async (running) => {
    const cookie = await browserCookie(running);
    const { deviceCode, userCode } = await startGrant(running);
    const csrf = await consentPage(running, cookie, userCode);

    expect(
      (
        await decide(running, cookie, {
          code: userCode,
          csrf,
          decision: "deny",
        })
      ).status,
    ).toBe(200);
    expect((await poll(running, deviceCode)).status).toBe(403);
    expect((await poll(running, deviceCode)).status).toBe(410);
  });
});

test("grants expire after five minutes and are bounded", async () => {
  let now = 0;
  const handle = desktopLogin({
    trustedOrigins: () => ["https://crumble.test"],
    getSession: async () => null,
    checkAccess: async () => true,
    createSession: async () => ({ token: "t" }),
    now: () => now,
  });
  const request = (path: string, body: unknown) =>
    handle(
      new Request(`https://crumble.test${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
      path,
    );

  const { deviceCode } = (await (
    await request("/api/desktop/start", {})
  ).json()) as { deviceCode: string };
  now = 5 * 60_000 - 1;
  expect((await request("/api/desktop/token", { deviceCode })).status).toBe(
    202,
  );
  now = 5 * 60_000;
  expect((await request("/api/desktop/token", { deviceCode })).status).toBe(
    410,
  );

  for (let i = 0; i < 100; i++) {
    expect((await request("/api/desktop/start", {})).status).toBe(200);
  }
  expect((await request("/api/desktop/start", {})).status).toBe(429);
  now += 5 * 60_000;
  expect((await request("/api/desktop/start", {})).status).toBe(200);
});
