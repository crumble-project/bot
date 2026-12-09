import { expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { Window } from "happy-dom";
import { act } from "react";
import { agentFixture } from "@/test/agent-fixture";
import { settle, waitFor, waitForIdle } from "@/test/wait-for";
import type { Bot } from "./api";
import { z } from "zod";
import { examples } from "open-bot-avatar";
import { defaultAvatarDefinition } from "@crumble/server/contract/avatar";

const requestBody = z.record(z.string(), z.json());

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.startsWith(label),
  )!;

async function render(bot?: Bot) {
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
  const deletions: Array<string> = [];
  const requests: Array<z.infer<typeof requestBody>> = [];
  const folderRequests: Array<{ path: string; method: string; body: unknown }> =
    [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          deletions.push(String(input));
          return new Response(null, { status: 204 });
        }
        if (init?.method === "PUT" || input === "/v1/agents/import") {
          folderRequests.push({
            path: String(input),
            method: init?.method ?? "GET",
            body: JSON.parse(String(init?.body)),
          });
          return init?.method === "PUT"
            ? Response.json({ error: "Profile conflict" }, { status: 409 })
            : Response.json({ id: "imported" });
        }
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
          return Response.json({
            coding: false,
            desktop: false,
            jobKinds: [],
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
  const router = createRouter({ routeTree: createRootRoute() });
  const { createRoot } = await import("react-dom/client");
  const { SidebarProvider } = await import("@/components/ui/sidebar");
  const { BotForm } = await import("./bot-form");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const rerender = async (value?: Bot) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <RouterContextProvider router={router}>
            <SidebarProvider>
              <BotForm {...(value && { bot: value })} />
            </SidebarProvider>
          </RouterContextProvider>
        </QueryClientProvider>,
      ),
    );
    await waitForIdle(client);
    await settle();
  };
  await rerender(bot);
  const choice = (label: string) =>
    [...container.querySelectorAll<HTMLElement>("button")].find(
      (button) => button.textContent === label,
    )!;
  const pickFolder = async () => {
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Profile folder"]',
    )!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [
        {
          name: "profile.json",
          webkitRelativePath: "ROOT/profile.json",
          size: 2,
          text: async () => "{}",
        },
      ],
    });
    await act(async () =>
      input.dispatchEvent(new Event("change", { bubbles: true })),
    );
    await settle();
  };
  const saveButton = () =>
    [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save",
    )!;
  if (bot) {
    await waitFor(() => !saveButton().disabled);
  }
  const openMenu = async () => {
    const trigger = container.querySelector<HTMLElement>(
      '[aria-label="Bot actions"]',
    )!;
    await act(async () => trigger.click());
    await waitFor(() => document.querySelector('[role="menu"]') !== null);
  };
  return {
    container,
    choice,
    pickFolder,
    openMenu,
    menuItem,
    requests,
    folderRequests,
    deletions,
    rerender,
    chooseFolder: async (label: string) => {
      await openMenu();
      await act(async () => menuItem(label).click());
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Profile folder"]',
      )!;
      Object.defineProperty(input, "files", {
        configurable: true,
        value: [
          {
            name: "revision.txt",
            webkitRelativePath: "ROOT/revision.txt",
            size: 9,
            text: async () => "original\n",
          },
          {
            name: "profile.json",
            webkitRelativePath: "ROOT/profile.json",
            size: 2,
            text: async () => "{}",
          },
        ],
      });
      await act(async () =>
        input.dispatchEvent(new Event("change", { bubbles: true })),
      );
      await settle();
    },
    replace: async () => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => item.textContent === "Replace profile",
      )!;
      await act(async () => button.click());
      await waitFor(() => folderRequests.length > 0);
      await waitFor(
        () =>
          document.body.textContent?.includes("Nothing was replaced") === true,
      );
      await settle();
    },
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
    submit: async () => {
      await act(async () =>
        container.querySelector<HTMLFormElement>("form")!.requestSubmit(),
      );
      await settle();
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
    enabled: false,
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

test("a conflict retains the draft without retrying with a refreshed token", async () => {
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

test("folder replacement requires confirmation and retains the revision and form draft on conflict", async () => {
  const view = await render(
    agentFixture({ id: "bot", name: "Bot", profileRevision: "original" }),
  );
  try {
    await view.editMemory("Unrelated draft");
    await view.chooseFolder("Update from folder");
    await waitFor(
      () =>
        document.body.textContent?.includes("Replace Bot's profile?") === true,
    );
    expect(view.folderRequests).toEqual([]);
    await view.replace();
    expect(view.folderRequests).toEqual([
      {
        path: "/v1/agents/bot/folder",
        method: "PUT",
        body: {
          files: [
            { path: "revision.txt", content: "original\n" },
            { path: "profile.json", content: "{}" },
          ],
        },
      },
    ]);
    expect(
      view.container.querySelector<HTMLTextAreaElement>("#bot-form-memory")!
        .value,
    ).toBe("Unrelated draft");
  } finally {
    await view.cleanup();
  }
});

test("updating bot details does not reset a custom avatar", async () => {
  const avatar = {
    ...defaultAvatarDefinition("custom"),
    definition: examples.find((definition) => definition.id === "mug")!,
    color: "#123456",
    eyeColor: "#fedcba",
    material: "glass" as const,
  };
  const view = await render(
    agentFixture({
      id: "bot",
      name: "Bot",
      profileRevision: "original",
      avatar,
    }),
  );
  try {
    await view.editMemory("Updated memory");
    await view.save();
    expect(view.requests).toEqual([
      { memory: "Updated memory", expectedProfileRevision: "original" },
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

test("a new bot starts with a choice and importing never fills the form", async () => {
  const view = await render();
  try {
    expect(view.container.querySelector("form")).toBeNull();
    await act(async () => view.choice("Import from folder").click());
    await view.pickFolder();
    await waitFor(
      () =>
        view.container.textContent?.includes("Imported as a new bot.") === true,
    );
    expect(view.folderRequests).toEqual([
      {
        path: "/v1/agents/import",
        method: "POST",
        body: { files: [{ path: "profile.json", content: "{}" }] },
      },
    ]);
    expect(
      view.container.querySelector('a[href="/bots/imported"]'),
    ).not.toBeNull();
    expect(view.container.querySelector("form")).toBeNull();
  } finally {
    await view.cleanup();
  }
});

test("a failed folder import shows the error and can be retried", async () => {
  const view = await render();
  try {
    await act(async () => view.choice("Import from folder").click());
    const input = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Profile folder"]',
    )!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [{ name: "x", webkitRelativePath: "R/x", size: 99_000_000 }],
    });
    await act(async () =>
      input.dispatchEvent(new Event("change", { bubbles: true })),
    );
    await settle();
    expect(view.folderRequests).toEqual([]);
    await act(async () => view.choice("Import from folder").click());
    await view.pickFolder();
    await waitFor(() => view.folderRequests.length === 1);
  } finally {
    await view.cleanup();
  }
});

test("deleting from the menu asks for confirmation first", async () => {
  const view = await render(agentFixture({ id: "bot", name: "Bot" }));
  try {
    await view.openMenu();
    await act(async () => view.menuItem("Delete").click());
    await waitFor(
      () => document.body.textContent?.includes("Delete Bot?") === true,
    );
    expect(view.deletions).toEqual([]);
  } finally {
    await view.cleanup();
  }
});

test("saving with a model missing on the hidden Setup tab explains and opens it", async () => {
  const view = await render(
    agentFixture({ id: "bot", name: "Bot", model: "" }),
  );
  try {
    await view.submit();
    expect(view.requests).toEqual([]);
    expect(view.container.textContent).toContain(
      "Choose a model on the Setup tab.",
    );
    expect(
      view.container.querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe("Setup");
  } finally {
    await view.cleanup();
  }
});
