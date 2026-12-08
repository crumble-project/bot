import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { createAuth } from "./auth";

const callbacks = new Set([
  "ng.crumbli.ios:/auth/callback",
  "ng.crumbli.mac:/auth/callback",
  "ng.crumbli.mac.dev:/auth/callback",
  "ng.crumbli.android:/auth/callback",
]);
const prefix = "/api/auth/native/";
const capacity = 1000;
const exchangeBody = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});
type Transaction = {
  callback: string;
  state: string;
  challenge: string;
  expires: number;
};
type Code = { userId: string; challenge: string; expires: number };
const randomId = () => randomBytes(32).toString("base64url");
const failure = (status: number, error: string) =>
  Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store" } },
  );
const redirect = (location: string) =>
  new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });

export class NativeAuth {
  private readonly transactions = new Map<string, Transaction>();
  private readonly codes = new Map<string, Code>();
  private readonly origin: string;

  constructor(
    private readonly accounts: Awaited<ReturnType<typeof createAuth>>,
    origin: string,
  ) {
    this.origin = new URL(origin).origin;
  }

  close() {
    this.transactions.clear();
    this.codes.clear();
  }

  async handle(request: Request): Promise<Response> {
    const now = Date.now();
    for (const [id, transaction] of this.transactions) {
      if (transaction.expires <= now) {
        this.transactions.delete(id);
      }
    }
    for (const [id, code] of this.codes) {
      if (code.expires <= now) {
        this.codes.delete(id);
      }
    }

    try {
      const url = new URL(request.url);
      if (url.pathname === `${prefix}start` && request.method === "GET") {
        return this.start(url);
      }
      if (url.pathname === `${prefix}complete` && request.method === "GET") {
        return await this.complete(request, url);
      }
      if (url.pathname === `${prefix}exchange` && request.method === "POST") {
        return await this.exchange(request);
      }
      return failure(404, "Not found");
    } catch {
      return failure(500, "Native sign-in failed");
    }
  }

  private connect(transaction: string) {
    const next = `${prefix}complete?transaction=${encodeURIComponent(transaction)}`;
    return redirect(`${this.origin}/connect?next=${encodeURIComponent(next)}`);
  }

  private start(url: URL) {
    const callback = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const challenge = url.searchParams.get("code_challenge") ?? "";
    if (
      !callbacks.has(callback) ||
      !state.trim() ||
      state.length > 128 ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    ) {
      return failure(400, "Invalid sign-in request");
    }
    if (this.transactions.size >= capacity) {
      return failure(503, "Please try signing in again later");
    }
    const id = randomId();
    this.transactions.set(id, {
      callback,
      state,
      challenge,
      expires: Date.now() + 5 * 60_000,
    });
    return this.connect(id);
  }

  private async complete(request: Request, url: URL) {
    const id = url.searchParams.get("transaction") ?? "";
    const transaction = this.transactions.get(id);
    if (!transaction) {
      return failure(400, "Invalid or expired sign-in");
    }
    const session = await this.accounts.auth.api.getSession({
      headers: request.headers,
    });
    if (!session) {
      return this.connect(id);
    }
    if (!(await this.accounts.checkAccess(session.user.id))) {
      this.transactions.delete(id);
      return failure(403, "Sign-in is not permitted");
    }
    if (transaction.expires <= Date.now() || !this.transactions.delete(id)) {
      return failure(400, "Invalid or expired sign-in");
    }
    if (this.codes.size >= capacity) {
      return failure(503, "Please try signing in again later");
    }
    const code = randomId();
    this.codes.set(code, {
      userId: session.user.id,
      challenge: transaction.challenge,
      expires: Date.now() + 60_000,
    });
    const callback = new URL(transaction.callback);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", transaction.state);
    return redirect(callback.toString());
  }

  private async exchange(request: Request) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return failure(400, "Invalid exchange request");
    }
    const parsed = exchangeBody.safeParse(body);
    if (!parsed.success) {
      return failure(400, "Invalid exchange request");
    }
    const { code, codeVerifier } = parsed.data;
    const grant = this.codes.get(code);
    this.codes.delete(code);
    if (
      !grant ||
      grant.expires <= Date.now() ||
      createHash("sha256").update(codeVerifier).digest("base64url") !==
        grant.challenge
    ) {
      return failure(400, "Invalid or expired code");
    }
    if (!(await this.accounts.checkAccess(grant.userId))) {
      return failure(403, "Sign-in is not permitted");
    }
    const context = await this.accounts.auth.$context;
    const session = await context.internalAdapter.createSession(grant.userId);
    if (!session) {
      return failure(403, "Sign-in is not permitted");
    }
    return Response.json(
      { token: session.token },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
}
