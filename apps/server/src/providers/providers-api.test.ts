import { describe, expect, mock, test } from "bun:test";
import { handleApiError } from "../app/api-errors";
import { pathRegister } from "../app/api-requests";
import { contractApp, routes } from "../contract/api-contract";
import { InvalidInput, Unavailable } from "../shared/errors";
import type { ProviderSignInsAccess } from "./provider-auth";
import { hostModels } from "./providers";
import { registerProviderRoutes } from "./providers-api";

const started = {
  id: "local-sign-in",
  userCode: "ABCD-EFGH",
  verificationUri: "https://soma.example/activate",
  expiresAt: 1_900_000_000_000,
  interval: 5,
};

function setup(overrides: Partial<ProviderSignInsAccess> = {}) {
  const start = mock(async (_baseUrl: string) => ({
    ...started,
    device_code: "private-device-code",
    access_token: "private-token",
  }));
  const poll = mock(async (_id: string) => ({
    configured: true,
    access_token: "private-token",
  }));
  const cancel = mock((_id: string) => {});
  const providerAuth: ProviderSignInsAccess = {
    models: hostModels(undefined, []),
    startSomaOAuth: start,
    pollSomaOAuth: poll,
    cancelSomaOAuth: cancel,
    setApiKey: async () => {},
    signOut: async () => {},
    status: () => {
      throw new Error("Unexpected status request");
    },
    ...overrides,
  };
  const app = contractApp();
  app.onError(handleApiError);
  registerProviderRoutes({ register: pathRegister(app), providerAuth });

  return { app, start, poll, cancel };
}

const startRequest = (baseUrl: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ baseUrl }),
});

const path = "/v1/providers/soma/oauth";

describe("Soma device sign-in routes", () => {
  test("starts with the server URL and returns only public fields", async () => {
    const { app, start } = setup();
    const response = await app.request(
      path,
      startRequest("https://soma.example"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(started);
    expect(start).toHaveBeenCalledWith("https://soma.example");
  });

  test("rejects a non-string server URL before starting sign-in", async () => {
    const { app, start } = setup();
    const response = await app.request(path, startRequest(42));

    expect(response.status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "polls without a body: configured=%s",
    async (configured) => {
      const poll = mock(async (_id: string) => ({
        configured,
        token: "private-token",
      }));
      const { app } = setup({ pollSomaOAuth: poll });
      const response = await app.request(`${path}/${started.id}`, {
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ configured });
      expect(poll).toHaveBeenCalledWith(started.id);
    },
  );

  test("cancels synchronously and returns an empty 204 response", async () => {
    const { app, cancel } = setup();
    const response = await app.request(`${path}/${started.id}`, {
      method: "DELETE",
    });

    expect(cancel).toHaveBeenCalledWith(started.id);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  test.each([
    [new InvalidInput({ message: "Sign-in expired" }), 400],
    [new Unavailable({ message: "Soma could not be reached" }), 503],
  ] as const)("preserves safe service errors: %s", async (error, status) => {
    const fail = () => {
      throw error;
    };
    const { app } = setup({
      startSomaOAuth: fail,
      pollSomaOAuth: fail,
      cancelSomaOAuth: fail,
    });

    for (const [url, init] of [
      [path, startRequest("https://soma.example")],
      [`${path}/${started.id}`, { method: "POST" }],
      [`${path}/${started.id}`, { method: "DELETE" }],
    ] as const) {
      const response = await app.request(url, init);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: error.message });
    }
  });

  test("poll and cancel contracts have no request body", () => {
    expect(routes.pollSomaOAuth.request).not.toHaveProperty("body");
    expect(routes.cancelSomaOAuth.request).not.toHaveProperty("body");
  });
});
