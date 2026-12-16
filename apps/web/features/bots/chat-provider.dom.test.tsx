import { expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { Window } from "happy-dom";
import { act } from "react";
import { z } from "zod";
import { waitForIdle } from "@/test/wait-for";
import type { BotInput } from "./api";

const provider = (id: string, name: string) => ({
  provider: id,
  name,
  configured: true,
  credentialType: "api_key",
  apiKey: { configured: true, passwordManager: null, reference: null },
  baseUrl: null,
  requiresBaseUrl: false,
});

async function renderFields(initial: BotInput | undefined) {
  const window = new Window({ url: "http://localhost" });
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  const values = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    MutationObserver: window.MutationObserver,
    ResizeObserver: window.ResizeObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    matchMedia: window.matchMedia.bind(window),
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const path = z.string().parse(input);
        if (path === "/v1/providers") {
          // Another provider comes first, so only an explicit Soma default picks Soma.
          return Response.json([
            provider("a", "Provider A"),
            provider("soma", "Soma"),
          ]);
        }
        if (path === "/v1/reasoning/preview") {
          return Response.json({
            options: [{ value: "off", label: "Off" }],
            effectiveLevel: "off",
          });
        }
        return Response.json([]);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { createRoot } = await import("react-dom/client");
  const { BotFields, useBotFields } = await import("./bot-fields");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const router = createRouter({ routeTree: createRootRoute() });
  function Harness() {
    const fields = useBotFields(initial);
    return (
      <>
        <BotFields fields={fields} formId="bot" onSubmit={() => {}} />
        <output>{fields.selection.provider}</output>
      </>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <RouterContextProvider router={router}>
          <Harness />
        </RouterContextProvider>
      </QueryClientProvider>,
    ),
  );
  await waitForIdle(client);
  const result = {
    provider: container.querySelector("output")?.textContent,
    alert: container.querySelector('[role="alert"]')?.textContent ?? null,
  };
  await act(async () => root.unmount());
  client.clear();
  fetch.mockRestore();
  await window.happyDOM.abort();
  Object.defineProperties(globalThis, globals);
  return result;
}

test("a new bot starts on Soma once providers load", async () => {
  expect(await renderFields(undefined)).toEqual({
    provider: "soma",
    alert: null,
  });
});

test("a bot on another provider keeps it and is told to choose Soma", async () => {
  const result = await renderFields({
    provider: "a",
    model: "first",
    name: "Old bot",
  });
  expect(result.provider).toBe("a");
  expect(result.alert).toContain("Soma");
});
