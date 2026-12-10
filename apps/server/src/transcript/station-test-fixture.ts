import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { stationTools } from "@crumble/server/jobs/station-tools";
import { readTranscript } from "@crumble/server/transcript/transcript";

export async function stationTranscript() {
  const model = { provider: "soma", model: "station-test" };
  const models = createModels();
  const faux = fauxProvider({
    provider: model.provider,
    models: [{ id: model.model }],
  });
  let id = "";
  const extension = stationTools(
    "bot",
    {
      reporter: async () => undefined,
      start: async (input) => {
        id = input.id;
        return { id, status: "running" };
      },
      status: async () => ({ id, status: "running" }),
      stop: async () => ({ id, status: "stopped" }),
      answer: async () => ({}),
    },
    model,
  );
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("coding_job", {
        action: "start",
        owner: "crumble-project",
        repo: "bot",
        prompt: "Fix the parser",
      }),
      { stopReason: "toolUse" },
    ),
    () =>
      fauxAssistantMessage(
        fauxToolCall("coding_job", { action: "status", id }),
        { stopReason: "toolUse" },
      ),
    fauxAssistantMessage("Started the parser fix"),
  ]);
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(extension);
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    await root.configure(
      {
        model: { provider: model.provider, modelId: model.model },
        tools: extension.tools ?? [],
      },
      BACKGROUND_CONTEXT,
    );
    const submission = await root.submit(
      { type: "input", content: "Fix the parser" },
      BACKGROUND_CONTEXT,
    );
    harness.resume();
    await submission.wait(BACKGROUND_CONTEXT);
    const page = await readTranscript(harness, "bot");
    return {
      id,
      messages: page.messages.map((message) => ({
        ...message,
        replyReferences: [],
      })),
    };
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}
