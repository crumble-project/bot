import { z } from "zod";

export type StationStartInput = Readonly<
  Record<"owner" | "id" | "base" | "bundle" | "prompt" | "model", string>
>;
export type StationAnswerInput = Readonly<{
  question_id: string;
  selected: ReadonlyArray<number>;
}>;
const text = z.string();
const question = z.looseObject({
  question_id: text,
  operation_id: text,
  question: text,
  header: text,
  choices: z.array(z.object({ label: text, description: text })),
  multi: z.boolean(),
});
const job = z.object({
  id: text,
  sessionId: text.nullable(),
  status: z.enum([
    "queued",
    "running",
    "waiting",
    "creating",
    "launching",
    "ready",
    "finalizing",
    "reconciling",
    "stopping",
    "completed",
    "failed",
    "stopped",
    "interrupted",
  ]),
  createdAt: z.number(),
  updatedAt: z.number(),
  question: question.nullable(),
  result: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("no-change"), base: text }),
      z.object({
        kind: z.literal("patch"),
        base: text,
        patch: text,
        sha256: text,
      }),
    ])
    .nullable(),
  summary: text.nullable(),
  failure: text.nullable(),
});
const events = z.object({
  events: z.array(
    z.object({ id: z.number(), jobId: text, type: text, data: z.unknown() }),
  ),
});
const answer = z.object({
  question_id: text,
  reason: z.literal("answered"),
  duplicate: z.boolean(),
});
const failure = z.object({
  error: text,
  code: text.optional(),
  reason: text.optional(),
});
export type StationJob = z.infer<typeof job>;
export type StationEvents = z.infer<typeof events>;
export type StationAnswer = z.infer<typeof answer>;

export class StationHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "StationHttpError";
  }
  get staleQuestion(): boolean {
    return this.status === 409 && this.code === "stale_question";
  }
}

export class StationClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async request<T>(
    schema: z.ZodType<T>,
    path: string,
    owner?: string,
    body?: unknown,
    after?: number,
  ): Promise<T> {
    const url = new URL(path, this.baseUrl);
    if (owner !== undefined) {
      url.searchParams.set("owner", owner);
    }
    if (after !== undefined) {
      url.searchParams.set("after", String(after));
    }
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    if (!response.ok) {
      const parsed = failure.safeParse(await response.json().catch(() => null));
      const error = parsed.data;
      throw new StationHttpError(
        response.status,
        error?.error ?? `Station HTTP ${response.status}`,
        error?.code,
        error?.reason,
      );
    }
    return schema.parse(await response.json());
  }
  start(input: StationStartInput): Promise<StationJob> {
    return this.request(job, "/v1/jobs", undefined, input);
  }
  get(owner: string, id: string): Promise<StationJob> {
    return this.request(job, `/v1/jobs/${encodeURIComponent(id)}`, owner);
  }
  events(owner: string, after: number): Promise<StationEvents> {
    return this.request(events, "/v1/events", owner, undefined, after);
  }
  answer(
    owner: string,
    id: string,
    input: StationAnswerInput,
  ): Promise<StationAnswer> {
    const path = `/v1/jobs/${encodeURIComponent(id)}/answer`;
    return this.request(answer, path, owner, input);
  }
  stop(owner: string, id: string): Promise<StationJob> {
    const path = `/v1/jobs/${encodeURIComponent(id)}/stop`;
    return this.request(job, path, owner, {});
  }
}
