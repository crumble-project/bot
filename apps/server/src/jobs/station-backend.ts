import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { StationHttpError } from "./station-client";
import type { StationAnswerInput, StationClient } from "./station-client";
import type { StationJobApi, StationJob } from "./station-api";
import type { StationToolIO } from "./station-tools";
import type {
  StationMapping,
  StationDelivery,
  StationStore,
} from "./station-store";
import type { StationPublication, StationPublishInput } from "./station-git";
import { Conflict, NotFound, Unavailable } from "../shared/errors";
const reporter = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.NullOr(
      Schema.Struct({ agentId: Schema.String, executionId: Schema.String }),
    ),
  ),
);
const card = (row: StationMapping): StationJob => {
  const job = row.card;
  return {
    name: row.name,
    conversationId: `station:${row.id}`,
    status: !job
      ? "failed"
      : job.question
        ? "question"
        : job.status === "completed"
          ? "completed"
          : job.status === "failed"
            ? "failed"
            : ["stopped", "interrupted"].includes(job.status)
              ? "cancelled"
              : "working",
    ...(job?.question && {
      question: {
        id: job.question.question_id,
        text: job.question.question,
        askedAt: job.updatedAt,
        options: job.question.choices.map((choice) => choice.label),
        multiple: job.question.multi,
      },
    }),
    ...(job?.result?.kind === "patch" && {
      patch: { text: Buffer.from(job.result.patch, "base64").toString("utf8") },
    }),
  };
};
export function makeStationBackend({
  owner,
  store,
  client,
  git,
  deliver,
}: {
  owner: string;
  store: StationStore;
  client: Pick<StationClient, "start" | "get" | "stop" | "answer" | "events">;
  git: {
    snapshot(input: {
      agentId: string;
      repository: string;
      ref?: string;
    }): Promise<{ baseRef: string; base: string; bundle: string }>;
    publishResult(input: StationPublishInput): Promise<StationPublication>;
  };
  deliver: (
    mapping: StationMapping,
    delivery: StationDelivery,
    text: string,
  ) => Promise<string>;
}) {
  const lookup = Effect.fnUntraced(function* (agentId: string, name: string) {
    const row = (yield* store.list(owner, agentId)).find(
      (each) => each.name === name,
    );
    if (!row) {
      return yield* new NotFound({ message: "Unknown Station job" });
    }
    return row;
  });
  const consumer = makeStationConsumer(store, client, async (row, delivery) => {
    const job = delivery.job;
    let text =
      job.question?.question ??
      job.summary ??
      job.failure ??
      `Coding job ${row.name}: ${job.status}`;
    if (delivery.kind === "terminal" && job.result) {
      const publication = await git.publishResult({
        agentId: row.agentId,
        jobId: row.id,
        summary: job.summary,
        target: { repository: row.repo, base: row.base, baseRef: row.ref },
        result: job.result,
      });
      if (publication.kind === "published") {
        text += `\n${publication.url}`;
      }
      if (publication.kind === "review") {
        text += `\nPatch retained for review: ${publication.reason}`;
      }
    }
    return deliver(row, delivery, text);
  });
  const stop = Effect.fnUntraced(function* (agentId: string, name: string) {
    const row = yield* lookup(agentId, name);
    const job = yield* attempt(() => client.stop(owner, row.id));
    yield* store.consume(owner, row.id, job);
    return job;
  });
  const api: StationJobApi = {
    list: (agentId) =>
      store.list(owner, agentId).pipe(Effect.map((rows) => rows.map(card))),
    history: Effect.fnUntraced(function* (agentId, name, options) {
      const row = yield* lookup(agentId, name);
      const deliveries = (yield* store.history(owner, row.id)).sort(
        (a, b) =>
          a.job.updatedAt - b.job.updatedAt || a.key.localeCompare(b.key),
      );
      const all = deliveries.map((delivery) => ({
        kind: "reply" as const,
        id: delivery.key,
        text:
          delivery.kind === "question"
            ? (delivery.job.question?.question ?? "Question")
            : (delivery.job.summary ??
              delivery.job.failure ??
              delivery.job.status),
      }));
      const end = Math.max(
        0,
        options.before
          ? all.findIndex((item) => item.id === options.before)
          : all.length,
      );
      const start = Math.max(0, end - (options.limit ?? 50));
      const items = all.slice(start, end);
      return { items, hasMore: start > 0, oldestEntryId: items[0]?.id ?? null };
    }),
    answer: Effect.fnUntraced(function* (agentId, input) {
      const row = yield* lookup(agentId, input.name);
      yield* consumer.answer(owner, row.id, {
        question_id: input.questionId,
        text: input.text,
      });
    }),
    cancel: (agentId, name) => stop(agentId, name).pipe(Effect.asVoid),
  };
  const io: Omit<StationToolIO, "reporter"> = {
    start: Effect.fnUntraced(
      function* (input, caller) {
        let row = yield* store.get(owner, input.id);
        const repo = `${input.owner}/${input.repo}`;
        const digest = (ref: string) =>
          createHash("sha256")
            .update(
              JSON.stringify([
                caller.agentId,
                repo,
                ref,
                input.prompt,
                input.model,
                input.reporter ?? null,
              ]),
            )
            .digest("hex");
        if (!row) {
          const snapshot = yield* attempt(() =>
            git.snapshot({
              agentId: caller.agentId,
              repository: repo,
              ...(input.ref !== undefined && { ref: input.ref }),
            }),
          );
          yield* store.reserve({
            owner,
            id: input.id,
            agentId: caller.agentId,
            name: input.id,
            repo,
            ref: snapshot.baseRef,
            digest: digest(snapshot.baseRef),
            base: snapshot.base,
            reporter: input.reporter ? JSON.stringify(input.reporter) : null,
            start: {
              owner,
              id: input.id,
              base: snapshot.base,
              bundle: snapshot.bundle,
              prompt: input.prompt,
              model: input.model,
            },
          });
          row = yield* store.get(owner, input.id);
        }
        if (!row || row.agentId !== caller.agentId) {
          return yield* new NotFound({ message: "Unknown Station job" });
        }
        if (row.digest !== digest(input.ref ?? row.ref)) {
          return yield* new Conflict({ message: "Station start changed" });
        }
        let job = row.card;
        if (!job) {
          const start = row.start;
          if (!start) {
            return yield* new Unavailable({
              message: "Station job has no start mapping",
            });
          }
          job = yield* attempt(() => client.start(start));
          yield* store.consume(owner, row.id, job);
        }
        return { id: row.id, status: job.status };
      },
      (effect) => Effect.runPromise(effect),
    ),
    status: Effect.fnUntraced(
      function* (name, caller) {
        const row = yield* lookup(caller.agentId, name);
        const job = yield* attempt(() => client.get(owner, row.id));
        yield* store.consume(owner, row.id, job);
        const question = job.question && {
          question_id: job.question.question_id,
          question: job.question.question,
          choices: job.question.choices,
          multi: job.question.multi,
        };
        return { id: row.id, status: job.status, question };
      },
      (effect) => Effect.runPromise(effect),
    ),
    stop: (name, caller) =>
      Effect.runPromise(
        stop(caller.agentId, name).pipe(
          Effect.map((job) => ({ id: job.id, status: job.status })),
        ),
      ),
    answer: Effect.fnUntraced(
      function* (input, caller) {
        const { action: _action, id, ...answer } = input;
        const row = yield* store.get(owner, id);
        if (
          !row ||
          reporter(row.reporter ?? "null")?.agentId !== caller.agentId
        ) {
          return yield* new NotFound({ message: "Unknown reporter job" });
        }
        return yield* consumer.answer(owner, row.id, answer);
      },
      (effect) => Effect.runPromise(effect),
    ),
  };
  return { api, io, poll: consumer.poll(owner) };
}

export type StationDeliveryHandler = (
  mapping: StationMapping,
  delivery: StationDelivery,
) => Promise<string>;
const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new Unavailable({ message: String(cause) }),
  });
export function makeStationConsumer(
  store: StationStore,
  client: Pick<StationClient, "get" | "events" | "answer">,
  deliver: StationDeliveryHandler,
) {
  const drain = Effect.fn("StationConsumer.drain")(function* (owner: string) {
    for (const delivery of yield* store.pending(owner)) {
      const mapping = yield* store.get(owner, delivery.jobId);
      if (!mapping) {
        return yield* Effect.fail(new Error("Missing Station job mapping"));
      }
      const receipt = yield* attempt(() => deliver(mapping, delivery));
      yield* store.receipt(delivery.key, receipt);
    }
  });
  return {
    poll: Effect.fn("StationConsumer.poll")(function* (owner: string) {
      yield* store.prune(owner);
      yield* drain(owner);
      const after = yield* store.cursor(owner);
      const page = yield* attempt(() => client.events(owner, after));
      for (const event of [...page.events].sort((a, b) => a.id - b.id)) {
        if (event.id <= after) {
          continue;
        }
        const mapping = yield* store.get(owner, event.jobId);
        const job = mapping
          ? yield* attempt(() => client.get(owner, event.jobId))
          : undefined;
        yield* store.consume(owner, event.jobId, job, event.id);
      }
      yield* drain(owner);
      return page.events.length;
    }),
    answer: Effect.fn("StationConsumer.answer")(function* (
      owner: string,
      id: string,
      input: StationAnswerInput,
    ) {
      const answer = yield* attempt(() =>
        client.answer(owner, id, input).catch((error: unknown) => {
          if (error instanceof StationHttpError && error.staleQuestion) {
            return null;
          }
          throw error;
        }),
      );
      if (answer) {
        return answer;
      }
      yield* store.consume(
        owner,
        id,
        yield* attempt(() => client.get(owner, id)),
      );
      return yield* new Conflict({ message: "Question changed" });
    }),
  };
}
