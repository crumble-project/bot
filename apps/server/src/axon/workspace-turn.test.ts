import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test } from "bun:test";
import { agentInput } from "../contract/agents";
import type { Agent } from "../contract/agents";
import { defaultAvatarDefinition } from "../contract/avatar";
import { agentRuntime } from "../../test/support/runtime";
import {
  LOCAL_AXON_BIN,
  localAxonGuest,
} from "../../test/support/local-axon-guest";
import { startGuestRelay } from "./guest-relay";
import type { GuestRelay } from "./guest-relay";

const axonTest = existsSync(LOCAL_AXON_BIN) ? test : test.skip;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  // Last in, first out: the runtime closes before its data directory goes.
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const makeAgent = (): Agent => ({
  ...agentInput.omit({ desktopModel: true }).parse({ name: "Ada" }),
  avatar: defaultAvatarDefinition("ada"),
  memory: "",
  id: crypto.randomUUID(),
  provider: "faux" as never,
  model: "test",
  createdAt: "",
  updatedAt: "",
});

const bashCall = (id: string, command: string) => ({
  blocks: [{ type: "tool_call", call_id: id, name: "bash", args: { command } }],
});

axonTest(
  "an Axon turn runs workspace tools in the bot's own workspace without server secrets",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "crumble-axon-workspace-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const workspaceOf = (agentId: string) => {
      const directory = join(root, "workspaces", agentId);
      mkdirSync(directory, { recursive: true });
      return directory;
    };
    const opened: Array<string> = [];
    const open = localAxonGuest(workspaceOf, { CRUMBLE_PLACEHOLDER: "ph" });
    const relay: GuestRelay = await startGuestRelay(async (agentId) => {
      opened.push(agentId);
      return open(agentId);
    });
    cleanups.push(() => relay.close());

    process.env["CRUMBLE_TEST_SERVER_SECRET"] = "server-secret-canary";
    cleanups.push(() => {
      delete process.env["CRUMBLE_TEST_SERVER_SECRET"];
    });

    const agent = makeAgent();
    const other = makeAgent();
    const settings = new Map<string, JsonValue>();
    const faux = fauxProvider({ provider: "faux", models: [{ id: "test" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const runtime = agentRuntime(
      {
        models,
        axon: {
          bin: LOCAL_AXON_BIN,
          agents: new Set([agent.id]),
          settings: {
            get: async (key) => settings.get(key),
            set: async (key, value) => {
              settings.set(key, value);
            },
          },
          scriptedModel: () => ({
            replies: [
              bashCall(
                "w1",
                "echo from-axon > note.txt && pwd && env | sort && ls ..",
              ),
              { blocks: [{ type: "text", text: "Wrote the note." }] },
            ],
          }),
          guest: async (agentId) => relay.grant(agentId),
        },
      },
      { dataDir: join(root, "data") },
    );
    cleanups.push(() => runtime.close());

    const conversation = await runtime.openChat(agent);
    const submissionId = await runtime.submit(
      agent,
      conversation,
      "Leave a note in your workspace",
      "request-workspace",
    );
    const settled = await runtime.wait(submissionId, agent);

    expect(settled.status).toBe("done");
    expect(opened).toEqual([agent.id]);
    expect(readFileSync(join(workspaceOf(agent.id), "note.txt"), "utf8")).toBe(
      "from-axon\n",
    );
    expect(existsSync(join(workspaceOf(other.id), "note.txt"))).toBe(false);
    expect(await runtime.response(agent, conversation, submissionId)).toEqual([
      "Wrote the note.",
    ]);

    const log = readAxonLogs(join(root, "data", "axon", agent.id));
    expect(log).toContain(workspaceOf(agent.id));
    expect(log).toContain("CRUMBLE_PLACEHOLDER=ph");
    expect(log).not.toContain("server-secret-canary");
    expect(log).not.toContain("AXON_HOME=");
  },
);

function readAxonLogs(storage: string) {
  const glob = new Bun.Glob("sessions/**/*.jsonl");

  return [...glob.scanSync({ cwd: storage })]
    .map((name) => readFileSync(join(storage, name), "utf8"))
    .join("\n");
}
