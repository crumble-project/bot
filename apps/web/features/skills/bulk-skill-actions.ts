import type { Bot } from "@/features/bots/api";
import { send } from "@/lib/api";
import { assignSkill, skillPath, botSkillPath } from "./api";

export type SelectableSkill = {
  id: string;
  name: string;
  instructions: string;
  botId: string | null;
  ownerName: string;
};

export type BulkMessage = { id: string; text: string };

export type BulkAction = "delete" | "assign" | "remove";

export const skillLabel = (skill: SelectableSkill) =>
  `${skill.name} (${skill.ownerName})`;

async function assignBot(skill: SelectableSkill, bot: Bot, assigned: boolean) {
  const label = `${skillLabel(skill)} → ${bot.name}`;
  const messages: Array<BulkMessage> = [];

  try {
    const result = await assignSkill(skill.id, bot.id, assigned);

    if (result.skipped) {
      messages.push({
        id: `skipped:${skill.id}:${bot.id}`,
        text: `Skipped ${label}: already in the requested state.`,
      });
    }

    return { failed: false, messages };
  } catch (error) {
    messages.push({
      id: `failed:${skill.id}:${bot.id}`,
      text: `Failed ${label}: ${error instanceof Error ? error.message : String(error)}`,
    });

    return { failed: true, messages };
  }
}

async function assignBots(
  skill: SelectableSkill,
  bots: Array<Bot>,
  assigned: boolean,
  messages: Array<BulkMessage>,
) {
  let next = 0;
  const results: Array<Awaited<ReturnType<typeof assignBot>>> = [];

  const work = async (): Promise<void> => {
    const index = next++;
    const bot = bots[index];

    if (!bot) {
      return;
    }
    results[index] = await assignBot(skill, bot, assigned);

    return work();
  };

  await Promise.all(Array.from({ length: Math.min(4, bots.length) }, work));
  messages.push(...results.flatMap((result) => result.messages));

  return results.some((result) => result.failed);
}

async function deleteSkill(skill: SelectableSkill) {
  await send<"deleteAgentSkill" | "deleteSkill">(
    skill.botId ? botSkillPath(skill.botId, skill.id) : skillPath(skill.id),
    "DELETE",
  );

  return false;
}

export async function applyBulkAction(
  action: BulkAction,
  picked: Array<SelectableSkill>,
  bots: Array<Bot>,
) {
  const failed = new Set<string>();
  const messages: Array<BulkMessage> = [];

  const apply =
    action === "delete"
      ? deleteSkill
      : (skill: SelectableSkill) =>
          assignBots(skill, bots, action === "assign", messages);

  for (const skill of picked) {
    try {
      if (await apply(skill)) {
        failed.add(skill.id);
      }
    } catch (error) {
      failed.add(skill.id);
      messages.push({
        id: `failed:${skill.id}`,
        text: `Failed ${skillLabel(skill)}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  messages.unshift({
    id: "summary",
    text: `${picked.length - failed.size} of ${picked.length} skills processed${failed.size ? `; ${failed.size} failed and remain selected` : ""}.`,
  });

  return { failed, messages };
}
