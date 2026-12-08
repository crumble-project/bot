import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { queryClient } from "@/lib/api";
import { requestPath } from "@/test/request-path";
import { settle, waitFor } from "@/test/wait-for";

const window = new Window({ url: "http://localhost/settings/providers" });
const globals = Object.getOwnPropertyDescriptors(globalThis);
const values = {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  Element: window.Element,
  Node: window.Node,
  MutationObserver: window.MutationObserver,
  getComputedStyle: window.getComputedStyle.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
};
const oauthPath = "/v1/providers/soma/oauth";
const sessionPath = `${oauthPath}/session%2Fid`;
const keys = [["providers"], ["models"], ["password-managers"]];
let root: Root;
let container: HTMLElement;
let mounted: boolean;
let requests: Array<{ path: string; method: string; body: unknown }>;
let startResponse: Promise<Response>;
let pollResponse: Promise<Response>;
const onClose = mock(() => {});
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
const session = () => ({
  id: "session/id",
  userCode: "CODE-1234",
  verificationUri: "https://soma.example/activate",
  expiresAt: Date.now() + 150,
  interval: 0.01,
});
let fetch: ReturnType<typeof stubFetch>;
const stubFetch = () =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        const method = init?.method ?? "GET";
        requests.push({
          path,
          method,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (path === oauthPath && method === "POST") {
          return startResponse;
        }
        if (path === sessionPath && method === "POST") {
          return (await pollResponse).clone();
        }
        if (path === sessionPath && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
const polls = () =>
  requests.filter(
    ({ path, method }) => path === sessionPath && method === "POST",
  );
const cancellations = () =>
  requests.filter(({ method }) => method === "DELETE");
const pause = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 180);
  });

beforeAll(() => {
  fetch = stubFetch();
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
});
beforeEach(async () => {
  requests = [];
  onClose.mockClear();
  startResponse = Promise.resolve(Response.json(session()));
  pollResponse = Promise.resolve(Response.json({ configured: false }));
  for (const key of keys) {
    queryClient.setQueryData(key, []);
  }
  const { createRoot } = await import("react-dom/client");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mounted = true;
});
afterEach(async () => {
  if (mounted) {
    await act(async () => root.unmount());
  }
  queryClient.clear();
  container.remove();
});
afterAll(() => {
  fetch.mockRestore();
  for (const key of Object.keys(values)) {
    if (globals[key]) {
      Object.defineProperty(globalThis, key, globals[key]);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
  window.close();
});

async function start() {
  const { SomaLogin } = await import("./soma-login");
  await act(async () =>
    root.render(<SomaLogin baseUrl="https://soma.example" onClose={onClose} />),
  );
  await act(async () => button("Sign in")!.click());
  await waitFor(() => requests.length > 0, "start request");
  expect(requests[0]).toEqual({
    path: oauthPath,
    method: "POST",
    body: { baseUrl: "https://soma.example" },
  });
}

async function close(unmount: boolean) {
  await act(async () => {
    if (unmount) {
      root.unmount();
      mounted = false;
    } else {
      button("Cancel")!.click();
    }
  });
}

for (const unmount of [false, true]) {
  test(`late start is canceled after ${unmount ? "unmount" : "close"}`, async () => {
    const deferred = Promise.withResolvers<Response>();
    startResponse = deferred.promise;
    await start();
    await close(unmount);
    const content = document.body.textContent;
    await act(async () => {
      deferred.resolve(Response.json(session()));
      await pause();
    });
    expect(cancellations()).toHaveLength(1);
    expect(cancellations()[0]?.path).toBe(sessionPath);
    expect(polls()).toHaveLength(0);
    expect(document.body.textContent).toBe(content);
    expect(onClose).toHaveBeenCalledTimes(unmount ? 0 : 1);
    for (const key of keys) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    }
  });

  test(`pending poll cannot complete after ${unmount ? "unmount" : "close"}`, async () => {
    const deferred = Promise.withResolvers<Response>();
    pollResponse = deferred.promise;
    await start();
    await waitFor(() => polls().length === 1, "pending poll");
    expect(
      document.querySelector<HTMLInputElement>("#soma-user-code")?.value,
    ).toBe("CODE-1234");
    await close(unmount);
    const content = document.body.textContent;
    await act(async () => {
      deferred.resolve(Response.json({ configured: true }));
      await pause();
    });
    expect(polls()).toHaveLength(1);
    expect(cancellations()).toHaveLength(1);
    expect(document.body.textContent).toBe(content);
    expect(onClose).toHaveBeenCalledTimes(unmount ? 0 : 1);
    for (const key of keys) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    }
  });
}

test("pending approval polls again and success invalidates providers and secrets", async () => {
  await start();
  await waitFor(() => polls().length >= 2, "repeated polling");
  pollResponse = Promise.resolve(Response.json({ configured: true }));
  await waitFor(() => onClose.mock.calls.length === 1, "successful sign-in");
  await settle();
  for (const key of keys) {
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  }
  const count = polls().length;
  await act(async () => pause());
  expect(polls()).toHaveLength(count);
  expect(cancellations()).toHaveLength(0);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("a queued expiry callback cannot update a closed sheet", async () => {
  startResponse = Promise.resolve(
    Response.json({ ...session(), expiresAt: Date.now() + 60_000 }),
  );
  const timers = spyOn(globalThis, "setTimeout");
  try {
    await start();
    const expiry = timers.mock.calls.find(
      ([, delay]) => delay !== undefined && delay > 50_000 && delay <= 60_000,
    )?.[0];
    expect(expiry).toBeDefined();
    await close(false);
    const content = document.body.textContent;
    await act(async () => {
      if (typeof expiry === "function") {
        expiry();
      }
    });
    expect(document.body.textContent).toBe(content);
    expect(cancellations()).toHaveLength(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    timers.mockRestore();
  }
});

test("expiry cancels the session and stops polling", async () => {
  await start();
  await waitFor(
    () => document.body.textContent?.includes("expired") === true,
    "expiry",
  );
  expect(cancellations()).toHaveLength(1);
  const count = polls().length;
  await act(async () => pause());
  expect(polls()).toHaveLength(count);
  expect(onClose).not.toHaveBeenCalled();
  expect(button("Try again")?.disabled).toBe(false);
});
