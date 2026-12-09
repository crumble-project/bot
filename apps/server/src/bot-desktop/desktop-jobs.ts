import { defineExtension } from "@earendil-works/pi-durable";
import { computerUseTool } from "./computer-use";
import type { DesktopFills } from "./computer-use-login";
import type { DesktopControlAccess } from "./desktop-control";
import { jobLoginSection, loginExtension, loginFill } from "../logins/logins";
import type { LoginsAccess } from "../logins/logins";
import { JOB_KINDS } from "../shared/job-kinds";
import type { CrumblePlugin } from "../plugins/plugins";
import type { Workspaces } from "../workspaces/workspace";
import { workspaceNotesSection } from "../jobs/workspace-notes";
import { usesDesktop } from "../contract/tools";

type ComputerUseTool = ReturnType<typeof computerUseTool>;

export type DesktopLogins = {
  access: LoginsAccess;
  fills: (agentId: string) => DesktopFills;
};

export const desktopPlugin = (
  workspaces: Workspaces | undefined,
  control: DesktopControlAccess,
  logins: DesktopLogins,
): CrumblePlugin => {
  const tools = new Map<string, ComputerUseTool>();

  const toolFor = (agentId: string) => {
    let tool = tools.get(agentId);

    if (!tool) {
      tool = computerUseTool({
        gateFor: () => ({
          untilBot: (context) => control.untilBot(agentId, context),
        }),
        logins: loginFill(logins.access, agentId),
        fills: logins.fills(agentId),
      });
      tools.set(agentId, tool);
    }

    return tool;
  };

  return {
    id: "desktop",
    jobKinds: workspaces?.desktop
      ? [
          {
            kind: JOB_KINDS.desktop.kind,
            enabled: usesDesktop,
            extensions: (agent) => ({
              chat: [loginExtension(agent.id, logins.access)],
              job: [
                defineExtension({
                  name: JOB_KINDS.desktop.extension,
                  tools: [toolFor(agent.id)],
                  sections: [
                    workspaceNotesSection(false),
                    {
                      key: "desktop_logins",
                      render: async () =>
                        jobLoginSection(logins.access.list(agent.id)),
                    },
                  ],
                }),
              ],
            }),
          },
        ]
      : [],
  };
};
