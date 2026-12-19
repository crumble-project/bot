import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { queryClient } from "@/lib/api";
import { waitFor } from "@/test/wait-for";
import { requestPath } from "@/test/request-path";

const isBlob = (value: Blob | MediaSource): value is Blob =>
  "arrayBuffer" in value;

test("failed downloads show an error instead of an unhandled rejection", async () => {
  await withLibrary(async (container) => {
    await waitFor(() => container.textContent?.includes("page.html") === true);

    const row = container.querySelector<HTMLElement>(
      '[title="Download page.html"]',
    )!;

    await act(async () => row.click());
    await waitFor(
      () =>
        container
          .querySelector('[role="alert"]')
          ?.textContent?.includes("Download unavailable") === true,
    );
  }, true);
});

async function withLibrary(
  run: (
    container: HTMLElement,
    calls: Array<string>,
    blobs: Array<Blob>,
  ) => Promise<void>,
  failedDownload = false,
) {
  const window = new Window({ url: "http://localhost" });
  const original = Object.getOwnPropertyDescriptors(globalThis);
  const urlOriginal = Object.getOwnPropertyDescriptors(URL);
  const calls: Array<string> = [];
  const blobs: Array<Blob> = [];

  const values = {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    localStorage: window.localStorage,
    location: window.location,
    IS_REACT_ACT_ENVIRONMENT: true,
    scrollTo: () => {},
  };

  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  window.HTMLAnchorElement.prototype.click = () => {};

  URL.createObjectURL = (value) => {
    if (!isBlob(value)) {
      throw new Error("expected a Blob");
    }

    blobs.push(value);

    return "blob:test";
  };

  URL.revokeObjectURL = () => {};

  let deleted = false;
  const uploads: Array<{
    id: string;
    name: string;
    mimeType: string;
    size: number;
    createdAt: string;
  }> = [];

  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        calls.push(`${init?.method ?? "GET"} ${path}`);

        if (init?.method === "DELETE") {
          deleted = true;

          return Response.json({ ok: true });
        }

        if (path.endsWith("/files") && init?.method === "POST") {
          const file = {
            id: "00000000-0000-4000-8000-000000000003",
            name: decodeURIComponent(
              new Headers(init.headers).get("X-File-Name")!,
            ),
            mimeType: "text/plain",
            size: 5,
            createdAt: "2026-03-01",
          };
          uploads.push(file);
          return Response.json({ file, existed: false }, { status: 201 });
        }
        if (path.endsWith("/files")) {
          return Response.json({
            files: deleted
              ? []
              : [
                  ...uploads,
                  {
                    id: "00000000-0000-4000-8000-000000000001",
                    name: "page.html",
                    mimeType: "text/html",
                    size: 10,
                    createdAt: "2026-02-01",
                  },
                  {
                    id: "00000000-0000-4000-8000-000000000002",
                    name: "archive.zip",
                    mimeType: "application/zip",
                    size: 20,
                    createdAt: "2026-01-01",
                  },
                ],
          });
        }

        if (failedDownload) {
          return Response.json(
            { error: "Download unavailable" },
            { status: 503 },
          );
        }

        return new Response("<script>bad()</script>", {
          headers: { "Content-Type": "text/html" },
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  const { Library } = await import("./library");
  const { SidebarProvider } = await import("@/components/ui/sidebar");
  const rootRoute = createRootRoute();

  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => (
          <SidebarProvider>
            <Library id="bot" />
          </SidebarProvider>
        ),
      }),
    ]),
  });

  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
    );
    await run(container, calls, blobs);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    fetchMock.mockRestore();
    Object.defineProperty(URL, "createObjectURL", urlOriginal.createObjectURL);
    Object.defineProperty(URL, "revokeObjectURL", urlOriginal.revokeObjectURL);

    for (const key of Object.keys(values)) {
      if (original[key]) {
        Object.defineProperty(globalThis, key, original[key]);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }

    window.close();
  }
}

test("library filters uploaded filenames without regard to case", async () => {
  await withLibrary(async (container) => {
    await waitFor(
      () => container.textContent?.includes("archive.zip") === true,
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "ZIP");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("archive.zip");
    expect(container.textContent).not.toContain("page.html");
  });
});

test("library lists files, downloads safely and confirms deletion", async () => {
  await withLibrary(async (container, calls, blobs) => {
    await waitFor(
      () => container.textContent?.includes("archive.zip") === true,
    );

    const row = container.querySelector<HTMLElement>(
      '[title="Download page.html"]',
    )!;

    await act(async () => row.click());
    await waitFor(() => blobs.length > 0);
    expect(blobs[0]!.type).toBe("application/octet-stream");

    await act(async () => {
      row.querySelector<HTMLButtonElement>('[title="More"]')!.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
        }),
      );
    });
    await waitFor(() =>
      [...document.querySelectorAll('[role="menuitem"]')].some(
        (item) => item.textContent === "Delete",
      ),
    );

    const remove = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === "Delete")!;

    await act(async () => remove.click());
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    await waitFor(
      () => document.body.textContent?.includes("Delete page.html?") === true,
    );

    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="alert-dialog-action"]',
    )!;

    await act(async () => confirm.click());
    await waitFor(() => calls.some((call) => call.startsWith("DELETE")));
    await waitFor(() => !container.textContent?.includes("page.html"));
  });
});

test("uploading from the library refreshes files without sending a message", async () => {
  await withLibrary(async (container, calls) => {
    await waitFor(
      () => container.textContent?.includes("archive.zip") === true,
    );
    const input =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      value: [new File(["hello"], "my notes.txt", { type: "text/plain" })],
    });
    await act(async () => {
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await waitFor(
      () => container.textContent?.includes("my notes.txt") === true,
    );
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/agents/bot/files",
    ]);
  });
});
