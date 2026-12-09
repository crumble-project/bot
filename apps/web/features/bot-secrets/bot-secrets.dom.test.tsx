import { agentFixture } from "@/test/agent-fixture";
import { expect, spyOn, test } from "bun:test";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  RouterContextProvider,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { Window } from "happy-dom";
import { act } from "react";
import type { Credentials } from "@/features/credentials/api";
import type { Logins } from "@/features/logins/api";
import { queryClient } from "@/lib/api";
import { waitFor, waitForIdle } from "@/test/wait-for";
import { credentialSaveInput } from "@crumble/server/contract/secrets";
import { requestPath } from "@/test/request-path";

const GLOBALS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "MutationObserver",
  "getComputedStyle",
  "Event",
  "KeyboardEvent",
  "IS_REACT_ACT_ENVIRONMENT",
  "devicePixelRatio",
  "Path2D",
  "requestAnimationFrame",
  "cancelAnimationFrame",
];

const bodies: Array<unknown> = [];

const passwordManagerTab = () =>
  [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(
    (each) => each.textContent === "1Password",
  );

const github = {
  name: "github",
  hosts: ["github.com"],
  fields: {
    username: { configured: true, passwordManager: null, reference: null },
    password: { configured: true, passwordManager: null, reference: null },
  },
  createdAt: "2026-10-30T10:00:00.000Z",
  updatedAt: "2026-10-30T10:00:00.000Z",
  lastUsedAt: null,
  lastError: null,
} satisfies Logins["logins"][number];

const moreHosts = {
  name: "github",
  hosts: ["github.com", "gist.github.com"],
  reason: "Gists",
  oneTimeCode: false,
  requestedAt: "2026-10-30T11:00:00.000Z",
} satisfies Logins["requests"][number];

const acme = {
  name: "ACME_TOKEN",
  hosts: ["api.acme.com"],
  secret: { configured: true, passwordManager: null, reference: null },
  createdAt: "2026-10-30T10:00:00.000Z",
  updatedAt: "2026-10-30T10:00:00.000Z",
  lastUsedAt: null,
  lastError: null,
  github: false,
} satisfies Credentials["credentials"][number];

const moreAcmeHosts = {
  name: "ACME_TOKEN",
  hosts: ["api.acme.com", "uploads.acme.com"],
  reason: "Uploads",
  requestedAt: "2026-10-30T11:00:00.000Z",
} satisfies Credentials["requests"][number];

let passwordManagers: Array<{ id: string; name: string; connected: boolean }> =
  [];

async function render(
  listings: {
    "/v1/agents/bot/logins"?: Logins;
    "/v1/agents/bot/credentials"?: Credentials;
  },
  ui: () => Promise<ReactNode>,
  check: (container: HTMLElement, sent: Array<string>) => Promise<void>,
) {
  const window = new Window({ url: "http://localhost" });
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: window },
    document: { configurable: true, value: window.document },
    HTMLElement: { configurable: true, value: window.HTMLElement },
    Element: { configurable: true, value: window.Element },
    Node: { configurable: true, value: window.Node },
    MutationObserver: { configurable: true, value: window.MutationObserver },
    getComputedStyle: {
      configurable: true,
      value: window.getComputedStyle.bind(window),
    },
    Event: { configurable: true, value: window.Event },
    KeyboardEvent: { configurable: true, value: window.KeyboardEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
    devicePixelRatio: { configurable: true, value: 1 },
    requestAnimationFrame: {
      configurable: true,
      value: window.requestAnimationFrame.bind(window),
    },
    cancelAnimationFrame: {
      configurable: true,
      value: window.cancelAnimationFrame.bind(window),
    },
    Path2D: {
      configurable: true,
      value: class {
        moveTo() {}
        ellipse() {}
        roundRect() {}
        lineTo() {}
        closePath() {}
        bezierCurveTo() {}
      },
    },
  });

  const sent: Array<string> = [];
  bodies.length = 0;

  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        const method = init?.method ?? "GET";

        if (method !== "GET") {
          if (init?.body) {
            bodies.push(await new Response(init.body).json());
          }
          sent.push(`${method} ${path}`);

          return new Response(null, { status: 204 });
        }

        const answers = new Map<string, unknown>([
          ["/v1/agents", [agentFixture({ id: "bot", name: "Bot" })]],
          [
            "/v1/password-managers",
            {
              passwordManagers: passwordManagers.map((manager) => ({
                connectedAt: "2026-01-01",
                usedBy: [],
                ...manager,
              })),
            },
          ],
          ...Object.entries(listings),
        ]);

        return answers.has(path)
          ? Response.json(answers.get(path))
          : new Response("unexpected request", { status: 500 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const element = await ui();

  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          {element}
        </QueryClientProvider>,
      );
    });
    await check(container, sent);
    await waitForIdle(queryClient);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    fetch.mockRestore();

    for (const key of GLOBALS) {
      if (globals[key]) {
        Object.defineProperty(globalThis, key, globals[key]);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }

    window.close();
    passwordManagers = [];
  }

  return sent;
}

const shows = (container: HTMLElement, text: string) => () =>
  container.textContent?.includes(text) === true;

async function declineFirstRequest(
  container: HTMLElement,
  sent: Array<string>,
) {
  await waitFor(shows(container, "asks for"));

  let row: Element | null | undefined = [
    ...container.querySelectorAll("span"),
  ].find((span) => span.textContent === "asks for");

  while (row && !row.querySelector('[title="More"]')) {
    row = row.parentElement;
  }

  if (!row) {
    throw new Error("Expected a waiting request row");
  }
  const requestRow = row;

  await act(async () => {
    requestRow
      .querySelector<HTMLButtonElement>('[title="More"]')!
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
  });

  const decline = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent?.includes("Decline"));

  if (!decline) {
    throw new Error("Expected a Decline menu item");
  }
  await act(async () => {
    decline.click();
  });
  await waitFor(() => sent.length > 0, "the decline request");
}

const page = async (load: () => Promise<ReactNode>) => {
  const { SidebarProvider } = await import("@/components/ui/sidebar");

  return <SidebarProvider>{await load()}</SidebarProvider>;
};

const requestCard = async (
  toolName: string,
  toolDetails: Logins["requests"][number] | Credentials["requests"][number],
) => {
  const { ToolResultRow } = await import("@/features/bot-chat/chat-cards");
  const router = createRouter({ routeTree: createRootRoute() });

  return (
    <RouterContextProvider router={router}>
      <ToolResultRow
        chat={{
          botId: "bot",
          botName: "Ada",
          attachmentPath: () => "",
          jobStatus: () => {},
          onOpenJob: () => {},
          onOpenCall: () => {},
        }}
        message={{
          id: "m1",
          role: "toolResult",
          content: "",
          entryId: "e1",
          replyReferences: [],
          toolName,
          toolDetails,
        }}
      />
    </RouterContextProvider>
  );
};

test("declining a request for more hosts keeps the saved login", async () => {
  const sent = await render(
    { "/v1/agents/bot/logins": { logins: [github], requests: [moreHosts] } },
    () =>
      page(async () => {
        const { LoginsSettings } = await import("@/features/logins/logins");

        return <LoginsSettings />;
      }),
    declineFirstRequest,
  );

  expect(sent).toEqual(["POST /v1/agents/bot/logins/github/decline"]);
});

test("a request newer than the cached logins can be declined from chat", async () => {
  queryClient.setQueryData(["logins", "bot"], {
    logins: [github],
    requests: [],
  });

  const sent = await render(
    { "/v1/agents/bot/logins": { logins: [github], requests: [moreHosts] } },
    () => requestCard("request_login", moreHosts),
    async (container, sent) => {
      await waitFor(() => buttonNamed("Decline", container) !== undefined);
      await act(async () => buttonNamed("Decline", container)!.click());
      await waitFor(() => sent.length > 0);
    },
  );
  expect(sent).toEqual(["POST /v1/agents/bot/logins/github/decline"]);
});

test("declining a request for more hosts keeps the saved credential", async () => {
  const sent = await render(
    {
      "/v1/agents/bot/credentials": {
        credentials: [acme],
        requests: [moreAcmeHosts],
      },
    },
    () =>
      page(async () => {
        const { CredentialsSettings } =
          await import("@/features/credentials/credentials");

        return <CredentialsSettings />;
      }),
    declineFirstRequest,
  );

  expect(sent).toEqual(["POST /v1/agents/bot/credentials/ACME_TOKEN/decline"]);
});

test("a request newer than the cached credentials can be declined from chat", async () => {
  queryClient.setQueryData(["credentials", "bot"], {
    credentials: [acme],
    requests: [],
  });

  const sent = await render(
    {
      "/v1/agents/bot/credentials": {
        credentials: [acme],
        requests: [moreAcmeHosts],
      },
    },
    () => requestCard("request_credential", moreAcmeHosts),
    async (container, sent) => {
      await waitFor(() => buttonNamed("Decline", container) !== undefined);
      await act(async () => buttonNamed("Decline", container)!.click());
      await waitFor(() => sent.length > 0);
    },
  );
  expect(sent).toEqual(["POST /v1/agents/bot/credentials/ACME_TOKEN/decline"]);
});

const credentialsPage = () =>
  page(async () => {
    const { CredentialsSettings } =
      await import("@/features/credentials/credentials");

    return <CredentialsSettings />;
  });

const buttonNamed = (name: string, root: ParentNode) =>
  [...root.querySelectorAll("button")].find(
    (button) => button.textContent === name,
  );

const typeInto = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const credentialValue = () =>
  document.querySelector<HTMLInputElement>("#credential-value");

const addRequestedCredential = async (container: HTMLElement) => {
  await waitFor(
    () => buttonNamed("Add credential", container) !== undefined,
    "Add credential",
  );
  await act(async () => buttonNamed("Add credential", container)!.click());
  await waitFor(() => credentialValue() !== null, "the credential sheet");
};

test("saving a requested credential from chat sends its value as the secret", async () => {
  const sent = await render(
    {
      "/v1/agents/bot/credentials": {
        credentials: [],
        requests: [moreAcmeHosts],
      },
    },
    () => requestCard("request_credential", moreAcmeHosts),
    async (container, sent) => {
      await addRequestedCredential(container);
      await typeInto(credentialValue()!, "s3cret");
      await act(async () => buttonNamed("Add", document)!.click());
      await waitFor(() => sent.length > 0, "the save request");
    },
  );

  expect(sent).toEqual(["PUT /v1/agents/bot/credentials/ACME_TOKEN"]);
  expect(credentialSaveInput.parse(bodies[0])).toEqual({
    hosts: moreAcmeHosts.hosts,
    secret: { value: "s3cret" },
  });
});

test("a requested credential from chat can be read from a password manager", async () => {
  passwordManagers = [{ id: "1password", name: "1Password", connected: true }];

  const sent = await render(
    {
      "/v1/agents/bot/credentials": {
        credentials: [],
        requests: [moreAcmeHosts],
      },
    },
    () => requestCard("request_credential", moreAcmeHosts),
    async (container, sent) => {
      await addRequestedCredential(container);

      await waitFor(
        () => passwordManagerTab() !== undefined,
        "the 1Password tab",
      );
      await act(async () => {
        passwordManagerTab()!.dispatchEvent(
          new window.MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await typeInto(credentialValue()!, "op://vault/acme/token");
      await act(async () => buttonNamed("Add", document)!.click());
      await waitFor(() => sent.length > 0, "the save request");
    },
  );

  expect(sent).toEqual(["PUT /v1/agents/bot/credentials/ACME_TOKEN"]);
  expect(credentialSaveInput.parse(bodies[0])).toEqual({
    hosts: moreAcmeHosts.hosts,
    secret: {
      reference: {
        passwordManager: "1password",
        reference: "op://vault/acme/token",
      },
    },
  });
});

test("a GitHub credential offers its uses but neither Edit nor Delete", async () => {
  const token = {
    ...acme,
    name: "GH_TOKEN",
    hosts: ["github.com"],
    secret: null,
    github: true,
  };

  await render(
    { "/v1/agents/bot/credentials": { credentials: [token], requests: [] } },
    credentialsPage,
    async (container) => {
      const name = () =>
        [...container.querySelectorAll("span")].find(
          (span) => span.textContent === "GH_TOKEN",
        );

      await waitFor(() => name() !== undefined, "the credential");
      expect(name()!.closest("button")).toBeNull();

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[title="More"]')!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
      });

      const items = [
        ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].map((item) => item.textContent);

      expect(items).toEqual(["Uses"]);
    },
  );
});
