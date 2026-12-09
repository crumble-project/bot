import { expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { Window } from "happy-dom";
import { act } from "react";
import { SidebarProvider } from "@/components/ui/sidebar";
import { agentFixture } from "@/test/agent-fixture";
import { settle, waitFor, waitForIdle } from "@/test/wait-for";
import type { Bot } from "./api";
import { z } from "zod";

const requestBody = z.record(z.string(), z.json());

async function render(bot: Bot) {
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
    MutationObserver: window.MutationObserver,
    ResizeObserver: window.ResizeObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    matchMedia: window.matchMedia.bind(window),
    navigator: window.navigator,
    devicePixelRatio: 1,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const requests: Array<z.infer<typeof requestBody>> = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          requests.push(requestBody.parse(JSON.parse(String(init.body))));
          return Response.json({ error: "Profile conflict" }, { status: 409 });
        }
        if (input === "/v1/reasoning/preview") {
          return Response.json({
            options: [{ value: "off", label: "Off" }],
            effectiveLevel: "off",
          });
        }
        if (input === "/v1/capabilities") {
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
  const router = createRouter({ routeTree: createRootRoute() });
  const { createRoot } = await import("react-dom/client");
  const { BotForm } = await import("./bot-form");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const rerender = async (value: Bot) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <RouterContextProvider router={router}>
            <SidebarProvider>
              <BotForm bot={value} />
            </SidebarProvider>
          </RouterContextProvider>
        </QueryClientProvider>,
      ),
    );
    await waitForIdle(client);
    await settle();
  };
  await rerender(bot);
  const saveButton = () =>
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save",
    )!;
  await waitFor(() => !saveButton().disabled);
  return {
    container,
    requests,
    rerender,
    editMemory: async (value: string) => {
      const input =
        container.querySelector<HTMLTextAreaElement>("#bot-form-memory")!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    save: async () => {
      const count = requests.length;
      await act(async () =>
        container.querySelector<HTMLFormElement>("form")!.requestSubmit(),
      );
      await waitFor(() => requests.length > count);
      await waitFor(
        () => container.textContent?.includes("unsaved changes") === true,
      );
      await settle();
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      client.clear();
      fetch.mockRestore();
      await window.happyDOM.abort();
      for (const key of Object.keys(values)) {
        const descriptor = globals[key];
        if (descriptor) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

test("saving after a background refresh uses the original revision and only changed fields", async () => {
  const bot = agentFixture({
    id: "bot",
    name: "Bot",
    profileRevision: "original",
    memory: "Original memory",
  });
  const view = await render(bot);
  try {
    await view.editMemory("My draft");
    await view.rerender({
      ...bot,
      profileRevision: "newer",
      instructions: "Concurrent instructions",
      memory: "Concurrent memory",
    });
    await view.save();
    expect(view.requests).toEqual([
      { memory: "My draft", expectedProfileRevision: "original" },
    ]);
  } finally {
    await view.cleanup();
  }
});

test("a conflict retains the draft and explains reconciliation without retrying with a refreshed token", async () => {
  const bot = agentFixture({
    id: "bot",
    name: "Bot",
    profileRevision: "original",
  });
  const view = await render(bot);
  try {
    await view.editMemory("Keep my unsaved memory");
    await view.save();
    await view.rerender({ ...bot, profileRevision: "newer" });
    expect(
      view.container.querySelector<HTMLTextAreaElement>("#bot-form-memory")!
        .value,
    ).toBe("Keep my unsaved memory");
    expect(view.container.textContent).toContain("Copy them before reloading");
    expect(view.container.textContent).toContain(
      "review the latest profile and reapply",
    );
    expect(view.requests).toEqual([
      { memory: "Keep my unsaved memory", expectedProfileRevision: "original" },
    ]);
    await view.save();
    expect(view.requests).toEqual([
      { memory: "Keep my unsaved memory", expectedProfileRevision: "original" },
      { memory: "Keep my unsaved memory", expectedProfileRevision: "original" },
    ]);
  } finally {
    await view.cleanup();
  }
});

test("saving a legacy profile omits the unavailable revision", async () => {
  const view = await render(agentFixture({ id: "bot", name: "Bot" }));
  try {
    await view.editMemory("Legacy draft");
    await view.save();
    expect(view.requests).toEqual([{ memory: "Legacy draft" }]);
  } finally {
    await view.cleanup();
  }
});
