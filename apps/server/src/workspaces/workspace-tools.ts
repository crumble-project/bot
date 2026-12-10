import { defineExtension } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Effect, Layer } from "effect";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import {
  credentialsAccess,
  credentialExtension,
} from "../credentials/credentials";
import { loginExtension, loginsAccess } from "../logins/logins";
import { runnerOf } from "../shared/runner";
import type { CoreServices } from "../app/core-layer";
import { BotWorkspaces } from "./workspace";
import { chatWorkspaceSection } from "./workspace-notes";

export const workspaceTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const workspaces = yield* BotWorkspaces;
    if (!workspaces) {
      return;
    }
    const run = runnerOf(yield* Effect.context<CoreServices>());
    const credentials = credentialsAccess(run);
    const logins = loginsAccess(run);

    yield* (yield* BotExtensions).register(
      ExtensionPosition.workspace,
      (agent) => [
        CodingTools,
        defineExtension({
          name: "workspace",
          sections: [
            chatWorkspaceSection(() => workspaces.running(agent.id)),
            {
              key: "shell_credentials",
              render: async () => credentials.workspaceSection(agent.id),
            },
          ],
        }),
        credentialExtension(agent.id, credentials),
        ...(workspaces.desktop ? [loginExtension(agent.id, logins)] : []),
      ],
    );
  }),
);
