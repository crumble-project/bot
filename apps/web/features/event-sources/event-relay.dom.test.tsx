import { expect, spyOn, test } from "bun:test";
import { act } from "react";
import { Window } from "happy-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { queryClient } from "@/lib/api";
import { requestPath } from "@/test/request-path";
import { waitFor, waitForIdle } from "@/test/wait-for";
import type { EventSource } from "./api";

const source: EventSource = {
  id: "source",
  name: "GitHub",
  createdAt: "2026-01-01",
  usedBy: 1,
  signatureScheme: "github",
  rejectedCount: 7,
  signingSecret: { configured: true, passwordManager: null, reference: null },
};

async function render(
  check: (
    sent: Array<{ method: string; body: unknown }>,
    fail: (value: boolean) => void,
  ) => Promise<void>,
) {
  const window = new Window({ url: "http://localhost" });
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  const values = {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    ResizeObserver: window.ResizeObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    matchMedia: window.matchMedia.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  let failing = false;
  const sent: Array<{ method: string; body: unknown }> = [];
  let saved = source;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        const method = init?.method ?? "GET";
        if (method !== "GET") {
          const body = await new Response(init?.body).json();
          sent.push({ method, body });
          if (failing) {
            return Response.json({ error: "Save failed" }, { status: 400 });
          }
          saved = {
            ...saved,
            ...body,
            signingSecret: {
              configured: true,
              passwordManager: "1password",
              reference: "op://Vault/Hook/secret",
            },
          };
          return Response.json(
            method === "POST"
              ? {
                  ...saved,
                  address: "https://relay.example.test/new-fixture-address",
                }
              : saved,
            { status: method === "POST" ? 201 : 200 },
          );
        }
        if (path === "/v1/event-relay") {
          return Response.json({
            url: null,
            tokenConfigured: false,
            status: "disconnected",
            error: null,
          });
        }
        if (path === "/v1/event-sources") {
          return Response.json({ sources: [saved] });
        }
        if (path === "/v1/password-managers") {
          return Response.json({
            passwordManagers: [
              {
                id: "1password",
                name: "1Password",
                connected: true,
                connectedAt: "2026-01-01",
                usedBy: [],
              },
            ],
          });
        }
        if (path === "/v1/plugin-settings") {
          return Response.json({ plugins: [] });
        }
        return new Response("Unexpected request", { status: 500 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const { createRoot } = await import("react-dom/client");
  const { SidebarProvider } = await import("@/components/ui/sidebar");
  const { EventRelayPage } = await import("./event-relay");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const route = createRootRoute();
  const router = createRouter({ routeTree: route });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <RouterContextProvider router={router}>
            <SidebarProvider>
              <EventRelayPage />
            </SidebarProvider>
          </RouterContextProvider>
        </QueryClientProvider>,
      ),
    );
    await waitFor(
      () => document.body.textContent?.includes("7 rejected") === true,
    );
    await check(sent, (value) => {
      failing = value;
    });
    await waitForIdle(queryClient);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    fetch.mockRestore();
    window.close();
    for (const key of Object.keys(values)) {
      const original = globals[key];
      if (original) {
        Object.defineProperty(globalThis, key, original);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  }
}

const button = (text: string) =>
  [
    ...(
      document.querySelector('[role="dialog"]') ?? document
    ).querySelectorAll<HTMLButtonElement>("button"),
  ].find((item) => item.textContent === text || item.title === text)!;
const click = async (item: HTMLElement) => {
  await act(async () => item.click());
};
const fill = async (id: string, value: string) => {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(`#${id}`)!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

test("editing keeps the stored secret, failed saves retain drafts, and connected references can replace it", async () => {
  await render(async (sent, fail) => {
    await click(button("Edit"));
    await waitFor(
      () => document.getElementById("event-source-secret") !== null,
    );
    const secret = document.querySelector<HTMLInputElement>(
      "#event-source-secret",
    )!;
    expect(secret.type).toBe("password");
    expect(secret.value).toBe("");
    expect(secret.placeholder).toBe("Keep the saved value");
    await fill("event-source-name", "Renamed");
    fail(true);
    await click(button("Save"));
    await waitFor(() => sent.length === 1);
    await waitForIdle(queryClient);
    expect(
      document.querySelector<HTMLInputElement>("#event-source-name")!.value,
    ).toBe("Renamed");
    expect(sent[0]).toEqual({
      method: "PUT",
      body: { name: "Renamed", signatureScheme: "github" },
    });
    const manager = [
      ...document.querySelectorAll<HTMLElement>('[role="tab"]'),
    ].find((item) => item.textContent === "1Password")!;
    await click(manager);
    await fill("event-source-secret", "op://Vault/Hook/secret");
    fail(false);
    await click(button("Save"));
    await waitFor(() => sent.length === 2);
    await waitFor(() => document.getElementById("event-source-name") === null);
    expect(sent[1]).toEqual({
      method: "PUT",
      body: {
        name: "Renamed",
        signatureScheme: "github",
        signingSecret: {
          reference: {
            passwordManager: "1password",
            reference: "op://Vault/Hook/secret",
          },
        },
      },
    });
    expect(document.body.textContent).toContain("Renamed");
    expect(document.body.textContent).toContain("7 rejected");
  });
});

test("adding an unsigned source stays backwards compatible and shows its address", async () => {
  await render(async (sent) => {
    await click(button("Add source"));
    await waitFor(() => document.getElementById("event-source-name") !== null);
    await fill("event-source-name", "Unsigned");
    await click(button("Add"));
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toEqual({
      method: "POST",
      body: { name: "Unsigned", signatureScheme: null },
    });
    await waitFor(
      () => document.getElementById("event-source-address") !== null,
    );
    expect(
      document.querySelector<HTMLInputElement>("#event-source-address")!.value,
    ).toBe("https://relay.example.test/new-fixture-address");
  });
});

test("adding a signed source requires a secret and submits its selected scheme", async () => {
  await render(async (sent) => {
    await click(button("Add source"));
    await waitFor(
      () => document.getElementById("event-source-scheme") !== null,
    );
    await fill("event-source-name", "Stripe payments");
    await click(document.getElementById("event-source-scheme")!);
    await waitFor(
      () => document.querySelectorAll('[role="option"]').length === 4,
    );
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (item) => item.textContent === "Stripe",
      )!,
    );
    await waitFor(
      () => document.getElementById("event-source-secret") !== null,
    );
    expect(button("Add").disabled).toBe(true);
    await fill("event-source-secret", "whsec_fixture_only");
    expect(button("Add").disabled).toBe(false);
    await click(button("Add"));
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toEqual({
      method: "POST",
      body: {
        name: "Stripe payments",
        signatureScheme: "stripe",
        signingSecret: { value: "whsec_fixture_only" },
      },
    });
    await waitFor(
      () => document.getElementById("event-source-address") !== null,
    );
  });
});
