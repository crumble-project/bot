import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { requestPath } from "@/test/request-path";
import { waitFor } from "@/test/wait-for";

const window = new Window({ url: "http://localhost/connect" });
const globals = Object.getOwnPropertyDescriptors(globalThis);
let conditionalPasskeys = false;
const values = {
  window,
  PublicKeyCredential: {
    isConditionalMediationAvailable: async () => conditionalPasskeys,
  },
  document: window.document,
  location: window.location,
  navigator: window.navigator,
  localStorage: window.localStorage,
  matchMedia: window.matchMedia.bind(window),
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  Node: window.Node,
  MutationObserver: window.MutationObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  Event: window.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
};
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
let root: Root;
let container: HTMLElement;
type ConfigFixture = { authentik?: boolean; migration: boolean };
let config: ConfigFixture;
type AccountFixture = { providerId: string };
let linkedAccounts: Array<AccountFixture>;
let accountsFail = false;
let requests: Array<{ path: string; body: unknown }>;
let fetch: ReturnType<typeof stubFetch>;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
const stubFetch = () =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        requests.push({
          path,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (path === "/api/auth/crumble-config") {
          return Response.json(config);
        }
        if (path.endsWith("/get-session")) {
          return Response.json({
            session: { id: "s", userId: "u" },
            user: { id: "u", name: "Owner", email: "owner@example.com" },
          });
        }
        if (path.endsWith("/list-accounts")) {
          return accountsFail
            ? Response.json(
                { message: "Unable to check linked accounts." },
                { status: 500 },
              )
            : Response.json(linkedAccounts);
        }
        if (path.endsWith("/link-social")) {
          return Response.json(
            { error: "denied", message: "Link refused" },
            { status: 400 },
          );
        }
        if (path.endsWith("/sign-in/social")) {
          return Response.json(
            { error: "denied", message: "Sign-in refused" },
            { status: 400 },
          );
        }
        if (path.endsWith("/passkey/generate-authenticate-options")) {
          return Response.json({ challenge: "Y2hhbGxlbmdl" });
        }
        if (path.endsWith("/passkey/verify-authentication")) {
          return Response.json({
            session: { id: "s", userId: "u" },
            user: { id: "u" },
          });
        }
        if (path.endsWith("/sign-in/email")) {
          return Response.json(
            { error: "denied", message: "Credentials refused" },
            { status: 401 },
          );
        }
        return Response.json(null);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

beforeAll(() => {
  Object.defineProperty(window, "isSecureContext", { value: true });
  fetch = stubFetch();
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
});
beforeEach(async () => {
  config = { authentik: true, migration: false };
  requests = [];
  linkedAccounts = [];
  accountsFail = false;
  conditionalPasskeys = false;
  window.location.href = "http://localhost/connect";
  const { createRoot } = await import("react-dom/client");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
});
afterAll(() => {
  fetch.mockRestore();
  for (const key of Object.keys(values)) {
    if (globals[key]) {
      Object.defineProperty(globalThis, key, globals[key]);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
  window.close();
});

async function renderConnect() {
  const { Connect } = await import("./connect");
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Connect />
      </QueryClientProvider>,
    ),
  );
}

test("normal sign-in offers only Authentik and rejects external return URLs", async () => {
  window.location.search = "?next=https://evil.example";
  await renderConnect();
  await waitFor(
    () => Boolean(button("Sign in with Authentik")),
    "Authentik sign-in",
  );
  expect(container.querySelector("input")).toBeNull();
  expect(button("Link an existing account")).toBeUndefined();
  expect(button("Sign in with a passkey")).toBeUndefined();
  await act(async () => button("Sign in with Authentik")?.click());
  await waitFor(
    () => container.textContent?.includes("Sign-in refused") === true,
    "sign-in error",
  );
  expect(
    requests.find(({ path }) => path.endsWith("/sign-in/social"))?.body,
  ).toEqual({
    provider: "authentik",
    callbackURL: "/",
    errorCallbackURL: "/connect?error=authentik",
  });
});

test("Authentik preserves a local return path", async () => {
  window.location.search = "?next=%2Fbots%2Fjuniper";
  await renderConnect();
  await waitFor(
    () => Boolean(button("Sign in with Authentik")),
    "Authentik sign-in",
  );
  await act(async () => button("Sign in with Authentik")?.click());
  await waitFor(
    () => requests.some(({ path }) => path.endsWith("/sign-in/social")),
    "OAuth request",
  );
  expect(
    requests.find(({ path }) => path.endsWith("/sign-in/social"))?.body,
  ).toMatchObject({ callbackURL: "/bots/juniper" });
});

test("migration offers existing credentials and passkey sign-in but never signup", async () => {
  config = { authentik: true, migration: true };
  await renderConnect();
  await waitFor(
    () => Boolean(button("Link an existing account")),
    "explicit migration",
  );
  await act(async () => button("Link an existing account")?.click());
  expect(container.querySelectorAll("input").length).toBe(2);
  expect(button("Sign in")).toBeDefined();
  expect(button("Create an account")).toBeUndefined();
  expect(button("Sign in with a passkey")).toBeDefined();
  expect(button("Create account with a passkey")).toBeUndefined();
  expect(requests.some(({ path }) => path.endsWith("/link-social"))).toBe(
    false,
  );
});

test.each([false, true])(
  "migration passkey sign-in redirects to linking settings (autofill=%s)",
  async (autofill) => {
    config = { authentik: true, migration: true };
    conditionalPasskeys = autofill;
    window.location.search = "?next=%2Fbots%2Fjuniper";
    const browser = await import("@simplewebauthn/browser");
    const authenticate = spyOn(
      browser,
      "startAuthentication",
    ).mockResolvedValue({
      id: "credential",
      rawId: "Y3JlZGVudGlhbA",
      type: "public-key",
      response: {
        clientDataJSON: "Y2xpZW50",
        authenticatorData: "YXV0aA",
        signature: "c2ln",
      },
      clientExtensionResults: {},
    });
    const assign = spyOn(window.location, "assign").mockImplementation(
      () => {},
    );
    try {
      await renderConnect();
      await waitFor(
        () => Boolean(button("Link an existing account")),
        "explicit migration",
      );
      await act(async () => button("Link an existing account")?.click());
      if (!autofill) {
        await act(async () => button("Sign in with a passkey")?.click());
      }
      await waitFor(() => assign.mock.calls.length > 0, "migration redirect");
      expect(assign).toHaveBeenCalledWith("/settings/general");
      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          useBrowserAutofill: autofill ? true : undefined,
        }),
      );
      expect(
        requests.some(({ path }) =>
          path.endsWith("/passkey/verify-authentication"),
        ),
      ).toBe(true);
      expect(
        requests.some(({ path }) =>
          path.endsWith("/passkey/verify-registration"),
        ),
      ).toBe(false);
    } finally {
      authenticate.mockRestore();
      assign.mockRestore();
    }
  },
);

test("only explicit local mode exposes account creation", async () => {
  config = { authentik: false, migration: false };
  await renderConnect();
  await waitFor(() => Boolean(button("Create an account")), "local sign-in");
  expect(button("Sign in with Authentik")).toBeUndefined();
  await act(async () => button("Create an account")?.click());
  expect(container.querySelector("#name")).not.toBeNull();
});

test("settings keeps preferences and logout, hides passkeys, and links only during migration", async () => {
  const { GeneralSettings } = await import("@/features/settings/settings");
  const { SidebarProvider } = await import("@/components/ui/sidebar");
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SidebarProvider>
          <GeneralSettings />
        </SidebarProvider>
      </QueryClientProvider>,
    ),
  );
  await waitFor(
    () => container.textContent?.includes("Owner") === true,
    "account session",
  );
  expect(button("Sign out")).toBeDefined();
  expect(container.textContent).toContain("Appearance");
  expect(container.textContent).toContain("Notifications");
  expect(container.textContent).not.toContain("Passkeys");
  expect(button("Link Authentik")).toBeUndefined();
  expect(requests.some(({ path }) => path.endsWith("/list-accounts"))).toBe(
    false,
  );
  await act(async () => {
    client.setQueryData(["identity-config"], {
      authentik: true,
      migration: true,
    });
  });
  await waitFor(
    () => button("Link Authentik")?.disabled === false,
    "authenticated linking",
  );
  await act(async () => button("Link Authentik")?.click());
  await waitFor(
    () => container.textContent?.includes("Link refused") === true,
    "link error",
  );
  expect(
    requests.find(({ path }) => path.endsWith("/link-social"))?.body,
  ).toEqual({
    provider: "authentik",
    callbackURL: "/settings/general",
  });
  accountsFail = true;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["identity-accounts"] });
  });
  await waitFor(
    () => button("Link Authentik")?.disabled === true,
    "safe account-check error",
  );
  expect(container.textContent).toContain("Unable to check linked accounts.");
  accountsFail = false;
  linkedAccounts = [{ providerId: "credential" }, { providerId: "authentik" }];
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["identity-accounts"] });
  });
  await waitFor(
    () => container.textContent?.includes("Authentik linked") === true,
    "linked confirmation",
  );
  expect(button("Link Authentik")).toBeUndefined();
  expect(container.textContent).not.toContain("Link refused");
});

test("invalid config fails closed rather than exposing local auth", async () => {
  config = { migration: false };
  await renderConnect();
  await waitFor(
    () =>
      container.textContent?.includes("Unable to load sign-in options.") ===
      true,
    "config error",
  );
  expect(container.querySelector("input")).toBeNull();
  expect(button("Sign in with Authentik")).toBeUndefined();
  expect(button("Try again")).toBeDefined();
});
