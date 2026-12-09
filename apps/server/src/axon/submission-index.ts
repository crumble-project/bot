import { appendFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const recordSchema = z.object({
  id: z.number(),
  agentId: z.string(),
  conversationId: z.string(),
  requestId: z.string().optional(),
});

export type SubmissionRecord = z.infer<typeof recordSchema>;

const parseLine = (line: string) => {
  try {
    return recordSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
};

const recordsIn = (text: string) =>
  text.split("\n").flatMap((line) => {
    const record = line ? parseLine(line) : undefined;
    return record ? [record] : [];
  });

const keyOf = (record: Omit<SubmissionRecord, "id">) =>
  record.requestId === undefined
    ? undefined
    : `${record.agentId}\0${record.conversationId}\0${record.requestId}`;

export class SubmissionIndex {
  private readonly file: string;
  private lastId = 0;
  private readonly byId = new Map<number, SubmissionRecord>();
  private readonly byKey = new Map<string, number>();

  constructor(dir: string) {
    this.file = path.join(dir, "submissions.jsonl");
    if (existsSync(this.file)) {
      for (const record of recordsIn(readFileSync(this.file, "utf8"))) {
        this.remember(record);
      }
    }
  }

  private remember(record: SubmissionRecord): void {
    this.lastId = Math.max(this.lastId, record.id);
    this.byId.set(record.id, record);
    const key = keyOf(record);
    if (key !== undefined) {
      this.byKey.set(key, record.id);
    }
  }

  async add(input: Omit<SubmissionRecord, "id">): Promise<number> {
    const key = keyOf(input);
    const known = key === undefined ? undefined : this.byKey.get(key);
    if (known !== undefined) {
      return known;
    }
    const record = { id: this.lastId + 1, ...input };
    this.remember(record);
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await appendFile(this.file, `${JSON.stringify(record)}\n`, {
      mode: 0o600,
    });
    return record.id;
  }

  find(id: number): SubmissionRecord | undefined {
    return this.byId.get(id);
  }
}
