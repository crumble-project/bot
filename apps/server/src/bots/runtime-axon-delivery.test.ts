import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { scriptedGuest } from "../../test/fixtures/scripted-guest";
import { LOCAL_AXON_BIN } from "../../test/support/local-axon-guest";
import { agentRuntime, closeAgentRuntimes } from "../../test/support/runtime";
import { Store } from "../../test/support/store";
import { computerUseTool } from "../bot-desktop/computer-use";
import type { DesktopFills } from "../bot-desktop/computer-use-login";
import { desktopScreenshotExtension } from "../bot-desktop/desktop-screenshot";
import type { ScreenshotWorkspaces } from "../bot-desktop/desktop-screenshot";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import {
  COMPUTER_USE_TOOL_NAME,
  DESKTOP_SCREENSHOT_TOOL_NAME,
  SEND_FILE_TOOL,
} from "../contract/tools";
import { Library } from "../files/library";
import { sendFileExtension } from "../files/send-file";
import type { InputOrigin } from "../transcript/origins";
import type { RuntimeCallbacks } from "./runtime";

const axonTest = existsSync(LOCAL_AXON_BIN) ? test : test.skip;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

const directories: Array<string> = [];
const stores: Array<Store> = [];

afterEach(async () => {
  await closeAgentRuntimes();
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const call = (id: string, name: string, args: JsonValue = {}) => ({
  blocks: [{ type: "tool_call", call_id: id, name, args }],
});
const text = (value: string) => ({ blocks: [{ type: "text", text: value }] });

const noFills: DesktopFills = { list: async () => [], add: async () => {} };

function desktop(running: boolean) {
  const guest = scriptedGuest({
    list_windows: [
      {
        windows: [
          { pid: 7, window_id: 101, app_name: "Chromium", title: "Home" },
        ],
      },
    ],
  });
  const workspaces: ScreenshotWorkspaces = {
    desktop: true,
    desktopRunning: () => running,
    keepAwake: () => () => {},
    env: () => guest.shell,
  };

  return workspaces;
}

function setup(options: {
  replies: Array<JsonValue>;
  workspace?: boolean;
  desktopRunning?: boolean;
  computerUse?: ExecutionEnv;
}) {
  const directory = mkdtempSync(join(tmpdir(), "crumble-axon-delivery-"));
  directories.push(directory);
  const dataDir = join(directory, "data");
  const workspace = join(directory, "workspace");
  mkdirSync(workspace);
  const store = new Store(join(directory, "account"));
  stores.push(store);
  const created = store.createAgent({
    name: "Ada",
    description: "",
    instructions: "",
    provider: "faux",
    model: "test",
    tools: [],
    mcpServers: [],
    delegates: [],
  });
  const agent: Agent = {
    ...agentInput.parse({ name: "Ada" }),
    avatar: defaultAvatarDefinition("ada"),
    memory: "",
    id: created.id,
    provider: "faux" as never,
    model: "test",
    createdAt: "",
    updatedAt: "",
  };
  const library = store.run(Library);
  const uploads: Array<string> = [];
  const counted: Library["Service"] = {
    ...library,
    upload: (ref, input) => {
      uploads.push(input.name);
      return library.upload(ref, input);
    },
  };
  const env =
    options.computerUse ??
    new NodeExecutionEnv({
      cwd: workspace,
      shellEnv: { HOME: workspace },
    });
  const workspaces = desktop(options.desktopRunning ?? true);
  const settings = new Map<string, JsonValue>();
  const models = createModels();
  models.setProvider(
    fauxProvider({ provider: "faux", models: [{ id: "test" }] }).provider,
  );
  const callbacks: Partial<RuntimeCallbacks> = {
    models,
    extensions: (current) => [
      sendFileExtension(current.id, counted),
      desktopScreenshotExtension(current.id, workspaces, noFills),
      ...(options.computerUse
        ? [
            defineExtension({
              name: "desktop-tools",
              tools: [computerUseTool()],
            }),
          ]
        : []),
    ],
    ...(options.workspace !== false && { env: () => env }),
    axon: {
      bin: LOCAL_AXON_BIN,
      agents: new Set([agent.id]),
      settings: {
        get: async (key) => settings.get(key),
        set: async (key, value) => {
          settings.set(key, value);
        },
      },
      scriptedModel: () => ({ replies: options.replies }),
    },
  };

  return {
    agent,
    dataDir,
    workspace,
    uploads,
    library,
    open: () => agentRuntime(callbacks, { dataDir }),
  };
}

function sessionLog(dataDir: string, agentId: string) {
  const root = join(dataDir, "axon", agentId, "sessions");

  return readdirSync(root, { recursive: true })
    .filter((name) => typeof name === "string" && name.endsWith(".jsonl"))
    .map((name) => readFileSync(join(root, String(name)), "utf8"))
    .join("\n");
}

const results = (
  messages: Awaited<
    ReturnType<ReturnType<typeof agentRuntime>["snapshot"]>
  >["messages"],
  name: string,
) =>
  messages.filter(
    (message) => message.role === "toolResult" && message.toolName === name,
  );

axonTest(
  "an Axon turn's sent file and desktop screenshot show in the chat and survive a restart",
  async () => {
    const f = setup({
      replies: [
        call("f1", SEND_FILE_TOOL, { path: "report.txt", caption: "Q3" }),
        call("s1", DESKTOP_SCREENSHOT_TOOL_NAME),
        text("Here is the report and the desktop."),
      ],
    });
    await Bun.write(join(f.workspace, "report.txt"), "quarterly numbers");
    const runtime = f.open();
    const conversation = await runtime.openChat(f.agent);

    const submissionId = await runtime.submit(
      f.agent,
      conversation,
      "Send me the report and show me the desktop.",
      "request-deliver",
    );

    expect((await runtime.wait(submissionId, f.agent)).status).toBe("done");
    expect(await runtime.response(f.agent, conversation, submissionId)).toEqual(
      ["Here is the report and the desktop."],
    );

    const check = async (current: ReturnType<typeof agentRuntime>) => {
      const { messages } = await current.snapshot(f.agent, conversation);
      const sent = results(messages, SEND_FILE_TOOL);
      const shown = results(messages, DESKTOP_SCREENSHOT_TOOL_NAME);

      expect(sent).toHaveLength(1);
      expect(sent[0]?.isError).toBe(false);
      expect(sent[0]?.toolDetails).toMatchObject({
        name: "report.txt",
        caption: "Q3",
      });
      expect(shown).toHaveLength(1);
      expect(shown[0]?.toolDetails).toEqual({
        mimeType: "image/jpeg",
        size: 4,
      });
      expect(JSON.stringify(shown[0]?.blocks)).not.toContain(JPEG);
      expect(messages.at(-1)?.content).toBe(
        "Here is the report and the desktop.",
      );

      const image = await current.attachment(f.agent, shown[0]!.entryId, 0);
      expect(image.mimeType).toBe("image/jpeg");
      expect(image.data.toString("base64")).toBe(JPEG);

      const { id } = sent[0]!.toolDetails as { id: string };
      const download = await Effect.runPromise(
        f.library.download({ kind: "bot", agentId: f.agent.id }, id),
      );
      expect(await new Response(download.body).text()).toBe(
        "quarterly numbers",
      );
    };

    await check(runtime);
    await closeAgentRuntimes();
    await check(f.open());
    expect(f.uploads).toEqual(["report.txt"]);
  },
);

axonTest(
  "without a workspace, Axon is not offered send_file and nothing is delivered",
  async () => {
    const f = setup({
      workspace: false,
      replies: [
        call("f1", SEND_FILE_TOOL, { path: "report.txt" }),
        text("I can't send files here."),
      ],
    });
    const runtime = f.open();
    const conversation = await runtime.openChat(f.agent);

    const submissionId = await runtime.submit(
      f.agent,
      conversation,
      "Send me the report.",
      "request-no-workspace",
    );

    expect((await runtime.wait(submissionId, f.agent)).status).toBe("done");
    const { messages } = await runtime.snapshot(f.agent, conversation);
    expect(results(messages, SEND_FILE_TOOL)).toEqual([]);
    expect(f.uploads).toEqual([]);
    expect(sessionLog(f.dataDir, f.agent.id)).toContain(
      "Tool send_file not found",
    );
    expect(messages.at(-1)?.content).toBe("I can't send files here.");
  },
);

axonTest(
  "a refused screenshot reaches the model as an error and shows nothing to the owner",
  async () => {
    const f = setup({
      desktopRunning: false,
      replies: [
        call("s1", DESKTOP_SCREENSHOT_TOOL_NAME),
        text("The desktop isn't running."),
      ],
    });
    const runtime = f.open();
    const conversation = await runtime.openChat(f.agent);

    const submissionId = await runtime.submit(
      f.agent,
      conversation,
      "Show me the desktop.",
      "request-refused",
    );

    expect((await runtime.wait(submissionId, f.agent)).status).toBe("done");
    const { messages } = await runtime.snapshot(f.agent, conversation);
    expect(results(messages, DESKTOP_SCREENSHOT_TOOL_NAME)).toEqual([]);
    expect(sessionLog(f.dataDir, f.agent.id)).toContain(
      "The bot desktop is not running",
    );
    expect(messages.at(-1)?.content).toBe("The desktop isn't running.");
  },
);

axonTest(
  "computer_use runs on the owner's Axon turns only, never on an event's or an automation's",
  async () => {
    const guest = scriptedGuest({ list_windows: [{ windows: [] }] });
    const f = setup({
      computerUse: guest.shell as ExecutionEnv,
      replies: [
        call("c1", COMPUTER_USE_TOOL_NAME, { tool: "list_windows" }),
        text("Done."),
      ],
    });
    const runtime = f.open();
    const conversation = await runtime.openChat(f.agent);
    const turn = async (requestId: string, origin: InputOrigin) => {
      const submissionId = await runtime.submit(
        f.agent,
        conversation,
        "List the desktop windows.",
        requestId,
        { origin },
      );

      expect((await runtime.wait(submissionId, f.agent)).status).toBe("done");
    };

    await turn("request-event", {
      kind: "event",
      name: "Inbox",
      source: "mail",
    });
    await turn("request-task", { kind: "task", name: "Morning check" });
    expect(guest.calls).toEqual([]);
    expect(
      sessionLog(f.dataDir, f.agent.id).split("Tool computer_use not found"),
    ).toHaveLength(3);

    await turn("request-owner", { kind: "owner" });
    expect(guest.calls.map((each) => each.tool)).toEqual(["list_windows"]);
  },
);
