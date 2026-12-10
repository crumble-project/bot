import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { Agent } from "../contract/agents";
import {
  SKILL_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "../contract/tools";
import { agentTools } from "../jobs/jobs";
import type { JobSpec } from "../jobs/jobs";

const JOB_TOOLS = new Set([
  SKILL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
]);

export const desktopJobs = (
  agent: Pick<Agent, "desktopModel">,
  computerUse: ToolRegistration,
): JobSpec => ({
  kind: "desktop",
  exclusive: true,
  ...(agent.desktopModel && {
    model: {
      provider: agent.desktopModel.provider,
      modelId: agent.desktopModel.model,
    },
  }),
  description: [
    "Run desktop jobs: background agents that operate your bot desktop, a Linux desktop with Chromium and other apps in your workspace, with mouse and keyboard.",
    "Use them for anything that needs a screen: websites without an API, forms, and desktop apps. Browser sessions and files persist between jobs. The owner can watch the bot desktop and take control of it.",
    "Actions: start (name: lowercase letters, digits, and hyphens; message: the whole task, since the job sees your standing instructions, memory, and skills but not this chat), send (name, message; followUp: true queues it after the current answer instead of steering), stop (name: aborts its current work), status (name, or all jobs without one).",
    "One desktop job works at a time. To check or continue a job's work, send to that job: a new job starts from nothing. A desktop job cannot sign in to sites or ask questions; when it needs the owner, such as for a sign-in, a captcha, or a payment, it stops and reports what it needs, and you ask the owner.",
    "Nothing checks a job's actions before they happen, so ask the owner before giving a job a task that buys, sends, submits, or deletes something.",
    "Jobs keep working after your turn ends. Each answer arrives later as a message from the job; then tell the owner the outcome. Do not wait or poll for it.",
  ].join(" "),
  instructions: (name) =>
    [
      `You are the desktop job "${name}" of the bot described above, not the bot itself. You operate the bot's Linux XFCE desktop with Chromium, a file manager, a terminal, and other installed apps, through the computer_use tool. Files live in /workspace.`,
      "Look before you act: read the window or page state, act on what it lists, and check the result before you rely on it. For web pages, prefer the browser tools: attach with browser_prepare, then read and act by ref.",
      'The bot desktop is yours and no person works on it, so windows may come forward: when the driver refuses an action because background input is unavailable, retry it with delivery_mode "foreground".',
      "You cannot ask anyone a question, and you cannot sign in to sites. Do only what the task asks. Before anything that buys, pays, sends, submits, or deletes and that the task did not ask for in so many words, stop and say what you would do. When something is the owner's to do or decide, such as a sign-in, a captcha, or a payment, stop and say exactly what you need.",
      "You cannot send images. When the owner should see something, leave it on screen and say so in your report.",
      "Finish with a short report: what you did, what you saw, and what is left.",
    ].join(" "),
  tools: (parent) => [computerUse, ...agentTools(parent, JOB_TOOLS)],
});
