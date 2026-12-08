import { z } from "zod";
import type { ProviderCredentialStore } from "../provider-credentials";
import { InvalidInput, Unavailable, isAppError } from "../../shared/errors";
import { normalizeSomaUrl, SOMA_URL_ENV } from "./client";

const deviceResponse = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  expires_in: z.number().int().positive().max(3600),
  interval: z.number().int().positive().max(300),
});
const tokenResponse = z.object({
  access_token: z.string().min(1),
  token_type: z.literal("Bearer"),
});
const oauthError = z.object({ error: z.string() });

export type SomaOAuthStart = {
  id: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  interval: number;
};

type PendingLogin = {
  id: string;
  baseUrl: string;
  deviceCode: string;
  expiresAt: number;
  interval: number;
  nextPollAt: number;
  controller: AbortController;
  configured: boolean;
  polling?: Promise<{ configured: boolean }>;
};

export class SomaSignIn {
  private controller: AbortController | undefined;
  private pending: PendingLogin | undefined;

  constructor(
    private readonly credentials: Pick<ProviderCredentialStore, "commitLogin">,
    private readonly fetch: typeof globalThis.fetch = globalThis.fetch,
    private readonly now: () => number = Date.now,
  ) {}

  cancel(id?: string) {
    if (id !== undefined && this.pending?.id !== id) {
      return;
    }
    this.controller?.abort();
    this.controller = undefined;
    this.pending = undefined;
  }

  async start(rawUrl: string): Promise<SomaOAuthStart> {
    const baseUrl = normalizeSomaUrl(rawUrl);
    if (!baseUrl) {
      throw new InvalidInput({
        message:
          "Enter a valid http(s) Soma server URL without credentials, query, or fragment",
      });
    }
    this.cancel();
    const controller = new AbortController();
    this.controller = controller;
    try {
      const response = await this.request(
        baseUrl,
        "/oauth/device",
        {
          client_id: "crumble",
          label: "Crumble",
        },
        controller.signal,
      );
      if (!response.ok) {
        throw new Unavailable({
          message:
            "Soma could not start sign-in. Check the server URL and OAuth support.",
        });
      }
      const device = deviceResponse.parse(await response.json());
      const verification = new URL(device.verification_uri);
      if (
        verification.origin !== new URL(baseUrl).origin ||
        verification.username ||
        verification.password ||
        verification.hash
      ) {
        throw new Unavailable({
          message: "Soma returned an invalid approval URL",
        });
      }
      verification.searchParams.set("user_code", device.user_code);
      if (this.controller !== controller) {
        throw new InvalidInput({ message: "Soma sign-in was cancelled" });
      }
      const expiresAt = this.now() + device.expires_in * 1000;
      const id = crypto.randomUUID();
      this.pending = {
        id,
        baseUrl,
        deviceCode: device.device_code,
        expiresAt,
        interval: device.interval * 1000,
        nextPollAt: this.now() + device.interval * 1000,
        controller,
        configured: false,
      };
      return {
        id,
        userCode: device.user_code,
        verificationUri: verification.toString(),
        expiresAt,
        interval: device.interval,
      };
    } catch (error) {
      if (this.controller === controller) {
        this.cancel();
      }
      if (isAppError(error)) {
        throw error;
      }
      throw new Unavailable({
        message: "Could not contact Soma to start sign-in",
      });
    }
  }

  async poll(id: string): Promise<{ configured: boolean }> {
    const pending = this.pending;
    if (!pending || pending.id !== id) {
      throw new InvalidInput({
        message: "Soma sign-in is no longer active. Start again.",
      });
    }
    if (pending.configured) {
      return { configured: true };
    }
    if (this.now() >= pending.expiresAt) {
      this.cancel(id);
      throw new InvalidInput({ message: "Soma sign-in expired. Start again." });
    }
    if (pending.polling) {
      return pending.polling;
    }
    if (this.now() < pending.nextPollAt) {
      return { configured: false };
    }
    pending.nextPollAt = this.now() + pending.interval;
    const polling = this.exchange(pending);
    pending.polling = polling;
    try {
      return await polling;
    } finally {
      delete pending.polling;
    }
  }

  private async exchange(
    pending: PendingLogin,
  ): Promise<{ configured: boolean }> {
    try {
      const response = await this.request(
        pending.baseUrl,
        "/oauth/token",
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: "crumble",
          device_code: pending.deviceCode,
        },
        pending.controller.signal,
      );
      const body: unknown = await response.json();
      if (!response.ok) {
        const error = oauthError.safeParse(body);
        if (error.success && error.data.error === "authorization_pending") {
          return { configured: false };
        }
        if (error.success && error.data.error === "slow_down") {
          pending.interval += 5000;
          pending.nextPollAt = this.now() + pending.interval;
          return { configured: false };
        }
        this.cancel(pending.id);
        throw new InvalidInput({
          message:
            "Soma did not approve sign-in, or the code expired. Start again.",
        });
      }
      const token = tokenResponse.parse(body);
      const committed = await this.credentials.commitLogin(
        "soma",
        {
          type: "api_key",
          key: token.access_token,
          env: { [SOMA_URL_ENV]: pending.baseUrl },
        },
        () => this.pending === pending && this.now() < pending.expiresAt,
        () => {
          pending.configured = true;
        },
      );
      if (!committed) {
        throw new InvalidInput({
          message: "Soma sign-in was cancelled or expired. Start again.",
        });
      }
      return { configured: true };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      this.cancel(pending.id);
      throw new Unavailable({
        message: "Could not complete Soma sign-in. Start again.",
      });
    }
  }

  private request(
    baseUrl: string,
    path: string,
    body: Record<string, string>,
    signal: AbortSignal,
  ) {
    return this.fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
  }
}
