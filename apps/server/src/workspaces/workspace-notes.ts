import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { WORKSPACE_PATH } from "../../workspace-image/guest";
import type { BotPromptSection } from "../bot-ports/bot-tools";
import { WORKSPACE_PACKAGES_TOOL } from "../contract/tools";
import type { WorkspaceEnv } from "./workspace-env";
import {
  readWorkspaceSkills,
  workspaceSkillsLocation,
} from "./workspace-skills";

export const WORKSPACE_NOTES_FILE = ".crumble/notes.md";

export const WORKSPACE_NOTES_MAX_BYTES = 4096;

export const WORKSPACE_NOTES_SECTION = "workspace_notes";

export const WORKSPACE_SECTION = "workspace";

const NOTES_PATH = `${WORKSPACE_PATH}/${WORKSPACE_NOTES_FILE}`;

export const SETSID_COMMAND = `setsid <command> > ${WORKSPACE_PATH}/<name>.log 2>&1 < /dev/null &.`;

const CUT_MARKER = `[Cut: the notes are over ${WORKSPACE_NOTES_MAX_BYTES / 1024} KB.]`;

const UPDATE =
  "When you learn something you would otherwise rediscover, such as a tool installed outside the workspace and how to install it again, a command that needs a flag or environment variable, where a clone lives and how to run its checks, or a server left running and its start command, write it in the notes. " +
  `Keep them short and under ${WORKSPACE_NOTES_MAX_BYTES / 1024} KB: replace stale lines instead of adding to them, and never write secrets in them.`;

const USE_NOTES =
  "Use them instead of rediscovering, and fix a line that proves wrong.";

export async function readWorkspaceNotes(
  env: WorkspaceEnv,
  context: Context,
): Promise<string | undefined> {
  const opened = await env.openBinaryReader(
    WORKSPACE_NOTES_FILE,
    undefined,
    context,
  );

  if (!opened.ok) {
    if (opened.error.code === "not_found") {
      return undefined;
    }
    throw opened.error;
  }

  try {
    const bytes = await opened.value.read(
      0,
      WORKSPACE_NOTES_MAX_BYTES + 1,
      context,
    );

    if (!bytes.ok) {
      throw bytes.error;
    }

    if (bytes.value.length <= WORKSPACE_NOTES_MAX_BYTES) {
      const text = new TextDecoder().decode(bytes.value).trim();

      return text || undefined;
    }

    const head = new TextDecoder().decode(
      bytes.value.subarray(0, WORKSPACE_NOTES_MAX_BYTES),
    );

    const lineEnd = head.lastIndexOf("\n");

    return `${(lineEnd > 0 ? head.slice(0, lineEnd) : head).trimEnd()}\n${CUT_MARKER}`;
  } finally {
    await opened.value.close(context);
  }
}

const SERVERS = `To leave a server or other long-running program running, start it in its own session with its output in a log file: ${SETSID_COMMAND}`;

export const SYSTEM = `The workspace runs NixOS, without apt, and the bot's declared packages are on PATH. Install a tool for now with \`nix profile add nixpkgs#<package>\`: tools installed that way, or anywhere else outside ${WORKSPACE_PATH}, stay across restarts but go when the server updates the workspace system.`;

const DECLARE = `To keep a tool, declare it with ${WORKSPACE_PACKAGES_TOOL} instead: the workspace installs your declared packages again whenever it gets a fresh system.`;

export const chatWorkspaceSection = (
  running: () => boolean,
  envOf: () => WorkspaceEnv | undefined,
): BotPromptSection => ({
  key: WORKSPACE_SECTION,
  render: async () => {
    const intro = `You work in your workspace, ${WORKSPACE_PATH}, with read, write, edit, and bash. Its files persist between turns. ${SYSTEM} ${DECLARE} ${SERVERS}`;

    const env = running() ? envOf() : undefined;

    if (!env) {
      return `${intro}\nIts notes are in ${NOTES_PATH}: read them before you work there.\n${workspaceSkillsLocation} The skill list is not loaded while the workspace is unavailable.`;
    }

    const notes = await readWorkspaceNotes(env, BACKGROUND_CONTEXT);

    const skills = await readWorkspaceSkills(env, BACKGROUND_CONTEXT);
    const workspace = notes
      ? `${intro}\nFacts you learned about this workspace, kept in ${NOTES_PATH}. ${USE_NOTES}\n${notes}\n${UPDATE}`
      : `${intro}\nNo notes yet: keep facts about this workspace in ${NOTES_PATH}. ${UPDATE}`;
    return `${workspace}\n\n${skills}`;
  },
});
