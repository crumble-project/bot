import { defineExtension } from "@earendil-works/pi-durable";
import type { PromptSection } from "@earendil-works/pi-durable";
import { credentialExtension } from "../credentials/credentials";
import type { CredentialsAccess } from "../credentials/credentials";
import type { Agent } from "../contract/agents";
import { JOB_KINDS } from "../shared/job-kinds";
import type { CrumblePlugin, JobExtensions } from "../plugins/plugins";
import type { Workspaces } from "../workspaces/workspace";
import { chatWorkspaceSection, workspaceNotesSection } from "./workspace-notes";
import { BOT_TOOL } from "../contract/tools";

const credentialSection = (
  key: string,
  agentId: string,
  credentials: CredentialsAccess,
): PromptSection => ({
  key,
  render: async () => credentials.workspaceSection(agentId),
});

const codingExtensions = (
  agent: Pick<Agent, "id">,
  workspaces: Workspaces,
  credentials: CredentialsAccess,
): JobExtensions => ({
  chat: [
    defineExtension({
      name: "workspace",
      sections: [
        chatWorkspaceSection(() => workspaces.running(agent.id)),
        credentialSection("shell_credentials", agent.id, credentials),
      ],
    }),
    credentialExtension(agent.id, credentials),
  ],
  job: [
    defineExtension({
      name: JOB_KINDS.coding.extension,
      sections: [
        workspaceNotesSection(true),
        credentialSection("workspace_credentials", agent.id, credentials),
      ],
    }),
  ],
});

export const codingPlugin = (
  workspaces: Workspaces | undefined,
  credentials: CredentialsAccess,
): CrumblePlugin => ({
  id: "coding",
  jobKinds: workspaces
    ? [
        {
          kind: JOB_KINDS.coding.kind,
          enabled: (agent) => agent.tools.includes(BOT_TOOL.coding),
          extensions: (agent) =>
            codingExtensions(agent, workspaces, credentials),
        },
      ]
    : [],
});
