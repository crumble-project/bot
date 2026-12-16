import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  scriptedGuest,
  type GuestReply,
} from "../../test/fixtures/scripted-guest";
import type { LoginFill } from "../logins/login-fill";
import {
  beginDesktopTurn,
  computerUseTool,
  createComputerUse,
  desktopLocks,
  type ComputerUseResult,
  type ControlGate,
  type DesktopAccess,
} from "./computer-use";
import type { DesktopFill, DesktopFills } from "./computer-use-login";

const text = (result: ComputerUseResult) =>
  result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");

const image = (result: ComputerUseResult) =>
  result.content.find((part) => part.type === "image");

const chromiumWindow = {
  pid: 7,
  window_id: 101,
  app_name: "Chromium",
  title: "Sign in - Chromium",
};

const fillsOf = (records: Array<DesktopFill> = []): DesktopFills => ({
  list: async () => [...records],
  add: async (fill) => {
    records.push(fill);
  },
});

const loginsOf = (
  overrides: Partial<LoginFill> = {},
): LoginFill & {
  uses: Array<{
    name: string;
    host: string;
    field: string;
    error: string | null;
  }>;
} => {
  const uses: Array<{
    name: string;
    host: string;
    field: string;
    error: string | null;
  }> = [];

  return {
    uses,
    list: async () => [
      {
        name: "github",
        hosts: ["github.com", "*.github.com"],
        fields: ["username", "password"],
      },
      {
        name: "linear",
        hosts: ["linear.app"],
        fields: ["username", "password"],
      },
    ],
    read: async (_name, field) => ({
      value: field === "password" ? 's3cr3t"pass' : "octocat",
    }),
    recordUse: async (name, use) => {
      uses.push({
        name,
        host: use.host,
        field: use.field,
        error: use.error,
      });
    },
    ...overrides,
  };
};

test("passes native cua-driver tools through with session and args, and marks refusals as errors", async () => {
  const guest = scriptedGuest({
    get_window_state: [
      { snapshot_id: "s1", tree_markdown: '- [2] button "Save"' },
    ],
    click: [
      {
        status: "refused",
        code: "stale_snapshot",
        message: "snapshot expired",
      },
    ],
  });
  const cu = createComputerUse(guest.shell);

  const ok = await cu.run(
    { tool: "get_window_state", args: { window_id: 101 } },
    BACKGROUND_CONTEXT,
  );

  expect(ok.isError).toBe(false);
  expect(JSON.parse(text(ok))).toEqual({
    snapshot_id: "s1",
    tree_markdown: '- [2] button "Save"',
  });
  expect(guest.calls[0]).toEqual({
    tool: "get_window_state",
    args: { session: "crumble-desktop", window_id: 101 },
  });

  const refused = await cu.run(
    { tool: "click", args: { element_token: "s1:2" } },
    BACKGROUND_CONTEXT,
  );

  expect(refused.isError).toBe(true);
  expect(text(refused)).toContain("stale_snapshot");
});

test("leaves the driver's embedded screenshot data out of what the model reads", async () => {
  const guest = scriptedGuest({
    get_window_state: [
      {
        snapshot_id: "s1",
        screenshot_png_b64: "iVBORw0KGgo".repeat(2000),
        tree_markdown: '- [2] button "Save"',
      },
    ],
  });

  const read = await createComputerUse(guest.shell).run(
    { tool: "get_window_state", args: { pid: 7, window_id: 101 } },
    BACKGROUND_CONTEXT,
  );

  expect(JSON.parse(text(read))).toEqual({
    snapshot_id: "s1",
    tree_markdown: '- [2] button "Save"',
  });
  expect(image(read)).toBeUndefined();
});

test("supports list_tools and describe, and rejects invalid tool names", async () => {
  const guest = scriptedGuest({});
  guest.state.descriptions["click"] =
    '{"name":"click","params":{"element_token":"string"}}';
  const cu = createComputerUse(guest.shell);

  const listed = await cu.run({ tool: "list_tools" }, BACKGROUND_CONTEXT);
  expect(listed.isError).toBe(false);
  expect(text(listed)).toContain("list_windows");

  const described = await cu.run(
    { tool: "describe", args: { tool: "click" } },
    BACKGROUND_CONTEXT,
  );
  expect(described.isError).toBe(false);
  expect(text(described)).toContain("element_token");

  const badDescribe = await cu.run(
    { tool: "describe", args: { tool: "click; rm -rf /" } },
    BACKGROUND_CONTEXT,
  );
  expect(badDescribe.isError).toBe(true);

  const badTool = await cu.run(
    { tool: "click; echo pwned" },
    BACKGROUND_CONTEXT,
  );
  expect(badTool.isError).toBe(true);
  expect(guest.calls).toEqual([]);
});

test("passes cua-driver args via stdin env var, never on the command line or in files", async () => {
  const guest = scriptedGuest({
    type_text: [{ effect: "confirmed" }],
  });
  const cu = createComputerUse(guest.shell);
  const secret = "p'a\"s$s\nword";

  await cu.run(
    { tool: "type_text", args: { text: secret } },
    BACKGROUND_CONTEXT,
  );

  expect(guest.writes).toEqual([]);
  expect(guest.commands.join("\n")).not.toContain(secret);
  expect(guest.calls[0]).toEqual({
    tool: "type_text",
    args: { session: "crumble-desktop", text: secret },
  });
});

test("restarts an ended cua-driver session and retries the tool call", async () => {
  const guest = scriptedGuest({
    list_windows: [
      { error: { code: "session_ended", message: "Session has ended" } },
      { windows: [chromiumWindow] },
    ],
    start_session: [{ status: "ok" }],
  });
  const cu = createComputerUse(guest.shell);

  const result = await cu.run({ tool: "list_windows" }, BACKGROUND_CONTEXT);

  expect(result.isError).toBe(false);
  expect(guest.calls.map((each) => each.tool)).toEqual([
    "list_windows",
    "start_session",
    "list_windows",
  ]);
  expect(text(result)).toContain("Chromium");
});

test("attaches a JPEG screenshot when screenshot=true and cleans up temp files", async () => {
  const guest = scriptedGuest({
    get_window_state: [{ snapshot_id: "s1" }],
  });
  const cu = createComputerUse(guest.shell);

  const result = await cu.run(
    { tool: "get_window_state", screenshot: true },
    BACKGROUND_CONTEXT,
  );

  expect(result.isError).toBe(false);
  expect(image(result)).toEqual({
    type: "image",
    mimeType: "image/jpeg",
    data: Buffer.from([0xff, 0xd8, 0xff]).toString("base64"),
  });
  expect([...guest.files.keys()]).toEqual([]);
});

test("ControlGate blocks non-observe tools after owner handback, but allows observe tools", async () => {
  let changes = 0;
  const gate: ControlGate = {
    untilBot: async () => ({
      holder: "bot",
      changes,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  };
  const guest = scriptedGuest({
    list_windows: [{ windows: [chromiumWindow] }],
    click: [{ effect: "confirmed" }],
  });
  const cu = createComputerUse(guest.shell, { gate });

  expect(
    (await cu.run({ tool: "list_windows" }, BACKGROUND_CONTEXT)).isError,
  ).toBe(false);

  changes = 1;
  const blocked = await cu.run(
    { tool: "click", args: { element_token: "s1:1" } },
    BACKGROUND_CONTEXT,
  );
  expect(blocked.isError).toBe(true);
  expect(text(blocked)).toContain("Capture before acting");
  expect(guest.calls.map((each) => each.tool)).toEqual(["list_windows"]);

  changes = 2;
  const observed = await cu.run({ tool: "list_windows" }, BACKGROUND_CONTEXT);
  expect(observed.isError).toBe(false);

  const acted = await cu.run(
    { tool: "click", args: { element_token: "s1:1" } },
    BACKGROUND_CONTEXT,
  );
  expect(acted.isError).toBe(false);
  expect(guest.calls.map((each) => each.tool)).toEqual([
    "list_windows",
    "list_windows",
    "click",
  ]);
});

test("fill_login reads the page address of a tab it is given by ID", async () => {
  const guest = scriptedGuest({
    get_browser_state: [
      {
        mode: "snapshot",
        target_id: "t1",
        tab_id: "tab1",
        url: "http://github.com/login",
      },
    ],
  });

  const filled = await createComputerUse(guest.shell, {
    logins: loginsOf(),
  }).run(
    {
      tool: "fill_login",
      args: {
        login: "github",
        field: "username",
        ref: "p1:1",
        target_id: "t1",
        tab_id: "tab1",
      },
    },
    BACKGROUND_CONTEXT,
  );

  expect(text(filled)).toBe(
    "REFUSED: fill_login fills https pages only, and this page is http://github.com/login",
  );
});

test("fill_login enforces https and host matching against live Chromium state without reading secrets on refusal", async () => {
  let reads = 0;
  const logins = loginsOf({
    read: async () => {
      reads++;
      return { value: "should-not-read" };
    },
  });

  const browserReplies: Array<GuestReply> = [
    {
      target_id: "t1",
      tabs: [{ tab_id: "tab1", url: "http://github.com/login", active: true }],
    },
    {
      target_id: "t1",
      tabs: [{ tab_id: "tab1", url: "https://linear.app/login", active: true }],
    },
    {
      target_id: "t1",
      tabs: [
        { tab_id: "tab1", url: "https://evil.example/login", active: true },
      ],
    },
  ];

  const guest = scriptedGuest({
    list_windows: [{ windows: [chromiumWindow] }],
    get_browser_state: browserReplies,
  });
  const cu = createComputerUse(guest.shell, { logins });

  const httpRefused = await cu.run(
    {
      tool: "fill_login",
      args: { login: "github", field: "password", ref: "p1:2" },
    },
    BACKGROUND_CONTEXT,
  );
  expect(httpRefused.isError).toBe(true);
  expect(text(httpRefused)).toBe(
    "REFUSED: fill_login fills https pages only, and this page is http://github.com/login",
  );

  const wrongLogin = await cu.run(
    {
      tool: "fill_login",
      args: { login: "github", field: "password", ref: "p1:2" },
    },
    BACKGROUND_CONTEXT,
  );
  expect(wrongLogin.isError).toBe(true);
  expect(text(wrongLogin)).toContain("logins for linear.app: linear");

  const uncovered = await cu.run(
    {
      tool: "fill_login",
      args: { login: "github", field: "password", ref: "p1:2" },
    },
    BACKGROUND_CONTEXT,
  );
  expect(uncovered.isError).toBe(true);
  expect(text(uncovered)).toContain("No login of this bot covers evil.example");
  expect(reads).toBe(0);
});

test("fill_login types secrets via browser_type, scrubs outputs, and blocks screenshots until Chromium restarts", async () => {
  const logins = loginsOf();
  const stored: Array<DesktopFill> = [];
  const fills = fillsOf(stored);
  const guest = scriptedGuest({
    list_windows: [{ windows: [chromiumWindow] }],
    get_browser_state: [
      {
        target_id: "t1",
        tabs: [
          { tab_id: "tab1", url: "https://github.com/login", active: true },
        ],
      },
    ],
    browser_type: [{ effect: "confirmed" }],
    get_window_state: [
      { snapshot_id: "s2", tree_markdown: 'entry value=s3cr3t"pass' },
    ],
    get_desktop_state: [{ desktop: "ok" }],
  });

  const cu = createComputerUse(guest.shell, { logins, fills });

  const filled = await cu.run(
    {
      tool: "fill_login",
      args: { login: "github", field: "password", ref: "p1:2" },
    },
    BACKGROUND_CONTEXT,
  );

  expect(filled.isError).toBe(false);
  expect(text(filled)).toBe("filled password of login github on github.com");
  expect(text(filled)).not.toContain("s3cr3t");
  expect(logins.uses).toEqual([
    { name: "github", host: "github.com", field: "password", error: null },
  ]);
  expect(
    guest.calls.find((each) => each.tool === "browser_type")?.args,
  ).toEqual({
    session: "crumble-desktop",
    target_id: "t1",
    tab_id: "tab1",
    ref: "p1:2",
    text: 's3cr3t"pass',
    replace: true,
  });
  expect(stored).toHaveLength(1);

  const inspected = await cu.run(
    { tool: "get_window_state" },
    BACKGROUND_CONTEXT,
  );
  expect(text(inspected)).not.toContain("s3cr3t");
  expect(text(inspected)).toContain("[login github password]");

  const blockedShot = await cu.run(
    { tool: "get_window_state", screenshot: true },
    BACKGROUND_CONTEXT,
  );
  expect(blockedShot.isError).toBe(true);
  expect(text(blockedShot)).toContain("REFUSED:");
  expect(image(blockedShot)).toBeUndefined();

  const blockedDesktop = await cu.run(
    { tool: "get_desktop_state" },
    BACKGROUND_CONTEXT,
  );
  expect(blockedDesktop.isError).toBe(true);
  expect(text(blockedDesktop)).toContain("REFUSED:");

  const freshInstance = createComputerUse(guest.shell, { logins, fills });
  const stillBlocked = await freshInstance.run(
    { tool: "get_window_state", screenshot: true },
    BACKGROUND_CONTEXT,
  );
  expect(stillBlocked.isError).toBe(true);

  guest.state.processStart = "Thu Oct 30 12:00:00 2026";
  const allowedAfterRestart = await freshInstance.run(
    { tool: "get_window_state", screenshot: true },
    BACKGROUND_CONTEXT,
  );
  expect(allowedAfterRestart.isError).toBe(false);
  expect(image(allowedAfterRestart)?.type).toBe("image");
});

test("a desktop turn starts the desktop and keeps it awake until released, and lets it sleep when the start fails", async () => {
  const events: Array<string> = [];
  let fail = false;
  const access: DesktopAccess = {
    keepAwake: () => {
      events.push("awake");

      return () => events.push("asleep");
    },
    start: async () => {
      events.push("start");

      if (fail) {
        throw new Error("no desktop image");
      }
    },
  };

  const turn = await beginDesktopTurn(access, BACKGROUND_CONTEXT);
  expect(events).toEqual(["awake", "start"]);
  if ("release" in turn) {
    turn.release();
  }
  expect(events).toEqual(["awake", "start", "asleep"]);

  fail = true;
  events.length = 0;
  await expect(beginDesktopTurn(access, BACKGROUND_CONTEXT)).rejects.toThrow(
    "no desktop image",
  );
  expect(events).toEqual(["awake", "start", "asleep"]);
});

test("a fresh computer use sharing the gate refuses its first action after the owner took and handed back control", async () => {
  let changes = 3;
  const gate: ControlGate = {
    untilBot: async () => ({
      holder: "bot",
      changes,
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  };
  const guest = scriptedGuest({ click: [{ effect: "confirmed" }] });

  expect(
    (
      await createComputerUse(guest.shell, { gate }).run(
        { tool: "click", args: { element_token: "s1:1" } },
        BACKGROUND_CONTEXT,
      )
    ).isError,
  ).toBe(false);

  changes = 5;
  const blocked = await createComputerUse(guest.shell, { gate }).run(
    { tool: "click", args: { element_token: "s1:1" } },
    BACKGROUND_CONTEXT,
  );

  expect(blocked.isError).toBe(true);
  expect(text(blocked)).toContain("Capture before acting");
  expect(guest.calls.map((each) => each.tool)).toEqual(["click"]);
});

test("computer use does nothing when the owner keeps control past the gate's limit", async () => {
  const guest = scriptedGuest({ list_windows: [{ windows: [] }] });
  const result = await createComputerUse(guest.shell, {
    gate: { untilBot: async () => undefined },
  }).run({ tool: "list_windows" }, BACKGROUND_CONTEXT);

  expect(result.isError).toBe(true);
  expect(text(result)).toContain("The owner still has control");
  expect(guest.calls).toEqual([]);
});

test("a desktop start cancelled with the call is not reported as a failed start", async () => {
  const guest = scriptedGuest({});
  const abort = new AbortController();
  const tool = computerUseTool({
    begin: async () => {
      abort.abort();
      throw new Error("interrupted");
    },
  }) as ToolRegistration;

  await expect(
    tool.execute(
      { tool: "list_windows" },
      { env: guest.shell, conversationId: 1 } as unknown as Parameters<
        ToolRegistration["execute"]
      >[1],
      { ...BACKGROUND_CONTEXT, abortSignal: abort.signal },
    ),
  ).rejects.toThrow("interrupted");
  expect(guest.calls).toEqual([]);
});

type ToolApi = Parameters<ToolRegistration["execute"]>[1];

const apiOf = (env: unknown, conversationId: number) =>
  ({ env, conversationId }) as unknown as ToolApi;

test("one bot's computer_use calls from different conversations run one at a time, a multi-step call included", async () => {
  const guest = scriptedGuest({
    click: [{ message: "The session has ended" }, { effect: "confirmed" }],
    list_windows: [{ windows: [] }],
  });
  let resume = () => {};
  const paused = new Promise<void>((resolve) => (resume = resolve));
  let pausedOnce = false;
  const shell = {
    ...guest.shell,
    exec: async (...args: Parameters<typeof guest.shell.exec>) => {
      if (!pausedOnce && String(args[0]).includes("cua-driver call click")) {
        pausedOnce = true;
        await paused;
      }

      return guest.shell.exec(...args);
    },
  };
  const lockFor = desktopLocks();
  const tool = (lock = lockFor("bot-1")) =>
    computerUseTool({ lock }) as ToolRegistration;

  const chat = tool().execute(
    { tool: "click", args: { element_token: "s1:1" } },
    apiOf(shell, 1),
    BACKGROUND_CONTEXT,
  );
  const automation = tool().execute(
    { tool: "list_windows" },
    apiOf(shell, 2),
    BACKGROUND_CONTEXT,
  );
  const otherBot = tool(lockFor("bot-2")).execute(
    { tool: "list_windows" },
    apiOf(guest.shell, 3),
    BACKGROUND_CONTEXT,
  );

  await otherBot;
  expect(guest.calls.map((each) => each.tool)).toEqual(["list_windows"]);

  resume();
  await Promise.all([chat, automation]);

  expect(guest.calls.map((each) => each.tool)).toEqual([
    "list_windows",
    "click",
    "start_session",
    "click",
    "list_windows",
  ]);
});

test("a computer_use call cancelled while it waits for the desktop gives up its place, and the desktop stays usable", async () => {
  const guest = scriptedGuest({ list_windows: [{ windows: [] }] });
  const lock = desktopLocks()("bot-1");
  const tool = computerUseTool({ lock }) as ToolRegistration;
  const holder = await lock(BACKGROUND_CONTEXT);
  const abort = new AbortController();

  const cancelled = tool.execute(
    { tool: "list_windows" },
    apiOf(guest.shell, 1),
    { ...BACKGROUND_CONTEXT, abortSignal: abort.signal },
  );
  const waiting = tool.execute(
    { tool: "list_windows" },
    apiOf(guest.shell, 2),
    BACKGROUND_CONTEXT,
  );

  abort.abort(new Error("stopped by the owner"));
  await expect(cancelled).rejects.toThrow("stopped by the owner");
  expect(guest.calls).toEqual([]);

  holder();
  expect((await waiting).isError).toBe(false);
  expect(guest.calls.map((each) => each.tool)).toEqual(["list_windows"]);

  expect(
    (
      await tool.execute(
        { tool: "list_windows" },
        apiOf(guest.shell, 1),
        BACKGROUND_CONTEXT,
      )
    ).isError,
  ).toBe(false);
});
