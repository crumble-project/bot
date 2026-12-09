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

async function render(bot?: Bot, desktop = false) {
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
  const folderRequests: Array<{ path: string; method: string; body: unknown }> =
    [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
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
            desktop,
            jobKinds: desktop ? ["desktop"] : [],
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
    openTab: async (name: string) => {
      const tab = [
        ...container.querySelectorAll<HTMLElement>('[role="tab"]'),
      ].find((item) => item.textContent === name)!;
      await act(async () => tab.click());
      await settle();
    },
    toggleEnabled: async () => {
      await act(async () =>
        container.querySelector<HTMLElement>("#bot-form-enabled")!.click(),
      );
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
    expect(document.body.textContent).toContain("its own skills");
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
    expect(document.body.textContent).toContain("Download a fresh folder");
  } finally {
    await view.cleanup();
  }
});

test("the profile avatar is a noninteractive preview with no editor modal", async () => {
  const view = await render(agentFixture({ id: "bot", name: "Bot" }));
  try {
    const preview = view.container.querySelector<HTMLElement>(
      '[role="img"][aria-label="Bot avatar"]',
    )!;
    expect(preview).not.toBeNull();
    expect(preview.closest('button, a, [role="button"]')).toBeNull();
    expect(preview.hasAttribute("tabindex")).toBe(false);
    expect(preview.querySelector("button, input, [tabindex]")).toBeNull();
    expect(
      view.container.querySelector('[aria-label="Change avatar"]'),
    ).toBeNull();
    await act(async () => preview.click());
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(preview.querySelector('[role="tablist"]')).toBeNull();
    expect(view.requests).toEqual([]);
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

test("the header menu has four compact rows with no descriptions or headings", async () => {
  const view = await render(agentFixture({ id: "bot", name: "Bot" }));
  try {
    expect(view.container.textContent).not.toContain("512 files");
    await view.openMenu();
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual([
      "Download profile",
      "Update from folder",
      "Duplicate",
      "Delete",
    ]);
    expect(items.every((item) => item.querySelector("svg"))).toBe(true);
    expect(document.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(document.querySelector('[role="menu"]')!.textContent).not.toContain(
      "Import",
    );
    expect(
      [...view.container.querySelectorAll("button")].some(
        (button) => button.textContent === "Cancel",
      ),
    ).toBe(true);
  } finally {
    await view.cleanup();
  }
});

test("a new bot starts with a choice and importing never fills the form", async () => {
  const view = await render();
  try {
    expect(view.container.querySelector("form")).toBeNull();
    expect(view.choice("Start from scratch")).toBeDefined();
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

test("starting from scratch opens the empty form without folder leftovers", async () => {
  const view = await render();
  try {
    await act(async () => view.choice("Start from scratch").click());
    expect(view.container.querySelector("form")).not.toBeNull();
    expect(
      view.container.querySelector('[aria-label="Bot actions"]'),
    ).toBeNull();
    expect(
      view.container.querySelector('input[aria-label="Profile folder"]'),
    ).toBeNull();
    expect(view.container.textContent).toContain("Create bot");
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
    expect(
      view.container.querySelector('[data-slot="field-error"]'),
    ).not.toBeNull();
    expect(view.folderRequests).toEqual([]);
    await act(async () => view.choice("Import from folder").click());
    expect(
      view.container.querySelector('[data-slot="field-error"]'),
    ).toBeNull();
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
    expect(document.body.textContent).toContain("This cannot be undone");
  } finally {
    await view.cleanup();
  }
});

for (const desktop of [false, true]) {
  test(`Setup offers web search and ${desktop ? "shows" : "hides"} desktop configuration for this installation`, async () => {
    const view = await render(
      agentFixture({ id: "bot", name: "Bot" }),
      desktop,
    );
    try {
      await view.openTab("Setup");
      expect(
        view.container.querySelector("#bot-form-web-provider"),
      ).not.toBeNull();
      expect(Boolean(view.container.querySelector("#desktop-provider"))).toBe(
        desktop,
      );
      expect(view.container.querySelector('[id^="tool-"]')).toBeNull();
    } finally {
      await view.cleanup();
    }
  });
}

test("one draft spans the Profile and Setup tabs and saves together", async () => {
  const view = await render(
    agentFixture({
      id: "bot",
      name: "Bot",
      enabled: true,
      profileRevision: "original",
    }),
  );
  try {
    const tabs = [...view.container.querySelectorAll('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Profile", "Setup"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    await view.editMemory("Draft written on Profile");
    await view.openTab("Setup");
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    await view.toggleEnabled();
    await view.openTab("Profile");
    expect(
      view.container.querySelector<HTMLTextAreaElement>("#bot-form-memory")!
        .value,
    ).toBe("Draft written on Profile");
    await view.save();
    expect(view.requests).toEqual([
      {
        memory: "Draft written on Profile",
        enabled: false,
        expectedProfileRevision: "original",
      },
    ]);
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
