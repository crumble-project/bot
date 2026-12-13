import { defineExtension } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Effect, Layer } from "effect";
import { BotDeletion } from "../bot-ports/bot-deletion";
import { BotExtensions, ExtensionPosition } from "../bot-ports/bot-extensions";
import {
  credentialsAccess,
  credentialExtension,
} from "../credentials/credentials";
import { logged } from "../shared/app-errors";
import { runnerOf } from "../shared/runner";
import type { CoreServices } from "../app/core-layer";
import { BotWorkspaces } from "./workspace";
import { chatWorkspaceSection } from "./workspace-notes";
import { workspacePackagesExtension } from "./workspace-packages";
import type { WorkspacePackages } from "./workspace-packages";

export const workspaceTools = (packages: WorkspacePackages) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const workspaces = yield* BotWorkspaces;
      if (!workspaces) {
        return;
      }
      const run = runnerOf(yield* Effect.context<CoreServices>());
      const credentials = credentialsAccess(run);

      yield* (yield* BotDeletion).register((agentId) =>
        Effect.succeed(
          Effect.promise(() => packages.remove(agentId)).pipe(
            logged(
              "Removing a deleted bot's declared packages failed",
              agentId,
            ),
          ),
        ),
      );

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
          workspacePackagesExtension(agent.id, packages),
          credentialExtension(agent.id, credentials),
        ],
      );
    }),
  );
