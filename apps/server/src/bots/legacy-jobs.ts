import { defineDoc } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord";
import type { Harness, JsonObject } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Effect } from "effect";
import { Unavailable, errorText } from "../shared/errors";

const KINDS = ["coding", "desktop"] as const;

const JOB_DOCS = KINDS.map((kind) => ({
  kind,
  doc: defineDoc<JsonObject>({
    kind: `crumble.${kind}-jobs`,
    version: 1,
    scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ jobs: {} }),
  }),
}));

const JOB_TASKS = new Set<string>(
  KINDS.flatMap((kind) => [
    `crumble.${kind}-job-anchor`,
    `crumble.${kind}-job-reporter`,
  ]),
);

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The job docs were written by code that no longer exists, so nothing guarantees their shape.
// A job whose conversation cannot be read would keep running, so an unreadable doc stops the open.
function jobConversations(kind: string, state: JsonObject | undefined) {
  if (state === undefined) {
    return [];
  }
  const jobs = state["jobs"];

  if (!isObject(jobs)) {
    throw new Error(`the ${kind} job list is unreadable`);
  }

  return Object.entries(jobs).map(([name, job]) => {
    const id = isObject(job) ? job["conversationId"] : undefined;

    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      throw new Error(`the ${kind} job "${name}" has no readable conversation`);
    }

    return id;
  });
}

async function stopLegacyJobs(harness: Harness) {
  const jobs = new Set<number>();

  for (const { kind, doc } of JOB_DOCS) {
    const state = await harness.snapshot(doc, BACKGROUND_CONTEXT);

    for (const id of jobConversations(kind, state)) {
      jobs.add(id);
    }
  }
  // Reporter and anchor tasks are stopped by kind even when no job doc names them.
  const { tasks, submissions } = await harness.inspect(BACKGROUND_CONTEXT);

  for (const submission of submissions) {
    if (submission.status === "queued" && jobs.has(submission.conversationId)) {
      await harness.abortSubmission(
        submission.id,
        BACKGROUND_CONTEXT,
        submission.conversationId,
      );
    }
  }

  for (const { record } of tasks) {
    const marked = record.abortRequested && record.abortReason === undefined;

    if (
      !marked &&
      (jobs.has(record.conversationId) || JOB_TASKS.has(record.kind))
    ) {
      await harness.abortTask(record.id, BACKGROUND_CONTEXT);
    }
  }
}

/**
 * Stops the coding and desktop jobs a store kept from before jobs were removed, before scheduling starts.
 * Rejects with `Unavailable` when they cannot be stopped: the caller must not resume the harness then,
 * or the jobs would run again. Every step is idempotent, so the next open retries it.
 */
export async function retireLegacyJobs(harness: Harness) {
  try {
    await stopLegacyJobs(harness);
  } catch (error) {
    await Effect.runPromise(
      Effect.logWarning("Could not stop legacy jobs", error),
    );
    throw new Unavailable({
      message: `Could not stop this bot's old coding and desktop jobs, so the bot was not started: ${errorText(error)}. Retry the request; if this keeps failing, check the server logs.`,
    });
  }
}
