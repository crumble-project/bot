import { expect, spyOn, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";
import type { Bot } from "@/features/bots/api";
import { queryClient } from "@/lib/api";
import { agentFixture } from "@/test/agent-fixture";
import { requestPath } from "@/test/request-path";
import { waitFor, waitForIdle } from "@/test/wait-for";

const botOf = (status: Bot["status"]): Bot =>
  agentFixture({ id: "crumble", name: "Crumble", status });

async function renderDecisions(
  bot: Bot,
  respond: (method: string, path: string) => Response | null,
  run: (page: {
    container: HTMLElement;
    sent: Array<string>;
    button: (label: string) => HTMLButtonElement | undefined;
  }) => Promise<void>,
) {
  const window = new Window({ url: "http://localhost" });
  const globals = Object.getOwnPropertyDescriptors(globalThis);

  const values = {
    window,
    document: window.document,
    navigator: window.navigator,
    location: window.location,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };

  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }

  queryClient.clear();

  const sent: Array<string> = [];

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const path = requestPath(input);

        sent.push(`${method} ${path}`);

        return respond(method, path) ?? new Response(null, { status: 404 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  const [{ createRoot }, { PendingDecisions }] = await Promise.all([
    import("react-dom/client"),
    import("./pending-decisions"),
  ]);

  const container = document.createElement("div");

  document.body.append(container);

  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PendingDecisions bot={bot} />
        </QueryClientProvider>,
      );
    });

    await run({
      container,
      sent,
      button: (label) =>
        Array.from(container.querySelectorAll("button")).find(
          (each) => each.textContent?.trim() === label,
        ),
    });
  } finally {
    await act(async () => root.unmount());
    fetchMock.mockRestore();
    queryClient.clear();
    await window.happyDOM.close();

    for (const key of Object.keys(values)) {
      if (key in globals) {
        Object.defineProperty(globalThis, key, globals[key]!);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  }
}

test("renders nothing and fetches nothing when the bot is not blocked", async () => {
  await renderDecisions(
    botOf("idle"),
    () => null,
    async ({ container, sent }) => {
      await waitForIdle(queryClient);
      expect(container.textContent).toBe("");
      expect(sent).toEqual([]);
    },
  );
});

test("surfaces pending decisions for a blocked bot and clears them when declined", async () => {
  let requests = [
    {
      name: "GITHUB_TOKEN",
      hosts: ["api.github.com"],
      reason: "Access private repos",
      oneTimeCode: false,
      requestedAt: "2026-12-04T19:00:00.000Z",
    },
  ];

  await renderDecisions(
    botOf("blocked"),
    (method, path) => {
      if (method === "GET" && path === "/v1/agents/crumble/bot-requests") {
        return Response.json([]);
      }

      if (method === "GET" && path === "/v1/agents/crumble/credentials") {
        return Response.json({ credentials: [], requests });
      }

      if (method === "GET" && path === "/v1/agents/crumble/logins") {
        return Response.json({ logins: [], requests: [] });
      }

      if (method === "GET" && path === "/v1/agents/crumble/call-requests") {
        return Response.json([]);
      }

      if (
        method === "POST" &&
        path === "/v1/agents/crumble/credentials/GITHUB_TOKEN/decline"
      ) {
        requests = [];

        return new Response(null, { status: 204 });
      }

      return null;
    },
    async ({ container, button }) => {
      await waitFor(
        () =>
          container.textContent?.includes("Needs your decision") === true &&
          container.textContent?.includes("GITHUB_TOKEN") === true,
        "pending decision card",
      );

      const decline = button("Decline");

      expect(decline).toBeDefined();
      await act(async () => {
        decline?.click();
      });

      await waitFor(
        () => container.textContent === "",
        "pending decisions to clear",
      );
    },
  );
});
