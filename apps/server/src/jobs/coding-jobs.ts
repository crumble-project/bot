import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  SKILL_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from "../contract/tools";
import { WORKSPACE_PATH } from "../../workspace-image/guest";
import { agentTools } from "./jobs";
import type { JobSpec } from "./jobs";

const JOB_TOOLS = new Set([
  ...(CodingTools.tools ?? []).map((tool) => tool.name),
  SKILL_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
]);

export const codingJobs: JobSpec = {
  kind: "coding",
  description: [
    `Run coding jobs: background agents with their own read, write, edit, and bash in your workspace (${WORKSPACE_PATH}).`,
    "Do coding work yourself with those tools. Start a job only for work that runs beside you: several tasks at once, or a task that would block this chat for long.",
    "Actions: start (name: lowercase letters, digits, and hyphens; message: the whole task, since the job sees your standing instructions, memory, and skills but not this chat), send (name, message; followUp: true queues it after the current answer instead of steering), stop (name: aborts its current work), status (name, or all jobs without one).",
    "Jobs keep working after your turn ends. Each answer arrives later as a message from the job; then tell the owner the outcome. Do not wait or poll for it.",
  ].join(" "),
  instructions: (name) =>
    [
      `You are the coding job "${name}" of the bot described above, not the bot itself. Do the task you are given with your read, write, edit, and bash tools in ${WORKSPACE_PATH}, a persistent workspace the bot and its earlier jobs also use.`,
      "You cannot ask anyone a question. Work from the task, the repository's own instructions, and your skills. When only the owner can decide something, finish what does not depend on it and say what you need in your report.",
      "Verify your work by running it. Finish with a short report: what you did, what you verified, and what is left.",
    ].join(" "),
  tools: (agent) => agentTools(agent, JOB_TOOLS),
};
