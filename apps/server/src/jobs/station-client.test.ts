import { afterEach, expect, test } from "bun:test";
import {
  StationClient,
  StationHttpError,
  type StationJob,
  type StationStartInput,
} from "./station-client";

const input: StationStartInput = Object.freeze({
  owner: "account:one",
  id: "stable-job",
  base: "a".repeat(40),
  bundle: "YnVuZGxl",
  prompt: "Implement the change",
  model: "anthropic/claude-sonnet-4-6",
});
const queued: StationJob = {
  id: input.id,
  sessionId: null,
  status: "queued",
  createdAt: 1,
  updatedAt: 1,
  question: null,
  result: null,
  summary: null,
  failure: null,
};
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
});
function serve(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== "Bearer server-secret") {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      return handler(request);
    },
  });
  servers.push(server);
  return {
    server,
    client: new StationClient(server.url.toString(), "server-secret"),
  };
}

test("duplicate starts preserve the stable immutable submission", async () => {
  let original: unknown;
  const { client } = serve(async (request) => {
    expect(new URL(request.url).pathname).toBe("/v1/jobs");
    expect(request.method).toBe("POST");
    expect(request.headers.get("content-type")).toBe("application/json");
    const received: unknown = await request.json();
    if (
      original !== undefined &&
      JSON.stringify(original) !== JSON.stringify(received)
    ) {
      return Response.json(
        { error: "Job started with different content" },
        { status: 409 },
      );
    }
    original = received;
    return Response.json(queued, { status: 202 });
  });
  expect(await client.start(input)).toEqual(queued);
  expect(await client.start(input)).toEqual(queued);
  expect(original).toEqual(input);
  await expect(
    client.start({ ...input, prompt: "Different work" }),
  ).rejects.toMatchObject({
    status: 409,
    staleQuestion: false,
    message: "Job started with different content",
  });
  expect(input.prompt).toBe("Implement the change");
});

test("get scopes the job to its owner and preserves question and patch data", async () => {
  const waiting: StationJob = {
    ...queued,
    status: "waiting",
    sessionId: "session-one",
    question: {
      question_id: "q-1",
      operation_id: "op-1",
      question: "Which?",
      header: "Choose",
      choices: [{ label: "First", description: "First option" }],
      multi: false,
      step: 0,
    },
    result: {
      kind: "patch",
      base: input.base,
      patch: "cGF0Y2g=",
      sha256: "digest",
    },
    summary: "Ready for review",
  };
  const { client } = serve((request) => {
    const url = new URL(request.url);
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe("/v1/jobs/stable-job");
    return url.searchParams.get("owner") === input.owner
      ? Response.json(waiting)
      : Response.json({ error: "Not found" }, { status: 404 });
  });
  expect(await client.get(input.owner, input.id)).toEqual(waiting);
  await expect(client.get("another-owner", input.id)).rejects.toMatchObject({
    status: 404,
  });
});

test("events sends the owner and cursor and returns the numeric event envelope", async () => {
  const page = {
    events: [
      {
        id: 8,
        jobId: input.id,
        type: "terminal",
        data: { status: "completed" },
      },
    ],
  };
  const { client } = serve((request) => {
    const url = new URL(request.url);
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.get("owner")).toBe(input.owner);
    expect(url.searchParams.get("after")).toBe("7");
    return Response.json(page);
  });
  expect(await client.events(input.owner, 7)).toEqual(page);
});

test.each([{ selected: [0] }, { text: "Neither" }])(
  "answer targets the exact question with %j",
  async (answer) => {
    const reply = {
      question_id: "q-1",
      reason: "answered" as const,
      duplicate: true,
    };
    const { client } = serve(async (request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("POST");
      expect(url.pathname).toBe("/v1/jobs/stable-job/answer");
      expect(url.searchParams.get("owner")).toBe(input.owner);
      expect(await request.json()).toEqual({ question_id: "q-1", ...answer });
      return Response.json(reply);
    });
    expect(
      await client.answer(input.owner, input.id, {
        question_id: "q-1",
        ...answer,
      }),
    ).toEqual(reply);
  },
);

test("Stop returns stopping without claiming termination", async () => {
  const stopping: StationJob = { ...queued, status: "stopping" };
  const { client } = serve((request) => {
    const url = new URL(request.url);
    expect(request.method).toBe("POST");
    expect(url.pathname).toBe("/v1/jobs/stable-job/stop");
    expect(url.searchParams.get("owner")).toBe(input.owner);
    return Response.json(stopping, { status: 202 });
  });
  expect(await client.stop(input.owner, input.id)).toEqual(stopping);
  expect(await client.stop(input.owner, input.id)).toEqual(stopping);
});

test("stale_question remains distinguishable from ordinary conflicts", async () => {
  const { client } = serve(() =>
    Response.json(
      {
        code: "stale_question",
        reason: "already_answered",
        error: "Question is no longer open",
      },
      { status: 409 },
    ),
  );
  await expect(
    client.answer(input.owner, input.id, { question_id: "old", selected: [0] }),
  ).rejects.toMatchObject({
    name: "StationHttpError",
    status: 409,
    code: "stale_question",
    reason: "already_answered",
    staleQuestion: true,
  });
});

test("service outages fail visibly without retrying", async () => {
  let attempts = 0;
  const { client } = serve(() => {
    attempts += 1;
    return Response.json({ error: "Service unavailable" }, { status: 503 });
  });
  await expect(client.get(input.owner, input.id)).rejects.toMatchObject({
    status: 503,
    message: "Service unavailable",
    staleQuestion: false,
  });
  expect(attempts).toBe(1);
});

test("non-JSON outage responses retain the HTTP failure", async () => {
  const { client } = serve(() => new Response("Bad gateway", { status: 502 }));
  await expect(client.events(input.owner, 0)).rejects.toMatchObject({
    status: 502,
    message: "Station HTTP 502",
  });
});

test("connection failures are not converted into successful empty results", async () => {
  const { client, server } = serve(() => Response.json(queued));
  await server.stop(true);
  await expect(client.get(input.owner, input.id)).rejects.toBeInstanceOf(Error);
});

test("invalid successful responses fail rather than fabricating a job", async () => {
  const { client } = serve(() =>
    Response.json({ id: input.id, status: "unknown" }),
  );
  await expect(client.get(input.owner, input.id)).rejects.toBeInstanceOf(Error);
});

test("authentication failures remain visible", async () => {
  const { server } = serve(() => Response.json(queued));
  const client = new StationClient(server.url.toString(), "wrong-token");
  await expect(client.start(input)).rejects.toBeInstanceOf(StationHttpError);
});
