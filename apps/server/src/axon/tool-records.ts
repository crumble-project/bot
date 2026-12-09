import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { TranscriptMessage } from "../transcript/transcript";

const recordSchema = z.object({
  output: z.array(
    z.union([
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({
        type: z.literal("image"),
        data: z.string(),
        mimeType: z.string(),
      }),
    ]),
  ),
  isError: z.boolean(),
  details: z.unknown().optional(),
});

export type ToolRecord = z.infer<typeof recordSchema>;

const fileOf = (storageDir: string, callId: string) =>
  path.join(
    storageDir,
    "tool-records",
    `${createHash("sha256").update(callId).digest("hex")}.json`,
  );

export async function readToolRecord(
  storageDir: string,
  callId: string,
): Promise<ToolRecord | undefined> {
  const text = await fs
    .readFile(fileOf(storageDir, callId), "utf8")
    .catch(() => undefined);
  if (text === undefined) {
    return undefined;
  }
  return recordSchema.safeParse(JSON.parse(text)).data;
}

export async function writeToolRecord(
  storageDir: string,
  callId: string,
  record: ToolRecord,
): Promise<void> {
  const file = fileOf(storageDir, callId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, JSON.stringify(record), { mode: 0o600 });
}

export async function withToolRecords(
  storageDir: string,
  messages: Array<TranscriptMessage>,
): Promise<Array<TranscriptMessage>> {
  return Promise.all(
    messages.map(async (message) => {
      const record =
        message.role === "toolResult" && message.toolCallId !== undefined
          ? await readToolRecord(storageDir, message.toolCallId)
          : undefined;
      if (!record) {
        return message;
      }
      return {
        ...message,
        content: record.output
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n"),
        isError: record.isError,
        ...(record.details !== undefined && { toolDetails: record.details }),
      };
    }),
  );
}
