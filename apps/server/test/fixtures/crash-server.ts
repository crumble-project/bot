import { createModels } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Store } from "../support/store";
import { AxonAgentRuntime } from "../../src/axon/axon-agent-runtime";
import { resolveRealAxonBin } from "../support/axon-bin";
import { standaloneBots } from "../../src/bots/bots-test-support";
import { runtimeCallbacks } from "../support/runtime-callbacks";

const dir = process.env["BOT_CRASH_DIR"];

if (!dir) {
  throw new Error("BOT_CRASH_DIR is required");
}

const faux = fauxProvider({
  provider: "faux",
  models: [{ id: "crash-model" }],
});

faux.setResponses([() => new Promise<AssistantMessage>(() => {})]);

const models = createModels();

models.setProvider(faux.provider);

const store = new Store(dir);

const agent = store.createAgent(
  {
    name: "Crash",
    description: "",
    instructions: "",
    provider: "faux",
    model: "crash-model",
    enabled: true,
    tools: [],
    mcpServers: [],
    delegates: [],
  },
  "00000000-0000-4000-8000-000000000301",
);

const runtime = new AxonAgentRuntime(dir, runtimeCallbacks({ models }), {
  axonBin: resolveRealAxonBin().axonBin,
  cwd: dir,
});
const service = standaloneBots(store, runtime);
const conversation = await service.chat(agent.id);

const execution = await service.send(
  conversation.id,
  "recover this",
  "00000000-0000-4000-8000-000000000302",
);

process.stdout.write(
  JSON.stringify({
    agentId: agent.id,
    conversationId: conversation.id,
    executionId: execution.id,
  }) + "\n",
);

setInterval(() => {}, 1000);
