import { CodingTools } from "@earendil-works/pi-durable/tools";
import { WEB_EXTRACT_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from "../contract/tools";
import { WORKSPACE_PATH } from "../../workspace-image/guest";
import { SYSTEM } from "../workspaces/workspace-notes";
import { agentTools } from "./jobs";
import type { JobSpec } from "./jobs";

const JOB_TOOLS = new Set([
  ...(CodingTools.tools ?? []).map((tool) => tool.name),
  WEB_SEARCH_TOOL_NAME,
  WEB_EXTRACT_TOOL_NAME,
]);

export const codingJobs: JobSpec = {
  kind: "coding",
  description: [
    `Run coding jobs: background agents with their own read, write, edit, and bash in your workspace (${WORKSPACE_PATH}).`,
    "Keep this chat responsive: delegate multi-step work to a coding job, including API exploration, debugging, and writing or running scripts. Use your own workspace tools for quick, bounded actions, such as reading a known file or making one request to a known API endpoint. If a quick action turns into investigation, hand off the remaining work to a job.",
    "Actions: start (name: lowercase letters, digits, and hyphens; message: the whole task, since the job sees your standing instructions, memory, and skills but not this chat), send (name, message; followUp: true queues it after the current answer instead of steering), stop (name: aborts its current work), status (name, or all jobs without one).",
    "Jobs keep working after your turn ends. Each answer arrives later as a message from the job; then tell the owner the outcome. Do not wait or poll for it.",
  ].join(" "),
  instructions: (name) =>
    [
      `You are the coding job "${name}" of the bot described above, not the bot itself. Do the task you are given with your read, write, edit, and bash tools in ${WORKSPACE_PATH}, a persistent workspace the bot and its earlier jobs also use. ${SYSTEM}`,
      "You cannot ask anyone a question. Work from the task, the repository's own instructions, and your skills. When only the owner can decide something, finish what does not depend on it and say what you need in your report.",
      "Verify your work by running it. Finish with a short report: what you did, what you verified, and what is left.",
    ].join(" "),
  tools: (agent) => agentTools(agent, JOB_TOOLS),
};
