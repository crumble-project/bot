import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/api";
import { requestPath } from "@/test/request-path";
import { waitFor } from "@/test/wait-for";
import { itemMarkdown } from "./jobs";

async function withStop(
  respond: () => Response,
  run: (container: HTMLElement, requests: Array<string>) => Promise<void>,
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
  const requests: Array<string> = [];
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(`${init?.method ?? "GET"} ${requestPath(input)}`);
        return respond();
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const [{ createRoot }, { StopJob }] = await Promise.all([
    import("react-dom/client"),
    import("./jobs"),
  ]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <StopJob botId="bot" job={{ kind: "coding", name: "build one" }} />
        </QueryClientProvider>,
      ),
    );
    await run(container, requests);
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

test("Stop sends the selected job's cancel request", async () => {
  await withStop(
    () => new Response(null, { status: 204 }),
    async (container, requests) => {
      await act(async () => container.querySelector("button")!.click());
      await waitFor(() => requests.length > 0);
      expect(requests).toEqual([
        "POST /v1/agents/bot/coding-jobs/build%20one/cancel",
      ]);
    },
  );
});

test("a failed Stop shows the server error and permits retry", async () => {
  await withStop(
    () => Response.json({ error: "Station is unreachable" }, { status: 503 }),
    async (container) => {
      await act(async () => container.querySelector("button")!.click());
      await waitFor(() => Boolean(container.querySelector('[role="alert"]')));
      expect(container.querySelector('[role="alert"]')!.textContent).toContain(
        "Station is unreachable",
      );
      expect(container.querySelector("button")!.disabled).toBe(false);
    },
  );
});

test("activity export contains only projected content", () => {
  expect(
    itemMarkdown({ kind: "reply", id: "event:1", text: "Review the patch" }),
  ).toBe("Review the patch");
  expect(
    itemMarkdown({
      kind: "step",
      id: "step:1",
      tool: "bash",
      label: "Ran",
      icon: "terminal",
      subject: "bun test",
      result: {
        id: "result:1",
        entryId: "result:1",
        role: "toolResult",
        content: "2 passed",
        replyReferences: [],
        toolDetails: { private: "not exported" },
      },
    }),
  ).toBe("### Ran\n\nbun test\n\n```\n2 passed\n```");
});
