import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const DESKTOP_PREFIX = "/api/desktop/";
export const DESKTOP_VERIFY_PATH = "/api/desktop/verify";

const GRANT_LIFETIME_MS = 5 * 60_000;
const POLL_INTERVAL_S = 3;
const MAX_GRANTS = 100;
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";
const USER_CODE_LENGTH = 8;
const USER_CODE = /^[A-Z0-9]{8}$/;

type Grant = {
  userCode: string;
  expiresAt: number;
  status: "pending" | "approved" | "denied";
  userId?: string;
  consent?: { sessionId: string; token: string };
};

type Session = {
  session: { id: string };
  user: { id: string; email: string; name: string };
};

export type DesktopLoginDeps = {
  trustedOrigins: () => ReadonlyArray<string>;
  getSession: (headers: Headers) => Promise<Session | null>;
  checkAccess: (userId: string) => Promise<boolean>;
  createSession: (userId: string) => Promise<{ token: string }>;
  now?: () => number;
};

const noStore = { "Cache-Control": "no-store" };

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: noStore });

const escapeHTML = (text: string) =>
  text.replaceAll(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHTML(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;line-height:1.5}code{font-size:2rem;letter-spacing:.2em;display:block;margin:1rem 0}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style></head><body><h1>${escapeHTML(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: {
        ...noStore,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "X-Frame-Options": "DENY",
        // no-referrer makes browsers send Origin: null on the approval form POST.
        "Referrer-Policy": "same-origin",
      },
    },
  );
}

function newUserCode() {
  let code = "";
  for (let i = 0; i < USER_CODE_LENGTH; i++) {
    code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  }
  return code;
}

function sameToken(expected: string, given: string) {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/**
 * Device login for the Cortex desktop app: the desktop starts a grant, the
 * signed-in browser approves its user code, and the desktop then receives a
 * fresh session of its own.
 */
export function desktopLogin(deps: DesktopLoginDeps) {
  const now = deps.now ?? Date.now;
  const grants = new Map<string, Grant>();

  const sweep = () => {
    for (const [deviceCode, grant] of grants) {
      if (grant.expiresAt <= now()) {
        grants.delete(deviceCode);
      }
    }
  };

  const byUserCode = (userCode: string) => {
    sweep();
    for (const grant of grants.values()) {
      if (grant.userCode === userCode) {
        return grant;
      }
    }
    return undefined;
  };

  const start = () => {
    sweep();
    if (grants.size >= MAX_GRANTS) {
      return json({ error: "Too many pending sign-ins" }, 429);
    }
    let userCode = newUserCode();
    while (byUserCode(userCode)) {
      userCode = newUserCode();
    }
    const deviceCode = randomBytes(32).toString("base64url");
    grants.set(deviceCode, {
      userCode,
      expiresAt: now() + GRANT_LIFETIME_MS,
      status: "pending",
    });
    return json({
      deviceCode,
      userCode,
      expiresIn: GRANT_LIFETIME_MS / 1000,
      interval: POLL_INTERVAL_S,
    });
  };

  const token = async (request: Request) => {
    const body: unknown = await request.json().catch(() => undefined);
    const deviceCode =
      body && typeof body === "object" && "deviceCode" in body
        ? body.deviceCode
        : undefined;
    if (typeof deviceCode !== "string" || deviceCode.length > 128) {
      return json({ error: "deviceCode is required" }, 400);
    }
    const grant = grants.get(deviceCode);
    if (!grant || grant.expiresAt <= now()) {
      grants.delete(deviceCode);
      return json({ error: "expired" }, 410);
    }
    if (grant.status === "pending") {
      return json({}, 202);
    }
    grants.delete(deviceCode);
    if (
      grant.status === "denied" ||
      !grant.userId ||
      !(await deps.checkAccess(grant.userId))
    ) {
      return json({ error: "denied" }, 403);
    }
    const session = await deps.createSession(grant.userId);
    return json({ token: session.token });
  };

  const signedInSession = async (request: Request) => {
    const session = await deps.getSession(request.headers);
    return session && (await deps.checkAccess(session.user.id))
      ? session
      : null;
  };

  const verifyPage = async (request: Request) => {
    const url = new URL(request.url);
    const session = await signedInSession(request);
    if (!session) {
      const next = `${DESKTOP_VERIFY_PATH}?code=${encodeURIComponent(url.searchParams.get("code") ?? "")}`;
      return new Response(null, {
        status: 302,
        headers: {
          ...noStore,
          Location: `/connect?next=${encodeURIComponent(next)}`,
        },
      });
    }
    const userCode = (url.searchParams.get("code") ?? "").toUpperCase();
    const grant = USER_CODE.test(userCode) ? byUserCode(userCode) : undefined;
    if (!grant || grant.status !== "pending") {
      return page(
        "Code expired",
        "<p>This sign-in code is invalid, expired, or already used. Start the sign-in again in Cortex.</p>",
        410,
      );
    }
    grant.consent = {
      sessionId: session.session.id,
      token: randomBytes(32).toString("base64url"),
    };
    return page(
      "Sign in to Cortex?",
      `<p>Cortex is asking to sign in as <strong>${escapeHTML(session.user.email)}</strong>. Approve only if Cortex shows this code and you just started the sign-in:</p><code>${userCode}</code><form method="post" action="${DESKTOP_VERIFY_PATH}"><input type="hidden" name="code" value="${userCode}"><input type="hidden" name="csrf" value="${grant.consent.token}"><button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form>`,
    );
  };

  const sameOrigin = (request: Request) => {
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    return (
      !!origin &&
      deps.trustedOrigins().includes(origin) &&
      (site === null || site === "same-origin")
    );
  };

  const decide = async (request: Request) => {
    if (!sameOrigin(request)) {
      return page("Request refused", "<p>Cross-site request refused.</p>", 403);
    }
    const session = await signedInSession(request);
    if (!session) {
      return page("Sign in required", "<p>Sign in and try again.</p>", 401);
    }
    const form = await request.formData().catch(() => undefined);
    const field = (name: string) => {
      const value = form?.get(name);
      return typeof value === "string" ? value : "";
    };
    const grant = byUserCode(field("code"));
    if (
      !grant ||
      grant.status !== "pending" ||
      !grant.consent ||
      grant.consent.sessionId !== session.session.id ||
      !sameToken(grant.consent.token, field("csrf"))
    ) {
      return page(
        "Code expired",
        "<p>This sign-in request is invalid or expired. Start the sign-in again in Cortex.</p>",
        410,
      );
    }
    delete grant.consent;
    if (field("decision") === "approve") {
      grant.status = "approved";
      grant.userId = session.user.id;
      return page(
        "Cortex signed in",
        "<p>You can close this tab and return to Cortex.</p>",
      );
    }
    grant.status = "denied";
    return page("Sign-in denied", "<p>Cortex was not signed in.</p>");
  };

  return async (request: Request, path: string): Promise<Response> => {
    if (path === "/api/desktop/start" && request.method === "POST") {
      return start();
    }
    if (path === "/api/desktop/token" && request.method === "POST") {
      return token(request);
    }
    if (path === DESKTOP_VERIFY_PATH && request.method === "GET") {
      return verifyPage(request);
    }
    if (path === DESKTOP_VERIFY_PATH && request.method === "POST") {
      return decide(request);
    }
    return new Response("Not found", { status: 404 });
  };
}
