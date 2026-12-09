import { expect, spyOn, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";
import { z } from "zod";
import { SidebarProvider } from "@/components/ui/sidebar";
import { queryClient } from "@/lib/api";
import { agentFixture } from "@/test/agent-fixture";
import { settle, waitFor } from "@/test/wait-for";
import { botsQuery } from "@/features/bots/api";

const requestBody = z
  .object({
    avatar: z.object({ color: z.string() }).passthrough(),
    expectedProfileRevision: z.string(),
  })
  .strict();

test("avatar conflicts preserve the draft and its original revision after a background refresh", async () => {
  const window = new Window({ url: "http://localhost" });
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  const values = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
    devicePixelRatio: 1,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const originalRevision = "a".repeat(64);
  const bot = agentFixture({
    id: "bot",
    name: "Bot",
    profileRevision: originalRevision,
  });
  const requests: Array<z.infer<typeof requestBody>> = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          requests.push(requestBody.parse(JSON.parse(String(init.body))));
          return Response.json({ error: "Profile conflict" }, { status: 409 });
        }
        return Response.json([bot]);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const { createRoot } = await import("react-dom/client");
  const { AvatarsPage } = await import("./avatars");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <SidebarProvider>
            <AvatarsPage />
          </SidebarProvider>
        </QueryClientProvider>,
      ),
    );
    await waitFor(
      () => container.querySelector('select option[value="bot"]') !== null,
    );
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "bot";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const color =
      container.querySelector<HTMLInputElement>('input[id$="-body"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(color, "#123456");
      color.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      queryClient.setQueryData(botsQuery.queryKey, [
        {
          ...bot,
          profileRevision: "b".repeat(64),
          avatar: { ...bot.avatar, color: "#ffffff" },
        },
      ]);
    });
    await settle();
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save avatar to bot",
    )!;
    await act(async () => save.click());
    await waitFor(
      () =>
        container
          .querySelector('[role="alert"]')
          ?.textContent?.includes("unsaved avatar") === true,
    );
    expect(color.value).toBe("#123456");
    expect(container.textContent).toContain(
      "Copy its definition before selecting the bot again",
    );
    expect(
      requests.map((request) => ({
        color: request.avatar.color,
        revision: request.expectedProfileRevision,
      })),
    ).toEqual([{ color: "#123456", revision: originalRevision }]);
    await settle();
    expect(requests.length).toBe(1);
    await act(async () => save.click());
    await waitFor(() => requests.length === 2);
    expect(requests[1]).toEqual(requests[0]);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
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
  }
});
