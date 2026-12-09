import type { CallPanel as Panel } from "./call-panel";
import type { ToolResultRow as Row } from "@/features/bot-chat/chat-cards";
import { expect, spyOn, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act, useState } from "react";
import type { ReactNode } from "react";
import type { Message } from "@/features/chat/api";
import type { CardChat } from "@/features/chat/message-card";
import { queryClient } from "@/lib/api";
import { waitFor, waitForIdle } from "@/test/wait-for";
import type { CallRequest } from "./api";
import { requestPath } from "@/test/request-path";

const LIST = "/v1/agents/bot/call-requests";

const REQUEST = `${LIST}/r1`;

const opened: Array<string> = [];

const chat: CardChat = {
  botId: "bot",
  botName: "Ada",
  attachmentPath: () => "",
  jobStatus: () => {},
  onOpenJob: () => {},
  onOpenCall: (requestId) => opened.push(requestId),
};

const pending: CallRequest = {
  id: "r1",
  agentId: "bot",
  number: "+49301234567",
  callee: "Trattoria Roma",
  goal: "Book a table for 2 on Friday at 19:00.",
  opening:
    "Hi, this is Ada, Leonhard's AI assistant. I transcribe this call. I'm calling about dinner on Friday.",
  status: "pending",
  callId: null,
  conversationId: null,
  outcome: null,
  error: null,
  requestedAt: "2026-11-10T10:00:00.000Z",
  decidedAt: null,
  endedAt: null,
};

const calling: CallRequest = {
  ...pending,
  status: "calling",
  callId: "c1",
  conversationId: "conv",
  decidedAt: "2026-11-10T10:01:00.000Z",
};

const ended: CallRequest = {
  ...calling,
  status: "ended",
  outcome: "answered",
  endedAt: "2026-11-10T10:03:00.000Z",
};

const notice = (requestId: string, content: string): Message => ({
  id: "n:1:0",
  entryId: "n:1",
  role: "user",
  kind: "crumble.message",
  content,
  replyReferences: [],
  requestId,
  origin: { kind: "call" },
});

const toolResult: Message = {
  id: "t:1:0",
  entryId: "t:1",
  role: "toolResult",
  content: "",
  replyReferences: [],
  toolName: "request_call",
  toolDetails: pending,
};

type Page = {
  container: HTMLElement;
  sent: Array<string>;
  button: (label: string) => HTMLButtonElement | undefined;
  shows: (text: string) => Promise<void>;
};

async function renderCard(
  respond: (method: string, path: string) => Response | null,
  run: (page: Page) => Promise<void>,
  element?: ReactNode,
) {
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

  const sent: Array<string> = [];

  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = requestPath(input);
        const method = init?.method ?? "GET";

        if (method !== "GET") {
          sent.push(`${method} ${path}`);
        }

        const response = respond(method, path);

        if (response) {
          return response;
        }

        throw new Error(`Unexpected request: ${method} ${path}`);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  const { createRoot } = await import("react-dom/client");
  const { ToolResultRow } = await import("@/features/bot-chat/chat-cards");
  const container = document.createElement("div");

  document.body.append(container);

  const root = createRoot(container);

  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (each) => each.textContent?.trim() === label,
    );

  const shows = (text: string) =>
    waitFor(() => container.textContent?.includes(text) === true, text);

  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          {element ?? <ToolResultRow message={toolResult} chat={chat} />}
        </QueryClientProvider>,
      ),
    );
    await run({ container, sent, button, shows });
    await waitForIdle(queryClient);
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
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
}

test("a refused approval keeps the disclosed call available for a new decision", async () => {
  await renderCard(
    (method, path) => {
      if (method === "GET" && path === LIST) {
        return Response.json([pending]);
      }

      if (method === "POST" && path === `${REQUEST}/approve`) {
        return Response.json(
          { error: "The voice gateway isn't connected." },
          { status: 409 },
        );
      }

      return null;
    },
    async ({ sent, button, shows }) => {
      await waitFor(() => button("Approve") !== undefined, "the buttons");

      await shows(pending.number);
      await shows(pending.opening);
      await act(async () => button("Approve")!.click());
      await shows("The voice gateway isn't connected.");
      await waitFor(() => !button("Approve")!.disabled, "the buttons again");

      expect(sent).toStrictEqual([`POST ${REQUEST}/approve`]);
      expect(button("Decline")).toBeDefined();
    },
  );
});

test("approving shows the call as calling, and declining settles the card", async () => {
  let state = pending;

  await renderCard(
    (method, path) => {
      if (method === "GET" && path === LIST) {
        return Response.json([state]);
      }

      if (method === "POST" && path === `${REQUEST}/approve`) {
        state = calling;

        return Response.json(state);
      }

      return null;
    },
    async ({ container, sent, button, shows }) => {
      await waitFor(() => button("Approve") !== undefined, "the buttons");
      await act(async () => button("Approve")!.click());
      await shows("Calling");

      expect(sent).toStrictEqual([`POST ${REQUEST}/approve`]);
      expect(button("Approve")).toBeUndefined();
      expect(container.querySelector('[aria-label="Calling"]')).not.toBeNull();
    },
  );

  state = pending;

  await renderCard(
    (method, path) => {
      if (method === "GET" && path === LIST) {
        return Response.json([state]);
      }

      if (method === "POST" && path === `${REQUEST}/decline`) {
        state = { ...pending, status: "declined" };

        return Response.json(state);
      }

      return null;
    },
    async ({ sent, button, shows }) => {
      await waitFor(() => button("Decline") !== undefined, "the buttons");
      await act(async () => button("Decline")!.click());
      await shows("Declined");

      expect(sent).toStrictEqual([`POST ${REQUEST}/decline`]);
      expect(button("Approve")).toBeUndefined();
    },
  );
});

test("only a matching call notice opens the outside call", async () => {
  const { CallNotice } = await import("./call-request-card");

  for (const [callId, target] of [
    ["c1", "r1"],
    ["other", "owner"],
  ] as const) {
    await renderCard(
      (method, path) =>
        method === "GET" && path === LIST ? Response.json([ended]) : null,
      async ({ container }) => {
        await waitForIdle(queryClient);
        opened.length = 0;
        await act(async () => container.querySelector("button")!.click());
        expect(opened).toEqual([target]);
      },
      <CallNotice
        message={notice(`voice-call:${callId}:ended`, "Call ended.")}
        chat={chat}
        fallback={
          <button type="button" onClick={() => opened.push("owner")}>
            Open owner call
          </button>
        }
      />,
    );
  }
});

function Chat({
  CallPanel,
  ToolResultRow,
}: {
  CallPanel: typeof Panel;
  ToolResultRow: typeof Row;
}) {
  const [requestId, open] = useState<string>();
  return requestId ? (
    <CallPanel
      botId="bot"
      botName="Ada"
      requestId={requestId}
      onClose={() => open(undefined)}
    />
  ) : (
    <ToolResultRow message={toolResult} chat={{ ...chat, onOpenCall: open }} />
  );
}

test("opening a placed call loads its transcript in speaker order", async () => {
  const { CallPanel } = await import("./call-panel");
  const { ToolResultRow } = await import("@/features/bot-chat/chat-cards");
  const transcript = {
    messages: [
      {
        id: "c:1:0",
        entryId: "c:1",
        role: "user",
        content: "Trattoria Roma.",
        replyReferences: [],
      },
      {
        id: "c:2:0",
        entryId: "c:2",
        role: "assistant",
        content: "A table for two on Friday at seven, please.",
        replyReferences: [],
      },
      {
        id: "c:3:0",
        entryId: "c:3",
        role: "user",
        content: "That works.",
        replyReferences: [],
      },
    ],
    hasMore: false,
    oldestEntryId: "c:1",
  };

  await renderCard(
    (method, path) => {
      if (method !== "GET") {
        return null;
      }

      if (path === LIST) {
        return Response.json([ended]);
      }

      if (path === `${REQUEST}/transcript?limit=200`) {
        return Response.json(transcript);
      }

      return null;
    },
    async ({ container, shows }) => {
      await shows("Answered");
      await act(async () => container.querySelector("button")!.click());
      await shows("That works.");
      const lines = [...container.querySelectorAll("li")].map(
        (line) => line.textContent,
      );
      const turns = [
        ["Ada", pending.opening],
        [pending.callee, "Trattoria Roma."],
        ["Ada", "A table for two on Friday at seven, please."],
        [pending.callee, "That works."],
      ] as const;
      expect(lines).toHaveLength(turns.length);
      for (const [index, [speaker, content]] of turns.entries()) {
        expect(lines[index]).toContain(speaker);
        expect(lines[index]).toContain(content);
      }
    },
    <Chat CallPanel={CallPanel} ToolResultRow={ToolResultRow} />,
  );
});
