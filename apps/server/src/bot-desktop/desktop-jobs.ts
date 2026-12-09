import { defineExtension } from "@earendil-works/pi-durable";
import type { PromptSection } from "@earendil-works/pi-durable";
import { computerUseTool } from "./computer-use";
import type { DesktopFills } from "./computer-use-login";
import type { DesktopControlAccess } from "./desktop-control";
import type { Agent } from "../contract/agents";
import { jobLoginSection, loginExtension, loginFill } from "../logins/logins";
import type { LoginsAccess } from "../logins/logins";
import { defineJobKind, modelRef } from "../jobs/jobs";
import type { JobExtensions, JobKind } from "../jobs/jobs";
import { JOB_KINDS } from "../shared/job-kinds";
import type { CrumblePlugin } from "../plugins/plugins";
import type { Workspaces } from "../workspaces/workspace";
import { workspaceNotesSection } from "../jobs/workspace-notes";
import { usesDesktop } from "../contract/tools";

const DESKTOP_JOBS = {
  description:
    "Run desktop jobs: background agents that operate your bot desktop, a Linux desktop with Chromium and other apps in your workspace, with mouse and keyboard. " +
    "Use them for anything that needs a screen: websites without an API, forms, logged-in accounts, and desktop apps such as the file manager or an app installed in the workspace. Browser logins and files persist between jobs. " +
    "Actions: start (name, message: the task and what only you know about it; the job already sees your standing instructions, memory, skills, and the latest messages of this chat), send (name, message; followUp: true queues it after the current answer instead of steering), stop (name: aborts its current work), status (name, or all jobs without one). " +
    "One desktop job works at a time; others wait. Starting a job or sending it a message ends your turn, and the owner sees the job as a card, so write anything else the owner needs before the call and do not describe the job. " +
    "A job asks when it needs the owner, such as for a login or a payment; pass the owner's answer on with send. To check or continue a job's work, send to that job: a new job starts from nothing and does everything again. Ask the owner before retrying anything that submits, buys, or sends. Jobs keep working after your turn ends; their final answer arrives later as a message from the job. Do not wait or poll for it. " +
    "Desktop jobs share your workspace, localhost included: to test a web app you or a coding job serve, give the desktop job its URL and what to check. If the app does not load, start its server again yourself or have the coding job that owns it do so.",
  instructions: [
    "You are a desktop job for another bot. You operate a Linux XFCE desktop with Chromium, Files (Thunar), a terminal, and any other installed app; windows open maximized. Files live in /workspace; Chromium downloads to /workspace/Downloads.",
    "Use the computer_use tool to call native cua-driver tools directly (pass the tool name in `tool` and its JSON object in `args`, or call `list_tools` / `describe` to inspect available tools and schemas).",
    "Start with `list_windows` and `get_window_state` (or `get_browser_state` / `browser_navigate` for Chromium web pages), and launch apps with `launch_app` (`list_apps` lists installed apps). Set `screenshot: true` when you need to see the screen.",
    "Apps the bot or its coding jobs serve open at their localhost URL. If such a page does not load, report that its server is not running instead of testing further.",
    "When an action's effect is unverifiable, check the screen or window state before relying on it; verify that boxes and choices are set before submitting a form.",
    "If something is the owner's to do or decide (a login, a captcha, a payment, a choice the task didn't settle), stop and say exactly what you need instead of guessing.",
    "You can't send images: when the owner wants to see something, leave it on screen and say so in your report, and the bot shows the owner a screenshot.",
    "Finish with a short report: what you did, what you saw, and what is left. When testing, list each check as passed or failed with what you saw, quoting error messages exactly.",
  ].join(" "),
};

type ComputerUseTool = ReturnType<typeof computerUseTool>;

export type DesktopLogins = {
  access: LoginsAccess;
  fills: (agentId: string) => DesktopFills;
};

type DesktopJobs = {
  desktop: JobKind;
  tools: Map<string, ComputerUseTool>;
  control: DesktopControlAccess;
  logins: DesktopLogins;
};

function toolFor(jobs: DesktopJobs, agentId: string) {
  const { control, logins } = jobs;
  let tool = jobs.tools.get(agentId);

  if (!tool) {
    tool = computerUseTool({
      gateFor: () => ({
        untilBot: (context) => control.untilBot(agentId, context),
      }),
      logins: loginFill(logins.access, agentId),
      fills: logins.fills(agentId),
    });
    jobs.tools.set(agentId, tool);
  }

  return tool;
}

function desktopExtensions(
  jobs: DesktopJobs,
  agent: Pick<Agent, "id" | "desktopModel">,
): JobExtensions {
  const { desktop, logins } = jobs;

  const job = defineExtension({
    name: JOB_KINDS.desktop.extension,
    tools: [toolFor(jobs, agent.id)],
    sections: [
      workspaceNotesSection(desktop.isJob, false),
      {
        key: "desktop_logins",
        render: async (input, context) =>
          (await desktop.isJob(input.read, input.conversationId, context))
            ? jobLoginSection(logins.access.list(agent.id))
            : undefined,
      } satisfies PromptSection,
    ],
  });

  const extensions = desktop.extensions({
    agentId: agent.id,
    job,
    ...DESKTOP_JOBS,
    ...(agent.desktopModel && { model: modelRef(agent.desktopModel) }),
  });

  return {
    ...extensions,
    chat: [...extensions.chat, loginExtension(agent.id, logins.access)],
  };
}

export const desktopPlugin = (
  workspaces: Workspaces | undefined,
  control: DesktopControlAccess,
  logins: DesktopLogins,
): CrumblePlugin => {
  const desktop = defineJobKind(JOB_KINDS.desktop);

  const jobs: DesktopJobs = {
    desktop,
    tools: new Map(),
    control,
    logins,
  };

  return {
    id: "desktop",
    jobKinds: workspaces?.desktop
      ? [
          {
            kind: desktop.kind,
            enabled: usesDesktop,
            extensions: (agent) => desktopExtensions(jobs, agent),
            env: (agentId, target, context) =>
              desktop.env(workspaces, agentId, target, context),
            onAnswer: desktop.onAnswer,
            onChange: desktop.onChange,
          },
        ]
      : [],
  };
};
