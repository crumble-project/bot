import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";
import { queryClient } from "@/lib/api";
import { botsQuery } from "@/features/bots/api";
import { waitFor, waitForIdle } from "@/test/wait-for";
import type { Change } from "./api";
import { requestPath } from "@/test/request-path";
import { agentFixture } from "@/test/agent-fixture";

const change: Change = {
  id: "change-1",
  agentId: "bot-1",
  actor: "bot",
  target: "memory",
  targetId: "bot-1",
  action: "update",
  before: "Old memory",
  after: "New memory",
  source: null,
  revertsId: null,
  createdAt: "2026-11-05T00:00:00.000Z",
};

afterEach(() => queryClient.clear());

test("reverting memory refreshes the bot list with the restored memory", async () => {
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
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }

  let memory = "New memory";
  const bot = () => agentFixture({ id: "bot-1", name: "Moss", memory });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        if (path === "/v1/agents") {
          return Response.json([bot()]);
        }
        if (path === "/v1/changes/change-1/revert" && init?.method === "POST") {
          memory = "Old memory";
          return Response.json(change);
        }
        return new Response("Not found", { status: 404 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  queryClient.setQueryData(botsQuery.queryKey, [bot()]);
  const stopObserving = new QueryObserver(queryClient, botsQuery).subscribe(
    () => {},
  );
  await waitForIdle(queryClient);

  const { createRoot } = await import("react-dom/client");
  const { RevertChange } = await import("./changes");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <RevertChange change={change} />
        </QueryClientProvider>,
      ),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>("button")!.click(),
    );
    await act(async () => {
      const buttons = document.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button',
      );
      [...buttons].find((button) => button.textContent === "Revert")!.click();
    });
    await waitFor(
      () =>
        queryClient.getQueryData(botsQuery.queryKey)?.[0]?.memory ===
        "Old memory",
      "the restored memory",
    );
    await waitForIdle(queryClient);
    expect(queryClient.getQueryData(botsQuery.queryKey)?.[0]?.memory).toBe(
      "Old memory",
    );
  } finally {
    stopObserving();
    await act(async () => root.unmount());
    fetch.mockRestore();
    for (const key of Object.keys(values)) {
      if (globals[key]) {
        Object.defineProperty(globalThis, key, globals[key]);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
    window.close();
  }
});
