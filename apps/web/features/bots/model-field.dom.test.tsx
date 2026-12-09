import { expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { z } from "zod";
import { waitFor, waitForIdle } from "@/test/wait-for";

test("model dropdown preserves a saved model until a catalogue option is chosen", async () => {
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
          return Response.json([
            {
              provider: "a",
              name: "Provider A",
              configured: true,
              credentialType: "api_key",
              apiKey: {
                configured: true,
                passwordManager: null,
                reference: null,
              },
              baseUrl: "https://example.com",
              requiresBaseUrl: false,
            },
          ]);
        }
        if (path.startsWith("/v1/models")) {
          return Response.json(
            [
              { id: "second", name: "Second model" },
              { id: "third", name: "Third model" },
            ].map((model) => ({
              ...model,
              provider: "a",
              contextWindow: 10_000,
              reasoning: false,
              thinkingLevels: [],
              images: false,
            })),
          );
        }
        if (path === "/v1/reasoning/preview") {
          return Response.json({
            options: [{ value: "off", label: "Off" }],
            effectiveLevel: "off",
          });
        }
        if (path === "/v1/capabilities") {
          return Response.json({ coding: false, desktop: false, jobKinds: [] });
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
    const fields = useBotFields({
      provider: "a",
      model: "first",
      name: "My draft",
    });
    const [submitted, setSubmitted] = useState("");
    return (
      <>
        <BotFields
          fields={fields}
          formId="bot"
          onSubmit={(input) => setSubmitted(JSON.stringify(input))}
        />
        <output data-ready={!fields.invalid}>{submitted}</output>
      </>
    );
  }
  const submit = async () => {
    await act(async () =>
      container.querySelector<HTMLFormElement>("form")?.requestSubmit(),
    );
    return z
      .object({
        provider: z.string(),
        model: z.string(),
        name: z.string(),
        tools: z.never().optional(),
      })
      .parse(
        JSON.parse(container.querySelector("output")?.textContent ?? "null"),
      );
  };
  try {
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
    expect(client.getQueryState(["models", "a"])?.status).toBe("success");
    expect(client.getQueryState(["providers"])?.status).toBe("success");
    const trigger = container.querySelector<HTMLButtonElement>(
      'button#model[role="combobox"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.disabled).toBe(false);
    const selectedLabel = () =>
      trigger?.querySelector('[data-slot="select-value"]')?.textContent;
    expect(selectedLabel()).toBe("first");
    expect(container.querySelector("input#model, datalist")).toBeNull();
    expect(container.querySelector("#provider")).toBeNull();
    expect(await submit()).toEqual({
      provider: "a",
      model: "first",
      name: "My draft",
    });
    await act(async () => {
      trigger?.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, button: 0 }),
      );
      trigger?.click();
    });
    await waitFor(
      () => document.querySelectorAll('[role="option"]').length > 0,
    );
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((element) => element.textContent === "Second model");
    expect(option).toBeDefined();
    expect(container.contains(option ?? null)).toBe(false);
    expect(selectedLabel()).toBe("first");
    await act(async () => {
      option?.focus();
      option?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
      );
    });
    await waitFor(() => selectedLabel() === "Second model");
    await waitForIdle(client);
    await waitFor(
      () =>
        container.querySelector("output")?.getAttribute("data-ready") ===
        "true",
    );
    expect(await submit()).toEqual({
      provider: "a",
      model: "second",
      name: "My draft",
    });
    expect(container.querySelector("input#model, datalist")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    fetch.mockRestore();
    await window.happyDOM.abort();
    Object.defineProperties(globalThis, globals);
  }
});
